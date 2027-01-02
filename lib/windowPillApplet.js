// Applet Pílula de Contexto e Workspace Hub (canto superior esquerdo da Topbar):
// - Na barra: exibe o contexto ativo (Pessoal / Estudo / Trabalho) + ícone e título limpo da janela em foco
// - Scroll sobre a pílula alterna rapidamente entre as janelas abertas da área atual
// - Clique abre o Workspace Hub unificado (#6 Agora + #7 Recentes + #8 Notas + #9 Escudo/Foco):
//   1) Seletor rápido de áreas no topo (Pessoal · Estudo · Trabalho)
//   2) Barra fixa de 4 toggles de Foco/Escudo (DND, Café, Cinema, Tela)
//   3) 3 abas limpas: Agora (briefing contextual), Recentes (arquivos, clipboard, apps) e Notas (scratchpad por área)
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {getAllWorkspaceFolders} from './appFoldersStore.js';
import {activateWindowReliably, switchToProfileWorkspace} from './appFoldersUi.js';
import {
    getNotesLocalPath,
    getNotesSyncPath,
    getProfileGIcon,
    getProfileMeta,
    getTasksLocalPath,
    getTasksSyncPath,
    getWorkspaceProfile,
    parseMarkdownDoc,
    serializeMarkdownDoc,
} from './profilesStore.js';

const DEC = new TextDecoder('utf-8');
const ENC = new TextEncoder();
const TITLE_SUFFIX_RE = /\s+[-—–|·]\s+(Visual Studio Code|Code|Mozilla Firefox|Firefox|Google Chrome|Chrome|Chromium|Brave|Vivaldi|Zen Browser|Microsoft Edge|Nautilus|Arquivos|Files|GNOME Terminal|Ptyxis|Alacritty|Kitty)$/i;

function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
    if (!m)
        return `rgba(100, 210, 255, ${alpha})`;
    return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

function cleanWindowLabel(appName, rawTitle, isSharing) {
    const app = (appName || '').trim();
    if (isSharing || !rawTitle)
        return app;
    let t = rawTitle.trim().replace(TITLE_SUFFIX_RE, '').trim();
    if (!t || t.toLowerCase() === app.toLowerCase())
        return app;
    if (/code/i.test(app) && t.includes(' - ')) {
        const parts = t.split(' - ').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2)
            t = parts[parts.length - 1];
    }
    const shortT = t.length > 24 ? `${t.slice(0, 23)}…` : t;
    if (!app)
        return shortT;
    const shortApp = app.length > 14 ? `${app.slice(0, 13)}…` : app;
    return `${shortApp} · ${shortT}`;
}

function readTextFileResult(file) {
    try {
        if (!file?.query_exists(null))
            return {ok: true, exists: false, text: ''};
        const [ok, bytes] = file.load_contents(null);
        if (!ok || !bytes)
            return {ok: false, exists: true, text: ''};
        return {ok: true, exists: true, text: DEC.decode(bytes)};
    } catch (_e) {
        return {ok: false, exists: true, text: ''};
    }
}

function readTextFileSafe(file) {
    const r = readTextFileResult(file);
    return r.ok ? r.text : '';
}

function getFileMtimeSec(file) {
    try {
        if (!file?.query_exists(null))
            return 0;
        const info = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        return info?.get_attribute_uint64?.('time::modified') ?? 0;
    } catch (_e) {
        return 0;
    }
}

