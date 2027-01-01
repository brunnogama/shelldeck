// Applet Pílula de Contexto e Janelas (canto superior esquerdo da Topbar):
// - Exibe o contexto ativo (Pessoal / Estudo / Trabalho) + ícone e título limpo da janela em foco
// - Clique abre um Mini Mission Control elegante: abas de áreas de trabalho no topo (com nome,
//   cor, contador de janelas e botão "+") e grade 2×N de miniaturas ao vivo (Clutter.Clone)
// - Clique numa miniatura ativa a janela (e muda para a área dela); clique do meio ou "×" fecha
// - Scroll sobre a pílula na barra alterna entre as janelas abertas da área atual
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {activateWindowReliably} from './appFoldersUi.js';
import {getProfileMeta, getWorkspaceProfile} from './profilesStore.js';

const TITLE_SUFFIX_RE = /\s+[-—–|·]\s+(Visual Studio Code|Code|Mozilla Firefox|Firefox|Google Chrome|Chrome|Chromium|Brave|Vivaldi|Zen Browser|Microsoft Edge|Nautilus|Arquivos|Files|GNOME Terminal|Ptyxis|Alacritty|Kitty)$/i;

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

export const WindowPillApplet = GObject.registerClass(
class WindowPillApplet extends Applet {
    _init(ctx) {
        super._init('windowpill', 'Contexto e Janela Ativa');
        this.defaultBox = 'left';
        this.defaultIndex = 2;
        this._settings = ctx.settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._trackedWin = null;
        this._winTitleSigId = 0;
        this._menuWinSigs = [];
        this._menuRebuildIdleId = 0;
        this._selectedWsIdx = 0;
        this._lastScrollMs = 0;
        this._destroyed = false;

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

        // Sinais de foco, workspace e perfil
        global.display.connectObject('notify::focus-window', () => this._syncFocus(), this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._selectedWsIdx = global.workspace_manager.get_active_workspace_index();
                this._syncContext();
                if (this.menu.isOpen)
                    this._scheduleMenuRebuild();
            },
            'workspace-added', () => this._scheduleMenuRebuild(),
            'workspace-removed', () => this._scheduleMenuRebuild(),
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
            this
        );
        const onSharingChanged = () => {
            this._updateWinText(this._trackedWin);
            this._scheduleMenuRebuild();
        };
        const qs = Main.panel?.statusArea?.quickSettings;
        qs?._remoteAccess?.connectObject?.('notify::visible', onSharingChanged, this);
        qs?._screenRecording?.connectObject?.('notify::visible', onSharingChanged, this);

        this.menu.connectObject('open-state-changed', (_m, open) => {
            if (open) {
                this._selectedWsIdx = global.workspace_manager.get_active_workspace_index();
                this._rebuildMenu();
            } else {
                this._cancelMenuRebuild();
                this._clearMenuWinSigs();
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

    _clearMenuWinSigs() {
        for (const [w, sigId] of this._menuWinSigs.splice(0)) {
            try { w.disconnect(sigId); } catch (_e) {}
        }
    }

    _cancelMenuRebuild() {
        if (this._menuRebuildIdleId) {
            GLib.source_remove(this._menuRebuildIdleId);
            this._menuRebuildIdleId = 0;
        }
    }

    _scheduleMenuRebuild() {
        if (this._destroyed || !this.menu?.isOpen || this._menuRebuildIdleId)
            return;
        this._menuRebuildIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._menuRebuildIdleId = 0;
            if (!this._destroyed && this.menu?.isOpen)
                this._rebuildMenu();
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
        // Ordem estável para ciclar por todas as janelas sem ficar em vai-e-volta entre as 2 mais recentes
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

    _rebuildMenu() {
        this._clearMenuWinSigs();
        this._content.destroy_all_children();

        const wm = global.workspace_manager;
        const nWs = wm.n_workspaces;
        const activeWsIdx = wm.get_active_workspace_index();
        if (this._selectedWsIdx < 0 || this._selectedWsIdx >= nWs)
            this._selectedWsIdx = activeWsIdx;

        const root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-wpill-mc-root',
        });

        // ── 1. Abas de Áreas de Trabalho em trilho segmentado único + botão "+" ──
        const headerWrap = new St.BoxLayout({
            style_class: 'sd-wpill-ws-hdr',
            x_expand: true,
        });
        const headerRow = new St.BoxLayout({
            style_class: 'sd-wpill-ws-hdr-inner',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const tabsRow = new St.BoxLayout({
            style_class: 'sd-seg-bar sd-wpill-ws-tabs',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (let i = 0; i < nWs; i++) {
            const meta = getProfileMeta(getWorkspaceProfile(this._settings, i));
            const wsName = this._getWsCustomName(i);
            const wsWins = this._getWsWindows(i);
            const isSelected = i === this._selectedWsIdx;
            const isActive = i === activeWsIdx;

            const tab = new St.Button({
                style_class: `button sd-seg-btn sd-wpill-ws-tab${isSelected ? ' sd-seg-btn-on selected' : ''}${isActive ? ' current' : ''}`,
                can_focus: true,
            });
            const inner = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-seg-inner',
            });
            inner.add_child(new St.Widget({
                style_class: 'sd-wpill-ctx-dot',
                y_align: Clutter.ActorAlign.CENTER,
                style: `background-color: ${meta.color};${isSelected ? ` box-shadow: 0 0 6px ${meta.color};` : ''}`,
            }));
            inner.add_child(new St.Label({
                text: wsName,
                style_class: 'sd-wpill-ws-name',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (wsWins.length > 0) {
                inner.add_child(new St.Label({
                    text: String(wsWins.length),
                    style_class: 'sd-wpill-ws-count',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            tab.set_child(inner);
            tab.connect('clicked', () => {
                this._selectedWsIdx = i;
                if (i !== wm.get_active_workspace_index()) {
                    wm.get_workspace_by_index(i)?.activate(global.get_current_time());
                    return;
                }
                this._scheduleMenuRebuild();
            });
            tabsRow.add_child(tab);
        }
        headerRow.add_child(tabsRow);

        // Botão "+" circular padronizado para criar nova área de trabalho
        if (nWs < 6) {
            const addWsBtn = new St.Button({
                style_class: 'button sd-card-ico-btn sd-wpill-ws-add',
                can_focus: true,
                child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 13}),
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Nova área de trabalho',
            });
            addWsBtn.connect('clicked', () => {
                try {
                    const newWs = wm.append_new_workspace(false, global.get_current_time());
                    this._selectedWsIdx = newWs?.index?.() ?? (wm.n_workspaces - 1);
                    this._scheduleMenuRebuild();
                } catch (_e) {}
            });
            headerRow.add_child(addWsBtn);
        }
        headerWrap.add_child(headerRow);
        root.add_child(headerWrap);

        // ── 2. Grade 2×N de miniaturas ao vivo da área selecionada ──
        const wins = this._getWsWindows(this._selectedWsIdx);
        const selMeta = getProfileMeta(getWorkspaceProfile(this._settings, this._selectedWsIdx));
        const selName = this._getWsCustomName(this._selectedWsIdx);
        const isSharing = this._isScreenSharing();

        // Se estiver espiando outra área, oferece botão rápido "Ir para <área>"
        if (this._selectedWsIdx !== activeWsIdx) {
            const goBtn = new St.Button({
                style_class: 'sd-wpill-go-ws',
                label: `Ir para ${selName}`,
                x_expand: true,
                style: `border-color: ${selMeta.color};`,
            });
            goBtn.connect('clicked', () => {
                this.menu.close(false);
                wm.get_workspace_by_index(this._selectedWsIdx)?.activate(global.get_current_time());
            });
            root.add_child(goBtn);
        }

        if (wins.length === 0) {
            const empty = new St.Label({
                text: `Nenhuma janela aberta em ${selName}.`,
                style_class: 'sd-wpill-mc-empty',
                x_align: Clutter.ActorAlign.CENTER,
            });
            root.add_child(empty);
        } else {
            const THUMB_W = 196;
            const THUMB_H = 112;
            const grid = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-wpill-mc-grid',
                x_align: Clutter.ActorAlign.CENTER,
            });

            const COLS = 2;
            for (let i = 0; i < wins.length; i += COLS) {
                const row = new St.BoxLayout({
                    style_class: 'sd-wpill-mc-row',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                for (let j = 0; j < COLS && i + j < wins.length; j++) {
                    const w = wins[i + j];
                    const app = this._tracker?.get_window_app?.(w);
                    const card = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: `sd-wpill-mc-card${w.has_focus() ? ' active' : ''}${w.minimized ? ' minimized' : ''}`,
                        reactive: true,
                    });

                    let activating = false;
                    const activateCardWindow = () => {
                        if (activating) return;
                        activating = true;
                        this.menu.close(false);
                        // Ativa no próximo idle após o popModal do PopupMenu terminar (evita o Mutter devolver o foco à janela anterior)
                        if (this._activateWinIdleId) {
                            GLib.source_remove(this._activateWinIdleId);
                            this._activateWinIdleId = 0;
                        }
                        this._activateWinIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            this._activateWinIdleId = 0;
                            if (!this._destroyed)
                                activateWindowReliably(w);
                            return GLib.SOURCE_REMOVE;
                        });
                    };

                    // Clique do meio no cartão fecha a janela
                    card.connect('button-press-event', (_a, ev) => {
                        if (ev.get_button() === 2) {
                            if (w.get_compositor_private?.())
                                w.delete(global.get_current_time());
                            return Clutter.EVENT_STOP;
                        }
                        return Clutter.EVENT_PROPAGATE;
                    });
                    // Clique esquerdo no cabeçalho/cartão ativa no release (evita vazar release para a janela de baixo)
                    card.connect('button-release-event', (_a, ev) => {
                        if (ev.get_button() === 1) {
                            const src = ev.get_source?.();
                            if (src === xBtn || (src && xBtn.contains(src)))
                                return Clutter.EVENT_PROPAGATE;
                            if (src === thumbBtn || (src && thumbBtn.contains(src)))
                                return Clutter.EVENT_PROPAGATE;
                            activateCardWindow();
                            return Clutter.EVENT_STOP;
                        }
                        return Clutter.EVENT_PROPAGATE;
                    });

                    const top = new St.BoxLayout({style_class: 'sd-wpill-mc-top', y_align: Clutter.ActorAlign.CENTER});
                    if (app) {
                        const ico = app.create_icon_texture(15);
                        ico.y_align = Clutter.ActorAlign.CENTER;
                        top.add_child(ico);
                    }
                    const rawTitle = isSharing
                        ? (app?.get_name?.() || 'Janela')
                        : (w.get_title?.() || app?.get_name?.() || 'Janela');
                    const lbl = new St.Label({
                        text: rawTitle,
                        style_class: 'sd-wpill-mc-title',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    top.add_child(lbl);

                    const xBtn = new St.Button({
                        style_class: 'sd-dock-preview-close',
                        child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    xBtn.connect('clicked', () => {
                        if (w.get_compositor_private?.())
                            w.delete(global.get_current_time());
                    });
                    top.add_child(xBtn);
                    card.add_child(top);

                    // Atualiza a grade ao vivo (em idle para evitar recriar janela em destruição)
                    const unmanId = w.connect('unmanaged', () => {
                        this._scheduleMenuRebuild();
                    });
                    this._menuWinSigs.push([w, unmanId]);

                    let thumb = null;
                    if (!isSharing) {
                        try {
                            const actor = w.get_compositor_private?.();
                            const [aw, ah] = actor ? actor.get_size() : [0, 0];
                            if (actor && aw > 0 && ah > 0) {
                                const sc = Math.min(THUMB_W / aw, THUMB_H / ah);
                                thumb = new Clutter.Clone({
                                    source: actor,
                                    width: Math.max(1, Math.round(aw * sc)),
                                    height: Math.max(1, Math.round(ah * sc)),
                                });
                            }
                        } catch (_e) {}
                    }
                    if (!thumb) {
                        thumb = app
                            ? app.create_icon_texture(48)
                            : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 48});
                    }

                    const thumbBtn = new St.Button({
                        style_class: 'sd-dock-preview-thumb',
                        width: THUMB_W,
                        height: THUMB_H,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                        child: thumb,
                    });
                    thumbBtn.connect('clicked', () => activateCardWindow());
                    card.add_child(thumbBtn);
                    row.add_child(card);
                }
                grid.add_child(row);
            }

            if (wins.length > 4) {
                const scroll = new St.ScrollView({
                    style_class: 'sd-wpill-mc-scroll',
                    x_align: Clutter.ActorAlign.CENTER,
                    hscrollbar_policy: St.PolicyType.NEVER,
                    vscrollbar_policy: St.PolicyType.AUTOMATIC,
                    overlay_scrollbars: true,
                });
                scroll.set_child(grid);
                root.add_child(scroll);
            } else {
                root.add_child(grid);
            }
        }

        this._content.add_child(root);
    }

    destroy() {
        this._destroyed = true;
        if (this._activateWinIdleId) {
            GLib.source_remove(this._activateWinIdleId);
            this._activateWinIdleId = 0;
        }
        this._cancelMenuRebuild();
        this._untrackWin();
        this._clearMenuWinSigs();
        const qs = Main.panel?.statusArea?.quickSettings;
        try { qs?._remoteAccess?.disconnectObject?.(this); } catch (_e) {}
        try { qs?._screenRecording?.disconnectObject?.(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this.menu?.disconnectObject(this); } catch (_e) {}
        super.destroy();
    }
});