function writeTextFileSafe(file, text) {
    try {
        const parent = file.get_parent();
        if (parent && !parent.query_exists(null))
            parent.make_directories_with_parents(null);
        file.replace_contents(
            ENC.encode(text),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        return true;
    } catch (_e) {
        return false;
    }
}

function decodeXmlEntities(str) {
    return (str || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function parseRecentFilesXml(xml, limit = 4) {
    const re = /<bookmark\s+[^>]*href="([^"]+)"[^>]*>/g;
    const found = [];
    let m;
    while ((m = re.exec(xml)) !== null) {
        const tag = m[0];
        const href = decodeXmlEntities(m[1]);
        if (!href.startsWith('file://'))
            continue;
        // Evita travar o Shell em montagens remotas/removíveis lentas (gvfs, /run/media, /mnt, /net, /media)
        if (/^file:\/\/\/(?:run\/(?:user\/\d+\/gvfs|media)|mnt|net|media)\//i.test(href))
            continue;
        const modMatch = tag.match(/modified="([^"]+)"/) || tag.match(/visited="([^"]+)"/);
        const ts = modMatch ? Date.parse(modMatch[1]) || 0 : 0;
        found.push({href, ts});
    }
    found.sort((a, b) => b.ts - a.ts);
    const out = [];
    const seen = new Set();
    for (const item of found) {
        if (out.length >= limit)
            break;
        if (seen.has(item.href))
            continue;
        seen.add(item.href);
        try {
            const f = Gio.File.new_for_uri(item.href);
            const path = f.get_path() || '';
            if (!path || !f.query_exists(null))
                continue;
            const name = f.get_basename() || item.href;
            out.push({uri: item.href, name, path});
        } catch (_e) {}
    }
    return out;
}

function loadRecentFilesAsync(limit, cb) {
    try {
        const xbel = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']));
        xbel.load_contents_async(null, (_src, res) => {
            try {
                const [ok, bytes] = xbel.load_contents_finish(res);
                if (!ok || !bytes) {
                    cb([]);
                    return;
                }
                cb(parseRecentFilesXml(DEC.decode(bytes), limit));
            } catch (_e) {
                cb([]);
            }
        });
    } catch (_e) {
        cb([]);
    }
}

function formatEventTime(ev) {
    const start = ev?.start instanceof Date ? ev.start : (ev?.startMs ? new Date(ev.startMs) : null);
    if (!start || Number.isNaN(start.getTime()))
        return '';
    const diffMin = Math.round((start.getTime() - Date.now()) / 60000);
    const hh = String(start.getHours()).padStart(2, '0');
    const mm = String(start.getMinutes()).padStart(2, '0');
    if (diffMin <= 0)
        return `Agora · ${hh}:${mm}`;
    if (diffMin < 60)
        return `Em ${diffMin} min · ${hh}:${mm}`;
    const hrs = Math.floor(diffMin / 60);
    const rem = diffMin % 60;
    return rem > 0 ? `Em ${hrs}h${rem} · ${hh}:${mm}` : `Em ${hrs}h · ${hh}:${mm}`;
}

export const WindowPillApplet = GObject.registerClass(
class WindowPillApplet extends Applet {
    _init(ctx) {
        super._init('windowpill', 'Contexto e Workspace Hub');
        this.defaultBox = 'left';
        this.defaultIndex = 2;
        this._settings = ctx.settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._appSys = Shell.AppSystem.get_default();
        this._trackedWin = null;
        this._winTitleSigId = 0;
        this._menuRebuildIdleId = 0;
        this._refocusIdleId = 0;
        this._recentGen = 0;
        this._activeTab = 'agora'; // 'agora' | 'recentes' | 'notas'
        this._activeEntry = null;
        this._drafts = {};
        this._recentClosedAppIds = [];
        this._lastScrollMs = 0;
        this._destroyed = false;

        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        } catch (_e) {
            this._notifSettings = null;
        }

        // Conteúdo na barra superior
        this._pillBox = new St.BoxLayout({
            style_class: 'sd-wpill-bar',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._ctxDot = new St.Widget({
            style_class: 'sd-wpill-ctx-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._ctxLbl = new St.Label({
            text: '',
            style_class: 'sd-wpill-ctx-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._sepLbl = new St.Label({
            text: '·',
            style_class: 'sd-wpill-sep',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._appIconBin = new St.Bin({
            style_class: 'sd-wpill-ico',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._winLbl = new St.Label({
            text: '',
            style_class: 'sd-wpill-win-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._winLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._pillBox.add_child(this._ctxDot);
        this._pillBox.add_child(this._ctxLbl);
        this._pillBox.add_child(this._sepLbl);
        this._pillBox.add_child(this._appIconBin);
        this._pillBox.add_child(this._winLbl);
        this._iconBox.add_child(this._pillBox);

        // Scroll na pílula alterna rapidamente entre as janelas abertas da área atual
        this.connect('scroll-event', (_a, ev) => this._onScrollWindows(ev));

        // Sinais de foco, workspace, perfil e fechamento de janelas (para "Recentes")
        global.display.connectObject('notify::focus-window', () => this._syncFocus(), this);
        global.window_manager.connectObject('destroy', (_wm, actor) => {
            try {
                const win = actor?.meta_window;
                if (!win || win.is_skip_taskbar() || win.get_window_type?.() !== Meta.WindowType.NORMAL)
                    return;
                const app = this._tracker?.get_window_app?.(win);
                const id = app?.get_id?.();
                if (!id || id.includes('br.brunogama.shelldeck.GeminiWeb'))
                    return;
                this._recentClosedAppIds = [id, ...this._recentClosedAppIds.filter(x => x !== id)].slice(0, 6);
            } catch (_e) {}
        }, this);

        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._syncContext();
                if (this.menu.isOpen)
                    this._scheduleMenuRebuild();
            },
            this
        );
        this._settings.connectObject(
            'changed::workspace-profiles', () => {
                this._syncContext();
                if (this.menu.isOpen)
                    this._scheduleMenuRebuild();
            },
            'changed::taskbar-ws', () => {
                this._syncContext();
                if (this.menu.isOpen)
                    this._scheduleMenuRebuild();
            },
            'changed::caffeine-always', () => this._scheduleMenuRebuild(),
            'changed::ws-dim-auto-focus', () => this._scheduleMenuRebuild(),
            'changed::screenshare-privacy-enabled', () => this._scheduleMenuRebuild(),
            this
        );
        this._notifSettings?.connectObject?.('changed::show-banners', () => this._scheduleMenuRebuild(), this);

        const onSharingChanged = () => {
            this._updateWinText(this._trackedWin);
            this._scheduleMenuRebuild();
        };
        const qs = Main.panel?.statusArea?.quickSettings;
        qs?._remoteAccess?.connectObject?.('notify::visible', onSharingChanged, this);
        qs?._screenRecording?.connectObject?.('notify::visible', onSharingChanged, this);

        this.menu.connectObject('open-state-changed', (_m, open) => {
            if (open) {
                this._rebuildMenu();
            } else {
                this._recentGen++;
                this._cancelMenuRebuild();
                this._activeEntry = null;
                this._content.destroy_all_children();
            }
        }, this);

        this._syncContext();
        this._syncFocus();
    }

    _isScreenSharing() {
        const qs = Main.panel?.statusArea?.quickSettings;
        return Boolean(
            global._shelldeck?.screenShareGuard?._isSharingNow?.() ||
            qs?._remoteAccess?.visible ||
            qs?._screenRecording?.visible
        );
    }

    _getWsCustomName(wsIdx) {
        try {
            const all = JSON.parse(this._settings?.get_string('taskbar-ws') || '{}');
            const name = all?.[String(wsIdx)]?.name;
            if (typeof name === 'string' && name.trim())
                return name.trim();
        } catch (_e) {}
        return getProfileMeta(getWorkspaceProfile(this._settings, wsIdx)).label;
    }

    _getWsWindows(wsIdx) {
        const ws = global.workspace_manager.get_workspace_by_index(wsIdx);
        if (!ws)
            return [];
        const wins = (ws.list_windows?.() ?? []).filter(w =>
            w && !w.is_skip_taskbar() &&
            w.get_gtk_application_id?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
            w.get_wm_class?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
            w.get_window_type?.() === Meta.WindowType.NORMAL
        );
        wins.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
        return wins;
    }

    _syncContext() {
        if (this._destroyed)
            return;
        const wsIdx = global.workspace_manager.get_active_workspace_index();
        const meta = getProfileMeta(getWorkspaceProfile(this._settings, wsIdx));
        this._ctxDot.set_style(`background-color: ${meta.color}; box-shadow: 0 0 6px ${meta.color};`);
        this._ctxLbl.text = this._getWsCustomName(wsIdx);
    }

    _untrackWin() {
        if (this._trackedWin && this._winTitleSigId) {
            try { this._trackedWin.disconnect(this._winTitleSigId); } catch (_e) {}
        }
        this._trackedWin = null;
        this._winTitleSigId = 0;
    }

    _cancelMenuRebuild() {
        if (this._menuRebuildIdleId) {
            GLib.source_remove(this._menuRebuildIdleId);
            this._menuRebuildIdleId = 0;
        }
        if (this._refocusIdleId) {
            GLib.source_remove(this._refocusIdleId);
            this._refocusIdleId = 0;
        }
    }

    _scheduleMenuRebuild() {
        if (this._destroyed || !this.menu?.isOpen || this._menuRebuildIdleId)
            return;
        this._menuRebuildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._menuRebuildIdleId = 0;
            if (!this._destroyed && this.menu?.isOpen) {
                const hadFocus = Boolean(
                    this._activeEntry?.get_stage?.() &&
                    global.stage.key_focus === this._activeEntry.clutter_text
                );
                this._rebuildMenu();
                if (hadFocus)
                    this._refocusEntryLater();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _refocusEntryLater() {
        if (this._refocusIdleId) {
            GLib.source_remove(this._refocusIdleId);
            this._refocusIdleId = 0;
        }
        this._refocusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refocusIdleId = 0;
            if (!this._destroyed && this.menu?.isOpen && this._activeEntry?.get_stage?.())
                this._activeEntry.grab_key_focus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncFocus() {
        if (this._destroyed)
            return;
        this._untrackWin();
        const win = global.display.focus_window;
        if (!win || win.is_skip_taskbar() || win.get_window_type?.() === Meta.WindowType.DESKTOP) {
            this._sepLbl.visible = false;
            this._appIconBin.visible = false;
            this._appIconBin.set_child(null);
            this._winLbl.visible = false;
            return;
        }
        this._trackedWin = win;
        try {
            this._winTitleSigId = win.connect('notify::title', () => this._updateWinText(win));
        } catch (_e) {
            this._winTitleSigId = 0;
        }

        const app = this._tracker?.get_window_app?.(win);
        if (app) {
            const tex = app.create_icon_texture(15);
            this._appIconBin.set_child(tex);
            this._appIconBin.visible = true;
        } else {
            this._appIconBin.set_child(null);
            this._appIconBin.visible = false;
        }
        this._updateWinText(win);
    }

    _updateWinText(win) {
        if (this._destroyed || !win)
            return;
        const app = this._tracker?.get_window_app?.(win);
        const label = cleanWindowLabel(app?.get_name?.() || '', win.get_title?.() || '', this._isScreenSharing());
        if (label) {
            this._sepLbl.visible = true;
            this._winLbl.text = label;
            this._winLbl.visible = true;
        } else {
            this._sepLbl.visible = false;
            this._winLbl.visible = false;
        }
    }

    _onScrollWindows(ev) {
        const wsIdx = global.workspace_manager.get_active_workspace_index();
        const wins = this._getWsWindows(wsIdx);
        if (wins.length < 2)
            return Clutter.EVENT_PROPAGATE;
        wins.sort((a, b) => (a.get_stable_sequence?.() ?? a.get_id?.() ?? 0) - (b.get_stable_sequence?.() ?? b.get_id?.() ?? 0));
        const dir = ev.get_scroll_direction();
        let d = 0;
        if (dir === Clutter.ScrollDirection.UP)
            d = -1;
        else if (dir === Clutter.ScrollDirection.DOWN)
            d = 1;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = ev.get_scroll_delta();
            if (Math.abs(dy) > 0.18)
                d = dy > 0 ? 1 : -1;
        }
        if (!d)
            return Clutter.EVENT_PROPAGATE;
        const now = Date.now();
        if (now - this._lastScrollMs < 170)
            return Clutter.EVENT_STOP;
        this._lastScrollMs = now;

        const focused = global.display.focus_window;
        const idx = wins.indexOf(focused);
        const next = wins[(idx < 0 ? 0 : (idx + d + wins.length) % wins.length)];
        if (next)
            activateWindowReliably(next);
        return Clutter.EVENT_STOP;
    }

    // ── Helpers de leitura/gravação sincronizada (local + sync, respeitando mtime e erros de E/S) ──
    _readProfileFile(kind, profileId, {strict = false} = {}) {
        const localPath = kind === 'tasks' ? getTasksLocalPath(profileId) : getNotesLocalPath(profileId);
        const syncPath = kind === 'tasks'
            ? getTasksSyncPath(this._settings, profileId)
            : getNotesSyncPath(this._settings, profileId);
        const localFile = Gio.File.new_for_path(localPath);
        const syncFile = syncPath ? Gio.File.new_for_path(syncPath) : null;
        const hasLocal = localFile.query_exists(null);
        const hasSync = Boolean(syncFile?.query_exists(null));

        let chosen = null;
        if (hasLocal && hasSync) {
            const localMtime = getFileMtimeSec(localFile);
            const syncMtime = getFileMtimeSec(syncFile);
            chosen = syncMtime > localMtime ? syncFile : localFile;
        } else if (hasSync) {
            chosen = syncFile;
        } else if (hasLocal) {
            chosen = localFile;
        }
        if (!chosen)
            return '';
        const res = readTextFileResult(chosen);
        if (!res.ok)
            return strict ? null : '';
        return res.text;
    }

    _writeProfileFile(kind, profileId, text) {
        const localPath = kind === 'tasks' ? getTasksLocalPath(profileId) : getNotesLocalPath(profileId);
        const syncPath = kind === 'tasks'
            ? getTasksSyncPath(this._settings, profileId)
            : getNotesSyncPath(this._settings, profileId);
        const localFile = Gio.File.new_for_path(localPath);
        const syncFile = syncPath ? Gio.File.new_for_path(syncPath) : null;

        // Se ambos existem com conteúdos diferentes, preserva cópia de segurança do lado descartado
        // (inclusive se o lado vencedor estiver vazio/truncado ou com mtime antigo de Syncthing/Nextcloud)
        if (syncFile && localFile.query_exists(null) && syncFile.query_exists(null)) {
            const localRes = readTextFileResult(localFile);
            const syncRes = readTextFileResult(syncFile);
            if (!localRes.ok || !syncRes.ok) {
                global._shelldeck?.livePill?.flash?.('dialog-warning-symbolic', 'Erro ao ler arquivo', 'Alteração cancelada por segurança', '#ff453a', 3);
                return false;
            }
            const localMtime = getFileMtimeSec(localFile);
            const syncMtime = getFileMtimeSec(syncFile);
            const discardedRaw = syncMtime > localMtime ? localRes.text : syncRes.text;
            if (discardedRaw && localRes.text !== syncRes.text) {
                const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
                const backupPath = localPath.replace(/(\.[^./]+)?$/, (_m, ext) => `.conflito-${stamp}${ext || '.txt'}`);
                if (!writeTextFileSafe(Gio.File.new_for_path(backupPath), discardedRaw)) {
                    global._shelldeck?.livePill?.flash?.('dialog-warning-symbolic', 'Falha ao salvar', 'Não foi possível criar cópia de conflito', '#ff453a', 3);
                    return false;
                }
            }
        }

        const ok = writeTextFileSafe(localFile, text);
        if (!ok) {
            global._shelldeck?.livePill?.flash?.('dialog-warning-symbolic', 'Erro ao salvar', 'Não foi possível gravar o arquivo local', '#ff453a', 3);
            return false;
        }
        if (syncFile && !writeTextFileSafe(syncFile, text))
            global._shelldeck?.livePill?.flash?.('dialog-warning-symbolic', 'Salvo localmente', 'Pasta de sincronização indisponível', '#ff9f0a', 3);
        const applet = this._getApplet(kind === 'tasks' ? 'tarefas' : 'notas');
        if (applet && !applet._dirty)
            applet._load?.();
        return true;
    }

    // ── Helpers de leitura dos módulos do ShellDeck ──────────────────────
    _getApplet(id) {
        return global._shelldeck?.manager?._applets?.get?.(id) ?? null;
    }

    _getUpcomingEvent() {
        try {
            const events = global._shelldeck?.getAgendaEvents?.() ?? [];
            const now = Date.now();
            const upcoming = events
                .filter(ev => {
                    const endMs = ev?.end instanceof Date ? ev.end.getTime() : (ev?.endMs ?? 0);
                    const startMs = ev?.start instanceof Date ? ev.start.getTime() : (ev?.startMs ?? 0);
                    return (endMs > now || startMs >= now - 15 * 60000) && startMs <= now + 18 * 3600000;
                })
                .sort((a, b) => {
                    const sa = a?.start instanceof Date ? a.start.getTime() : (a?.startMs ?? 0);
                    const sb = b?.start instanceof Date ? b.start.getTime() : (b?.startMs ?? 0);
                    return sa - sb;
                });
            return upcoming[0] ?? null;
        } catch (_e) {
            return null;
        }
    }

    // ── Construção do Workspace Hub (#6 + #7 + #8 + #9) ──────────────────
    _rebuildMenu() {
        this._recentGen++;
        this._activeEntry = null;
        this._content.destroy_all_children();

        const activeWsIdx = global.workspace_manager.get_active_workspace_index();
        const activeProfile = getWorkspaceProfile(this._settings, activeWsIdx) || 'pessoal';
        const profileMeta = getProfileMeta(activeProfile);
        const wsFolders = getAllWorkspaceFolders(this._settings);

        const root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-whub-root',
        });

        // ── 1) Seletor rápido de áreas (Pessoal · Estudo · Trabalho) ─────
        const wsRow = new St.BoxLayout({
            style_class: 'sd-whub-seg-bar',
            x_expand: true,
        });
        for (const f of wsFolders) {
            const isCurrent = f.wsIdx === activeWsIdx;
            const btn = new St.Button({
                style_class: `sd-whub-ws-pill${isCurrent ? ' active' : ''}`,
                x_expand: true,
                can_focus: true,
            });
            if (isCurrent) {
                btn.set_style(
                    `background-color: ${hexToRgba(f.color, 0.22)}; ` +
                    `border-color: ${hexToRgba(f.color, 0.60)};`
                );
            }
            const inner = new St.BoxLayout({
                style_class: 'sd-whub-pill-inner',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            inner.add_child(new St.Icon({
                gicon: getProfileGIcon(this._settings, f.profile),
                icon_size: 13,
                style: `color: ${f.color};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            inner.add_child(new St.Label({
                text: f.name,
                style_class: 'sd-whub-ws-lbl',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            btn.set_child(inner);
            btn.connect('clicked', () => {
                if (!isCurrent)
                    switchToProfileWorkspace(this._settings, f.profile);
            });
            wsRow.add_child(btn);
        }
        root.add_child(wsRow);

        // ── 2) #9 Escudo / Foco — barra fixa de 4 mini-toggles ───────────
        const shieldRow = new St.BoxLayout({
            style_class: 'sd-whub-shield-row',
            x_expand: true,
        });
        const dndOn = this._notifSettings ? !this._notifSettings.get_boolean('show-banners') : false;
        const cafeOn = Boolean(this._settings.get_boolean('caffeine-always'));
        const cinemaOn = Boolean(this._settings.get_boolean('ws-dim-auto-focus'));
        const telaOn = Boolean(this._settings.get_boolean('screenshare-privacy-enabled'));

        const addShield = (iconName, label, active, accentHex, onClick) => {
            const b = new St.Button({
                style_class: `sd-whub-shield-btn${active ? ' active' : ''}`,
                x_expand: true,
                can_focus: true,
            });
            if (active) {
                b.set_style(
                    `background-color: ${hexToRgba(accentHex, 0.22)}; ` +
                    `border-color: ${hexToRgba(accentHex, 0.56)};`
                );
            }
            const row = new St.BoxLayout({
                style_class: 'sd-whub-shield-inner',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: 13,
                style: active ? `color: ${accentHex};` : '',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            row.add_child(new St.Label({
                text: label,
                style_class: 'sd-whub-shield-lbl',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            b.set_child(row);
            b.connect('clicked', () => {
                onClick();
                this._scheduleMenuRebuild();
            });
            shieldRow.add_child(b);
        };

        addShield('notifications-disabled-symbolic', 'DND', dndOn, '#ff9f0a', () => {
            if (this._notifSettings)
                this._notifSettings.set_boolean('show-banners', dndOn);
        });
        addShield('my-caffeine-on-symbolic', 'Café', cafeOn, '#30d158', () => {
            this._settings.set_boolean('caffeine-always', !cafeOn);
        });
        addShield('video-display-symbolic', 'Cinema', cinemaOn, '#bf5af2', () => {
            this._settings.set_boolean('ws-dim-auto-focus', !cinemaOn);
        });
        addShield('security-high-symbolic', 'Tela', telaOn, '#64d2ff', () => {
            this._settings.set_boolean('screenshare-privacy-enabled', !telaOn);
        });
        root.add_child(shieldRow);

        root.add_child(new St.Widget({style_class: 'sd-whub-sep', x_expand: true}));

        // ── 3) Abas internas: Agora (#6) · Recentes (#7) · Notas (#8) ────
        const tabRow = new St.BoxLayout({
            style_class: 'sd-whub-tabs',
            x_expand: true,
        });
        const tabs = [
            {id: 'agora',    icon: 'starred-symbolic',         label: 'Agora'},
            {id: 'recentes', icon: 'document-open-recent-symbolic', label: 'Recentes'},
            {id: 'notas',    icon: 'document-edit-symbolic',   label: 'Notas'},
        ];
        for (const t of tabs) {
            const isSel = this._activeTab === t.id;
            const tb = new St.Button({
                style_class: `sd-whub-tab-btn${isSel ? ' active' : ''}`,
                x_expand: true,
                can_focus: true,
            });
            const r = new St.BoxLayout({
                style_class: 'sd-whub-pill-inner',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            r.add_child(new St.Icon({icon_name: t.icon, icon_size: 13, y_align: Clutter.ActorAlign.CENTER}));
            r.add_child(new St.Label({text: t.label, style_class: 'sd-whub-tab-lbl', y_align: Clutter.ActorAlign.CENTER}));
            tb.set_child(r);
            tb.connect('clicked', () => {
                if (this._activeTab !== t.id) {
                    this._activeTab = t.id;
                    this._rebuildMenu();
                }
            });
            tabRow.add_child(tb);
        }
        root.add_child(tabRow);

        // ── 4) Corpo da aba selecionada ──────────────────────────────────
        const body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-whub-body',
            x_expand: true,
        });
        if (this._activeTab === 'agora')
            this._buildTabAgora(body, activeProfile, profileMeta);
        else if (this._activeTab === 'recentes')
            this._buildTabRecentes(body);
        else
            this._buildTabNotas(body, activeProfile, profileMeta);

        root.add_child(body);
        this._content.add_child(root);
    }

    // ── Aba #6: Agora (Briefing Contextual da Área) ──────────────────────
    _buildTabAgora(body, profileId, profileMeta) {
        // 1) Próximo evento / reunião da Agenda
        const nextEv = this._getUpcomingEvent();
        if (nextEv) {
            const evCard = new St.BoxLayout({style_class: 'sd-whub-card', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            evCard.add_child(new St.Icon({
                icon_name: 'x-office-calendar-symbolic',
                icon_size: 16,
                style: `color: ${profileMeta.color};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const evCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style: 'spacing: 1px;'});
            const evTitle = new St.Label({
                text: nextEv.summary || nextEv.title || 'Compromisso',
                style_class: 'sd-whub-item-title',
            });
            evTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            evCol.add_child(evTitle);
            evCol.add_child(new St.Label({
                text: formatEventTime(nextEv) || 'Hoje',
                style_class: 'sd-whub-item-sub',
            }));
            evCard.add_child(evCol);

            const joinUrl = nextEv.meetingUrl || nextEv.url || '';
            if (joinUrl && /^https?:\/\//i.test(joinUrl)) {
                const joinBtn = new St.Button({
                    style_class: 'sd-whub-action-pill',
                    label: 'Entrar',
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `background-color: ${hexToRgba(profileMeta.color, 0.24)}; color: ${profileMeta.color};`,
                });
                joinBtn.connect('clicked', () => {
                    this.menu.close();
                    try { Gio.AppInfo.launch_default_for_uri(joinUrl, global.create_app_launch_context(0, -1)); } catch (_e) {}
                });
                evCard.add_child(joinBtn);
            }
            body.add_child(evCard);
        }

        // 2) Bloco específico do perfil (Estudo -> Pomodoro | Pessoal -> Clima)
        if (profileId === 'estudo') {
            const pomo = this._getApplet('pomodoro');
            const pomoCard = new St.BoxLayout({style_class: 'sd-whub-card', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            pomoCard.add_child(new St.Icon({
                icon_name: 'alarm-symbolic',
                icon_size: 16,
                style: `color: ${profileMeta.color};`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const pCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style: 'spacing: 1px;'});
            pCol.add_child(new St.Label({
                text: pomo?._running ? 'Sessão Pomodoro em andamento' : 'Pomodoro de Estudo',
                style_class: 'sd-whub-item-title',
            }));
            pCol.add_child(new St.Label({
                text: pomo?._barLabel?.text || '25:00 · Pronto para focar',
                style_class: 'sd-whub-item-sub',
            }));
            pomoCard.add_child(pCol);
            if (pomo) {
                const pBtn = new St.Button({
                    style_class: 'sd-whub-action-pill',
                    label: pomo._running ? 'Abrir' : 'Iniciar',
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `background-color: ${hexToRgba(profileMeta.color, 0.24)}; color: ${profileMeta.color};`,
                });
                pBtn.connect('clicked', () => {
                    this.menu.close();
                    if (!pomo._running && typeof pomo._toggleRun === 'function')
                        pomo._toggleRun();
                    else
                        pomo.menu?.open?.(true);
                });
                pomoCard.add_child(pBtn);
            }
            body.add_child(pomoCard);
        } else if (profileId === 'pessoal') {
            const clima = this._getApplet('clima');
            const tempTxt = (clima?._label?.text || '').trim();
            if (tempTxt) {
                const cCard = new St.BoxLayout({style_class: 'sd-whub-card', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
                cCard.add_child(new St.Icon({
                    icon_name: 'weather-few-clouds-symbolic',
                    icon_size: 16,
                    style: `color: ${profileMeta.color};`,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                cCard.add_child(new St.Label({
                    text: `Clima agora · ${tempTxt}`,
                    style_class: 'sd-whub-item-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const openClima = new St.Button({
                    style_class: 'sd-whub-action-pill',
                    label: 'Ver',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                openClima.connect('clicked', () => {
                    this.menu.close();
                    clima.menu?.open?.(true);
                });
                cCard.add_child(openClima);
                body.add_child(cCard);
            }
        }

        // 3) Tarefas do perfil atual (com toggle direto + adicionar rápido)
        const parsed = parseMarkdownDoc(this._readProfileFile('tasks', profileId));
        const pending = parsed.items.filter(it => !it.done);
        const visibleTasks = pending.length > 0 ? pending.slice(0, 4) : parsed.items.slice(0, 3);

        const secHdr = new St.BoxLayout({style_class: 'sd-whub-sec-hdr', x_expand: true});
        secHdr.add_child(new St.Label({
            text: `Tarefas · ${profileMeta.label}`,
            style_class: 'sd-whub-sec-title',
            x_expand: true,
        }));
        secHdr.add_child(new St.Label({
            text: `${pending.length} pendente${pending.length === 1 ? '' : 's'}`,
            style_class: 'sd-whub-sec-meta',
        }));
        body.add_child(secHdr);

        if (visibleTasks.length === 0) {
            body.add_child(new St.Label({
                text: 'Nenhuma tarefa pendente nesta área.',
                style_class: 'sd-whub-empty',
            }));
        } else {
            const listBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-whub-list'});
            for (const item of visibleTasks) {
                const rowBtn = new St.Button({
                    style_class: 'sd-whub-task-row',
                    x_expand: true,
                    can_focus: true,
                });
                const row = new St.BoxLayout({style: 'spacing: 8px;', y_align: Clutter.ActorAlign.CENTER});
                row.add_child(new St.Icon({
                    icon_name: item.done ? 'checkbox-checked-symbolic' : 'checkbox-symbolic',
                    icon_size: 14,
                    style: item.done ? `color: ${profileMeta.color};` : 'color: rgba(255,255,255,0.52);',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const lbl = new St.Label({
                    text: item.text,
                    style_class: `sd-whub-task-lbl${item.done ? ' done' : ''}`,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                rowBtn.set_child(row);
                rowBtn.connect('clicked', () => {
                    // Relê do disco antes de gravar para não sobrescrever edições externas
                    const freshRaw = this._readProfileFile('tasks', profileId, {strict: true});
                    if (freshRaw === null)
                        return;
                    const fresh = parseMarkdownDoc(freshRaw);
                    const match = fresh.items.find(it => it.text === item.text && it.done === item.done)
                        ?? fresh.items.find(it => it.text === item.text);
                    if (match) {
                        match.done = !match.done;
                        this._writeProfileFile('tasks', profileId, serializeMarkdownDoc(fresh.doc));
                    }
                    this._rebuildMenu();
                });
                listBox.add_child(rowBtn);
            }
            body.add_child(listBox);
        }

        const taskDraftKey = `${profileId}:agora`;
        const addEntry = new St.Entry({
            style_class: 'sd-whub-entry',
            hint_text: `+ Nova tarefa em ${profileMeta.label}…`,
            text: this._drafts[taskDraftKey] || '',
            can_focus: true,
            x_expand: true,
        });
        this._activeEntry = addEntry;
        addEntry.clutter_text.connect('text-changed', () => {
            this._drafts[taskDraftKey] = addEntry.get_text() || '';
        });
        addEntry.clutter_text.connect('activate', () => {
            const txt = addEntry.get_text().trim();
            if (!txt)
                return;
            const freshRaw = this._readProfileFile('tasks', profileId, {strict: true});
            if (freshRaw === null)
                return;
            const fresh = parseMarkdownDoc(freshRaw);
            fresh.doc.push({kind: 'task', item: {done: false, text: txt, indent: '', bullet: '-'}});
            if (this._writeProfileFile('tasks', profileId, serializeMarkdownDoc(fresh.doc))) {
                this._drafts[taskDraftKey] = '';
                this._activeEntry = null;
                this._rebuildMenu();
                this._refocusEntryLater();
            }
        });
        body.add_child(addEntry);

        // 4) Portas dev ativas (em Trabalho, se o applet devports tiver portas)
        if (profileId === 'trabalho') {
            const devPorts = this._getApplet('devports');
            const ports = Array.isArray(devPorts?._ports) ? devPorts._ports.slice(0, 4) : [];
            if (ports.length > 0) {
                const pRow = new St.BoxLayout({style_class: 'sd-whub-ports-row', x_expand: true});
                for (const p of ports) {
                    const chip = new St.Button({
                        style_class: 'sd-whub-port-chip',
                        label: `:${p.port} ${p.procName || p.proc || ''}`.trim(),
                    });
                    chip.connect('clicked', () => {
                        this.menu.close();
                        try {
                            Gio.AppInfo.launch_default_for_uri(
                                `http://localhost:${p.port}`,
                                global.create_app_launch_context(0, -1)
                            );
                        } catch (_e) {}
                    });
                    pRow.add_child(chip);
                }
                body.add_child(pRow);
            }
        }
    }

    // ── Aba #7: Recentes (Arquivos assíncronos, Clipboard e Apps fechados) ──
    _buildTabRecentes(body) {
        // 1) Arquivos recentes (leitura assíncrona de recently-used.xbel)
        body.add_child(new St.Label({text: 'Arquivos recentes', style_class: 'sd-whub-sec-title'}));
        const filesHost = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-whub-list'});
        filesHost.add_child(new St.Label({text: 'Carregando recentes…', style_class: 'sd-whub-empty'}));
        body.add_child(filesHost);

        const gen = this._recentGen;
        loadRecentFilesAsync(4, files => {
            if (this._destroyed || gen !== this._recentGen || !filesHost.get_stage())
                return;
            filesHost.destroy_all_children();
            if (files.length === 0) {
                filesHost.add_child(new St.Label({text: 'Nenhum arquivo recente encontrado.', style_class: 'sd-whub-empty'}));
                return;
            }
            for (const f of files) {
                const btn = new St.Button({style_class: 'sd-whub-task-row', x_expand: true, can_focus: true});
                const row = new St.BoxLayout({style: 'spacing: 8px;', y_align: Clutter.ActorAlign.CENTER});
                row.add_child(new St.Icon({icon_name: 'text-x-generic-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER}));
                const lbl = new St.Label({text: f.name, style_class: 'sd-whub-task-lbl', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                btn.set_child(row);
                btn.connect('clicked', () => {
                    this.menu.close();
                    try { Gio.AppInfo.launch_default_for_uri(f.uri, global.create_app_launch_context(0, -1)); } catch (_e) {}
                });
                filesHost.add_child(btn);
            }
        });

        // 2) Últimos itens do Clipboard
        const clip = this._getApplet('clipboard');
        const clipItems = Array.isArray(clip?._items)
            ? clip._items.filter(it => typeof it?.text === 'string' && it.text.trim()).slice(0, 3)
            : [];
        if (clipItems.length > 0) {
            body.add_child(new St.Label({text: 'Área de transferência', style_class: 'sd-whub-sec-title'}));
            const cList = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-whub-list'});
            for (const it of clipItems) {
                const preview = it.text.replace(/\s+/g, ' ').trim();
                const btn = new St.Button({style_class: 'sd-whub-task-row', x_expand: true, can_focus: true});
                const row = new St.BoxLayout({style: 'spacing: 8px;', y_align: Clutter.ActorAlign.CENTER});
                row.add_child(new St.Icon({icon_name: 'edit-copy-symbolic', icon_size: 13, y_align: Clutter.ActorAlign.CENTER}));
                const lbl = new St.Label({text: preview, style_class: 'sd-whub-task-lbl', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                btn.set_child(row);
                btn.connect('clicked', () => {
                    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, it.text);
                    this.menu.close();
                    global._shelldeck?.livePill?.flash?.('edit-copy-symbolic', 'Copiado', preview.slice(0, 42), '#64d2ff', 2);
                });
                cList.add_child(btn);
            }
            body.add_child(cList);
        }

        // 3) Apps fechados recentemente (reabrir em 1 clique)
        const closedApps = this._recentClosedAppIds
            .map(id => this._appSys.lookup_app(id))
            .filter(Boolean)
            .slice(0, 4);
        if (closedApps.length > 0) {
            body.add_child(new St.Label({text: 'Reabrir apps fechados', style_class: 'sd-whub-sec-title'}));
            const aRow = new St.BoxLayout({style_class: 'sd-whub-ports-row', x_expand: true});
            for (const app of closedApps) {
                const chip = new St.Button({style_class: 'sd-whub-port-chip', can_focus: true});
                const r = new St.BoxLayout({style: 'spacing: 5px;', y_align: Clutter.ActorAlign.CENTER});
                r.add_child(app.create_icon_texture(14));
                const n = app.get_name() || 'App';
                r.add_child(new St.Label({
                    text: n.length > 14 ? `${n.slice(0, 13)}…` : n,
                    style_class: 'sd-whub-shield-lbl',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                chip.set_child(r);
                chip.connect('clicked', () => {
                    this.menu.close();
                    app.activate();
                });
                aRow.add_child(chip);
            }
            body.add_child(aRow);
        }
    }

    // ── Aba #8: Notas (Scratchpad instantâneo separado por área) ─────────
    _buildTabNotas(body, profileId, profileMeta) {
        const raw = this._readProfileFile('notes', profileId);
        const rawLines = raw ? raw.replace(/\r\n/g, '\n').split('\n') : [];
        if (rawLines.length && rawLines[rawLines.length - 1] === '')
            rawLines.pop();
        const entries = rawLines
            .map((text, lineIdx) => ({text, lineIdx}))
            .filter(e => e.text.trim().length > 0);

        const hdr = new St.BoxLayout({style_class: 'sd-whub-sec-hdr', x_expand: true});
        hdr.add_child(new St.Label({
            text: `Notas rápidas · ${profileMeta.label}`,
            style_class: 'sd-whub-sec-title',
            x_expand: true,
        }));
        hdr.add_child(new St.Label({
            text: `${entries.length}`,
            style_class: 'sd-whub-sec-meta',
        }));
        body.add_child(hdr);

        const noteDraftKey = `${profileId}:notas`;
        const noteEntry = new St.Entry({
            style_class: 'sd-whub-entry',
            hint_text: `Anotar em ${profileMeta.label} e pressionar Enter…`,
            text: this._drafts[noteDraftKey] || '',
            can_focus: true,
            x_expand: true,
        });
        this._activeEntry = noteEntry;
        noteEntry.clutter_text.connect('text-changed', () => {
            this._drafts[noteDraftKey] = noteEntry.get_text() || '';
        });
        noteEntry.clutter_text.connect('activate', () => {
            const txt = noteEntry.get_text().trim();
            if (!txt)
                return;
            // Relê do disco antes de gravar para preservar alterações externas (ex.: Obsidian / Notas)
            const freshRaw = this._readProfileFile('notes', profileId, {strict: true});
            if (freshRaw === null)
                return;
            const next = freshRaw && !freshRaw.endsWith('\n') ? `${freshRaw}\n${txt}\n` : `${freshRaw}${txt}\n`;
            if (this._writeProfileFile('notes', profileId, next)) {
                this._drafts[noteDraftKey] = '';
                this._activeEntry = null;
                this._rebuildMenu();
                this._refocusEntryLater();
            }
        });
        body.add_child(noteEntry);

        if (entries.length === 0) {
            body.add_child(new St.Label({
                text: `Sem anotações em ${profileMeta.label} ainda.`,
                style_class: 'sd-whub-empty',
            }));
        } else {
            const scroll = new St.ScrollView({
                style_class: 'sd-whub-notes-scroll',
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                overlay_scrollbars: true,
                x_expand: true,
            });
            const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-whub-list'});
            const recentEntries = [...entries].reverse().slice(0, 12);
            for (const entry of recentEntries) {
                const rowBox = new St.BoxLayout({style_class: 'sd-whub-note-row', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
                const copyBtn = new St.Button({x_expand: true, can_focus: true});
                const lbl = new St.Label({
                    text: entry.text.replace(/^[-*]\s+/, ''),
                    style_class: 'sd-whub-note-lbl',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                copyBtn.set_child(lbl);
                copyBtn.connect('clicked', () => {
                    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, entry.text);
                    global._shelldeck?.livePill?.flash?.('edit-copy-symbolic', 'Nota copiada', entry.text.slice(0, 42), profileMeta.color, 2);
                });
                rowBox.add_child(copyBtn);

                const delBtn = new St.Button({
                    style_class: 'sd-dock-preview-close',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
                    y_align: Clutter.ActorAlign.CENTER,
                });
                delBtn.connect('clicked', () => {
                    // Relê do disco e remove apenas a linha específica, preservando todas as linhas em branco
                    const freshRaw = this._readProfileFile('notes', profileId, {strict: true});
                    if (freshRaw === null)
                        return;
                    const freshLines = freshRaw ? freshRaw.replace(/\r\n/g, '\n').split('\n') : [];
                    const hadTrailingNl = freshRaw.endsWith('\n');
                    if (hadTrailingNl && freshLines.length && freshLines[freshLines.length - 1] === '')
                        freshLines.pop();
                    const idx = freshLines[entry.lineIdx] === entry.text
                        ? entry.lineIdx
                        : freshLines.lastIndexOf(entry.text);
                    if (idx >= 0) {
                        freshLines.splice(idx, 1);
                        const out = freshLines.length ? `${freshLines.join('\n')}\n` : '';
                        this._writeProfileFile('notes', profileId, out);
                        this._rebuildMenu();
                    }
                });
                rowBox.add_child(delBtn);
                list.add_child(rowBox);
            }
            scroll.set_child(list);
            body.add_child(scroll);
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancelMenuRebuild();
        this._untrackWin();
        const qs = Main.panel?.statusArea?.quickSettings;
        try { qs?._remoteAccess?.disconnectObject?.(this); } catch (_e) {}
        try { qs?._screenRecording?.disconnectObject?.(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this._notifSettings?.disconnectObject?.(this); } catch (_e) {}
        try { this.menu?.disconnectObject(this); } catch (_e) {}
        super.destroy();
    }
});
