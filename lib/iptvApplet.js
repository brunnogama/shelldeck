// Applet IPTV & Player PiP do ShellDeck:
// Lista de canais M3U/M3U8, busca, favoritos, logos personalizados e controle de janela PiP
// (Sempre no topo, Todas as áreas de trabalho, cantos, lateral Ultrawide e troca de monitor).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

const APP_ID = 'br.com.shelldeck.IptvPlayer';
const DEC = new TextDecoder();

function dataFilePath() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'shelldeck', 'iptv.json']);
}

function cacheLogoDir() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'iptv', 'logos']);
}

function sha1Prefix16(str) {
    const cs = new GLib.Checksum(GLib.ChecksumType.SHA1);
    cs.update(str);
    return cs.get_string().slice(0, 16);
}

function defaultData() {
    return {
        sources: [],
        quickChannels: [],
        totalChannels: 0,
        channels: [],
        favorites: [],
        customLogos: {},
        customNames: {},
        recent: [],
        lastChannelId: '',
        pipMode: true,
        alwaysOnTop: false,
        sticky: false,
        volume: 0.85,
        muted: false,
    };
}

export const IptvApplet = GObject.registerClass(
class IptvApplet extends Applet {
    _init(ctx) {
        super._init('iptv', 'IPTV & Player PiP');
        this._ctx = ctx;
        this._extDir = ctx.extensionDir;
        this._destroyed = false;
        this._data = defaultData();
        this._loadedOk = false;
        this._tab = 'favorites';
        this._query = '';
        this._playerWin = null;
        this._winUnmanagedId = 0;
        this._winCreatedId = 0;
        this._pendingWins = new Map();
        this._timers = new Set();
        this._monitor = null;
        this._reloadId = 0;
        this._loadCanc = null;
        this._lastCorner = 'br';

        this.setFallbackIcon('tv-symbolic');
        this._buildMenu();
        this._loadDataAsync();
        this._watchDataFile();
        this._watchWindows();
    }

    _addTimeout(ms, cb) {
        let id = 0;
        id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers.delete(id);
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            return cb();
        });
        this._timers.add(id);
        return id;
    }

    _scriptPath() {
        return this._extDir
            ? this._extDir.get_child('lib').get_child('iptv_player.py').get_path()
            : GLib.build_filenamev([GLib.get_home_dir(), '.local/share/gnome-shell/extensions/meny@brunogama/lib/iptv_player.py']);
    }

    _spawnPlayer(args = []) {
        try {
            const argv = ['python3', this._scriptPath(), ...args];
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            console.error(`[meny] iptv spawn: ${e.message}`);
            Main.notify('ShellDeck IPTV', `Não foi possível abrir o player: ${e.message}`);
        }
    }

    _loadDataAsync() {
        if (this._loadCanc) {
            try { this._loadCanc.cancel(); } catch (_e) {}
        }
        const canc = new Gio.Cancellable();
        this._loadCanc = canc;
        const f = Gio.File.new_for_path(dataFilePath());
        f.load_contents_async(canc, (file, res) => {
            if (this._destroyed || canc.is_cancelled())
                return;
            const base = defaultData();
            try {
                const [ok, bytes] = file.load_contents_finish(res);
                if (ok) {
                    const parsed = JSON.parse(DEC.decode(bytes));
                    if (parsed && typeof parsed === 'object') {
                        for (const k of Object.keys(base)) {
                            if (k in parsed && typeof parsed[k] === typeof base[k])
                                base[k] = parsed[k];
                        }
                        this._data = base;
                        this._loadedOk = true;
                    }
                }
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    this._data = base;
                    this._loadedOk = true;
                } else if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                    // Mantém dados anteriores em memória e evita sobrescrever o arquivo em disco
                    this._loadedOk = false;
                    console.error(`[meny] iptv loadData: ${e.message}`);
                }
            }
            if (this._tab === 'favorites' && (!this._data.favorites || this._data.favorites.length === 0))
                this._tab = 'all';
            this._refreshUi();
        });
    }

    _saveDataPatch(patch) {
        if (!this._loadedOk)
            return;
        Object.assign(this._data, patch);
        try {
            const dir = GLib.path_get_dirname(dataFilePath());
            GLib.mkdir_with_parents(dir, 0o700);
            const f = Gio.File.new_for_path(dataFilePath());
            const bytes = new GLib.Bytes(JSON.stringify(this._data, null, 2));
            f.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.PRIVATE, null, (file, res) => {
                try { file.replace_contents_finish(res); } catch (e) {
                    console.error(`[meny] iptv saveData: ${e.message}`);
                }
            });
        } catch (e) {
            console.error(`[meny] iptv saveData: ${e.message}`);
        }
    }

    _watchDataFile() {
        try {
            const dirPath = GLib.build_filenamev([GLib.get_user_config_dir(), 'shelldeck']);
            GLib.mkdir_with_parents(dirPath, 0o700);
            const dir = Gio.File.new_for_path(dirPath);
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', (_m, file) => {
                if (this._destroyed) return;
                if (file && file.get_basename() !== 'iptv.json')
                    return;
                if (this._reloadId) {
                    GLib.source_remove(this._reloadId);
                    this._timers.delete(this._reloadId);
                    this._reloadId = 0;
                }
                this._reloadId = this._addTimeout(250, () => {
                    this._reloadId = 0;
                    this._loadDataAsync();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.error(`[meny] iptv monitor: ${e.message}`);
        }
    }

    // ---- Detecção & posicionamento nativo da janela do Player no GNOME Shell ----

    _isPlayerWindow(win) {
        if (!win) return false;
        const appId = win.get_gtk_application_id?.() || '';
        const wmClass = win.get_wm_class?.() || '';
        return appId === APP_ID || wmClass === APP_ID || wmClass.toLowerCase().includes('shelldeck.iptvplayer');
    }

    _watchWindows() {
        for (const actor of global.get_window_actors()) {
            const win = actor.get_meta_window?.();
            if (this._isPlayerWindow(win)) {
                this._attachPlayerWindow(win);
                break;
            }
        }
        this._winCreatedId = global.display.connect('window-created', (_d, win) => {
            if (this._destroyed || !win) return;
            const checkAndAttach = () => {
                if (this._destroyed || !this._isPlayerWindow(win))
                    return false;
                this._untrackPendingWin(win);
                this._attachPlayerWindow(win);
                this._addTimeout(180, () => {
                    if (this._playerWin === win)
                        this._applyWindowFlags(win);
                    return GLib.SOURCE_REMOVE;
                });
                return true;
            };
            if (checkAndAttach())
                return;

            // No Wayland, gtk_application_id / wm_class podem chegar após window-created
            const ids = [
                win.connect('notify::gtk-application-id', () => checkAndAttach()),
                win.connect('notify::wm-class', () => checkAndAttach()),
                win.connect('unmanaged', () => this._untrackPendingWin(win)),
            ];
            this._pendingWins.set(win, ids);
            this._addTimeout(1500, () => {
                if (!checkAndAttach())
                    this._untrackPendingWin(win);
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _untrackPendingWin(win) {
        const ids = this._pendingWins.get(win);
        if (!ids) return;
        for (const id of ids) {
            try { win.disconnect(id); } catch (_e) {}
        }
        this._pendingWins.delete(win);
    }

    _attachPlayerWindow(win) {
        if (this._playerWin === win)
            return;
        this._detachPlayerWindow();
        this._playerWin = win;
        this._winUnmanagedId = win.connect('unmanaged', () => {
            this._detachPlayerWindow();
            this._refreshWindowControls();
        });
        this._refreshWindowControls();
    }

    _detachPlayerWindow() {
        if (this._playerWin && this._winUnmanagedId) {
            try { this._playerWin.disconnect(this._winUnmanagedId); } catch (_e) {}
        }
        this._playerWin = null;
        this._winUnmanagedId = 0;
    }

    _applyWindowFlags(win) {
        if (!win) return;
        try {
            if (this._data.alwaysOnTop)
                win.make_above();
            else
                win.unmake_above();
            if (this._data.sticky)
                win.stick();
            else
                win.unstick();
        } catch (_e) {}
        this._refreshWindowControls();
    }

    _moveWindow(mode, monitorIdx = null) {
        const win = this._playerWin;
        if (!win) return;
        const monIdx = monitorIdx !== null
            ? monitorIdx
            : win.get_monitor();
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);
        if (!wa) return;

        try {
            if (win.is_maximized?.())
                win.unmaximize();
            else if (win.get_maximized?.())
                win.unmaximize(Meta.MaximizeFlags.BOTH);
            if (win.is_fullscreen?.())
                win.unmake_fullscreen();

            const margin = 16;
            let w, h, x, y;
            if (mode === 'left-third' || mode === 'right-third') {
                w = Math.round(Math.min(720, Math.max(420, wa.width * 0.30)));
                h = Math.round(w * 9 / 16);
                x = mode === 'left-third' ? wa.x + margin : wa.x + wa.width - w - margin;
                y = wa.y + wa.height - h - margin;
            } else {
                w = Math.round(Math.min(540, Math.max(400, wa.width * 0.25)));
                h = Math.round(w * 9 / 16);
                const isRight = mode === 'tr' || mode === 'br';
                const isBottom = mode === 'bl' || mode === 'br';
                x = isRight ? wa.x + wa.width - w - margin : wa.x + margin;
                y = isBottom ? wa.y + wa.height - h - margin : wa.y + margin;
            }
            this._lastCorner = mode;
            win.move_resize_frame(true, x, y, w, h);
            win.raise();
        } catch (e) {
            console.error(`[meny] iptv moveWindow: ${e.message}`);
        }
    }

    // ---- Construção do menu ----

    _buildMenu() {
        this._card = new MenuCard({
            iconName: 'tv-symbolic',
            title: 'IPTV · Canais & PiP',
            detail: 'Nenhuma lista carregada',
        });
        this._content.add_child(this._card);

        const body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-iptv-body',
        });
        this._content.add_child(body);

        // Ações rápidas no topo
        const topActions = new St.BoxLayout({style_class: 'sd-iptv-top-actions', x_expand: true});
        const mkTopBtn = (icon, label, cb) => {
            const b = new St.Button({style_class: 'sd-iptv-pill-btn', x_expand: true, reactive: true, can_focus: true});
            const bx = new St.BoxLayout({style_class: 'sd-iptv-btn-inner', x_align: Clutter.ActorAlign.CENTER});
            bx.add_child(new St.Icon({icon_name: icon, icon_size: 14}));
            bx.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            b.set_child(bx);
            b.connect('clicked', cb);
            return b;
        };
        topActions.add_child(mkTopBtn('document-open-symbolic', 'Subir .m3u', () => {
            this.menu.close();
            this._spawnPlayer(['--manage', '--import-file']);
        }));
        topActions.add_child(mkTopBtn('list-add-symbolic', 'URL', () => {
            this.menu.close();
            this._spawnPlayer(['--manage', '--add-url']);
        }));
        topActions.add_child(mkTopBtn('image-x-generic-symbolic', 'Logos / Player', () => {
            this.menu.close();
            this._spawnPlayer(['--manage']);
        }));
        body.add_child(topActions);

        // Controles da janela ativa (visível quando o player está aberto)
        this._winSection = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-iptv-win-section',
            x_expand: true,
            visible: false,
        });
        body.add_child(this._winSection);

        const mediaRow = new St.BoxLayout({style_class: 'sd-iptv-ctrl-row', x_expand: true});
        const mkCtrl = (icon, tip, cb) => {
            const b = new St.Button({
                style_class: 'sd-iptv-icon-btn',
                x_expand: true,
                reactive: true,
                can_focus: true,
                accessible_name: tip,
            });
            b.set_child(new St.Icon({icon_name: icon, icon_size: 15}));
            b.connect('clicked', cb);
            return b;
        };
        mediaRow.add_child(mkCtrl('media-skip-backward-symbolic', 'Anterior', () => this._spawnPlayer(['--prev'])));
        mediaRow.add_child(mkCtrl('media-playback-start-symbolic', 'Play/Pause', () => this._spawnPlayer(['--toggle-pause'])));
        mediaRow.add_child(mkCtrl('media-skip-forward-symbolic', 'Próximo', () => this._spawnPlayer(['--next'])));
        mediaRow.add_child(mkCtrl('audio-volume-muted-symbolic', 'Mudo', () => this._spawnPlayer(['--toggle-mute'])));
        mediaRow.add_child(mkCtrl('view-restore-symbolic', 'PiP / Completo', () => this._spawnPlayer(['--toggle-pip'])));
        mediaRow.add_child(mkCtrl('window-close-symbolic', 'Fechar', () => this._spawnPlayer(['--quit'])));
        this._winSection.add_child(mediaRow);

        const flagRow = new St.BoxLayout({style_class: 'sd-iptv-ctrl-row', x_expand: true});
        this._pinBtn = new St.Button({style_class: 'sd-iptv-pill-btn', x_expand: true, label: '📌 Sempre no topo'});
        this._pinBtn.connect('clicked', () => {
            this._saveDataPatch({alwaysOnTop: !this._data.alwaysOnTop});
            this._applyWindowFlags(this._playerWin);
        });
        this._stickBtn = new St.Button({style_class: 'sd-iptv-pill-btn', x_expand: true, label: '🌐 Todas as áreas'});
        this._stickBtn.connect('clicked', () => {
            this._saveDataPatch({sticky: !this._data.sticky});
            this._applyWindowFlags(this._playerWin);
        });
        flagRow.add_child(this._pinBtn);
        flagRow.add_child(this._stickBtn);
        this._winSection.add_child(flagRow);

        const posRow = new St.BoxLayout({style_class: 'sd-iptv-ctrl-row', x_expand: true});
        for (const [label, key] of [['↖', 'tl'], ['↗', 'tr'], ['↙', 'bl'], ['↘', 'br'], ['◧ 1/3', 'left-third'], ['◨ 1/3', 'right-third']]) {
            const b = new St.Button({style_class: 'sd-iptv-mini-btn', x_expand: true, label});
            b.connect('clicked', () => this._moveWindow(key));
            posRow.add_child(b);
        }
        this._winSection.add_child(posRow);

        this._monRow = new St.BoxLayout({style_class: 'sd-iptv-ctrl-row', x_expand: true, visible: false});
        this._winSection.add_child(this._monRow);

        // Busca
        this._searchEntry = new St.Entry({
            style_class: 'sd-iptv-search',
            hint_text: 'Buscar canal ou categoria…',
            can_focus: true,
            x_expand: true,
        });
        this._searchEntry.clutter_text.connect('text-changed', () => {
            this._query = (this._searchEntry.get_text() || '').trim().toLowerCase();
            this._rebuildChannelRows();
        });
        body.add_child(this._searchEntry);

        // Abas
        const tabRow = new St.BoxLayout({style_class: 'sd-iptv-tabs', x_expand: true});
        this._tabBtns = {};
        for (const [tid, label] of [['favorites', '★ Favoritos'], ['recent', '⏱ Recentes'], ['all', '📺 Todos']]) {
            const b = new St.Button({style_class: 'sd-iptv-tab-btn', x_expand: true, label});
            b.connect('clicked', () => {
                this._tab = tid;
                this._syncTabs();
                this._rebuildChannelRows();
            });
            this._tabBtns[tid] = b;
            tabRow.add_child(b);
        }
        body.add_child(tabRow);

        // Lista com scroll
        this._scroll = new St.ScrollView({
            style_class: 'sd-iptv-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
        });
        this._listBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-iptv-list',
            x_expand: true,
        });
        this._scroll.set_child(this._listBox);
        body.add_child(this._scroll);

        this._footerLbl = new St.Label({style_class: 'sd-iptv-footer', text: ''});
        body.add_child(this._footerLbl);
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (isOpen) {
            this._loadDataAsync();
            this._refreshWindowControls();
        }
    }

    setLocked(locked) {
        if (locked && this._playerWin)
            this._spawnPlayer(['--pause']);
    }

    _refreshWindowControls() {
        const hasWin = Boolean(this._playerWin);
        if (this._winSection)
            this._winSection.visible = hasWin;
        if (this._fallback) {
            if (hasWin)
                this._fallback.add_style_class_name('sd-iptv-active-icon');
            else
                this._fallback.remove_style_class_name('sd-iptv-active-icon');
        }
        if (!hasWin) return;

        if (this._pinBtn) {
            if (this._data.alwaysOnTop)
                this._pinBtn.add_style_class_name('active');
            else
                this._pinBtn.remove_style_class_name('active');
        }
        if (this._stickBtn) {
            if (this._data.sticky)
                this._stickBtn.add_style_class_name('active');
            else
                this._stickBtn.remove_style_class_name('active');
        }

        const mons = Main.layoutManager.monitors || [];
        this._monRow.destroy_all_children();
        if (mons.length > 1) {
            this._monRow.visible = true;
            for (let i = 0; i < mons.length; i++) {
                const b = new St.Button({
                    style_class: 'sd-iptv-mini-btn',
                    x_expand: true,
                    label: `Monitor ${i + 1}`,
                });
                b.connect('clicked', () => this._moveWindow(this._lastCorner, i));
                this._monRow.add_child(b);
            }
        } else {
            this._monRow.visible = false;
        }
    }

    _syncTabs() {
        for (const [tid, b] of Object.entries(this._tabBtns || {})) {
            if (tid === this._tab)
                b.add_style_class_name('active');
            else
                b.remove_style_class_name('active');
        }
    }

    _refreshUi() {
        this._syncTabs();
        this._rebuildChannelRows();
        this._refreshWindowControls();
    }

    _resolveLogoFile(ch) {
        const custom = this._data.customLogos?.[ch.id];
        if (custom && GLib.file_test(custom, GLib.FileTest.IS_REGULAR))
            return custom;
        if (ch.logo && /^https?:\/\//i.test(ch.logo)) {
            const cached = GLib.build_filenamev([cacheLogoDir(), `${sha1Prefix16(ch.logo)}.img`]);
            if (GLib.file_test(cached, GLib.FileTest.IS_REGULAR))
                return cached;
        }
        return '';
    }

    _rebuildChannelRows() {
        if (!this._listBox) return;
        this._listBox.destroy_all_children();

        const all = (this._data.quickChannels && this._data.quickChannels.length > 0)
            ? this._data.quickChannels
            : (this._data.channels || []);
        const totalCount = Math.max(this._data.totalChannels || 0, all.length);
        const srcCount = (this._data.sources || []).length;
        this._card?.setDetail?.(totalCount > 0 ? `${totalCount} canais · ${srcCount} listas` : 'Nenhuma lista carregada');

        const favSet = new Set(this._data.favorites || []);
        let pool;
        if (this._tab === 'favorites') {
            pool = all.filter(c => favSet.has(c.id));
        } else if (this._tab === 'recent') {
            const byId = new Map(all.map(c => [c.id, c]));
            pool = (this._data.recent || []).map(id => byId.get(id)).filter(Boolean);
        } else {
            pool = all;
        }

        if (this._query) {
            pool = pool.filter(c => {
                const name = (this._data.customNames?.[c.id] || c.name || '').toLowerCase();
                const grp = (c.group || '').toLowerCase();
                return name.includes(this._query) || grp.includes(this._query);
            });
        }

        if (pool.length === 0) {
            const msg = all.length === 0
                ? 'Nenhuma lista .m3u / .m3u8 carregada.\nUse "Subir .m3u" ou "URL" acima para começar.'
                : 'Nenhum canal encontrado nesta aba.';
            this._listBox.add_child(new St.Label({
                style_class: 'sd-iptv-empty',
                text: msg,
                x_align: Clutter.ActorAlign.CENTER,
            }));
            this._footerLbl.text = `${totalCount} canais no total · ${srcCount} listas`;
            return;
        }

        const shown = pool.slice(0, 60);
        for (const ch of shown) {
            const row = new St.BoxLayout({style_class: 'sd-iptv-row', x_expand: true});

            const playBtn = new St.Button({
                style_class: 'sd-iptv-ch-btn',
                x_expand: true,
                reactive: true,
                can_focus: true,
            });
            const inner = new St.BoxLayout({style_class: 'sd-iptv-ch-inner', x_expand: true});

            const logoPath = this._resolveLogoFile(ch);
            const icon = logoPath
                ? new St.Icon({gicon: new Gio.FileIcon({file: Gio.File.new_for_path(logoPath)}), icon_size: 22, style_class: 'sd-iptv-row-logo'})
                : new St.Icon({icon_name: 'tv-symbolic', icon_size: 18, style_class: 'sd-iptv-row-logo'});
            inner.add_child(icon);

            const textCol = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const dispName = this._data.customNames?.[ch.id] || ch.name || 'Canal';
            textCol.add_child(new St.Label({style_class: 'sd-iptv-ch-name', text: dispName}));
            textCol.add_child(new St.Label({style_class: 'sd-iptv-ch-group', text: ch.group || 'Geral'}));
            inner.add_child(textCol);

            playBtn.set_child(inner);
            playBtn.connect('clicked', () => {
                this.menu.close();
                const args = ['--play', ch.id];
                if (this._data.pipMode)
                    args.push('--pip');
                this._spawnPlayer(args);
            });

            const isFav = favSet.has(ch.id);
            const favBtn = new St.Button({
                style_class: isFav ? 'sd-iptv-fav-btn active' : 'sd-iptv-fav-btn',
                reactive: true,
                can_focus: true,
            });
            favBtn.set_child(new St.Icon({
                icon_name: isFav ? 'starred-symbolic' : 'non-starred-symbolic',
                icon_size: 14,
            }));
            favBtn.connect('clicked', () => {
                const favs = [...(this._data.favorites || [])];
                const idx = favs.indexOf(ch.id);
                if (idx >= 0) favs.splice(idx, 1);
                else favs.push(ch.id);
                this._saveDataPatch({favorites: favs});
                this._rebuildChannelRows();
            });

            row.add_child(playBtn);
            row.add_child(favBtn);
            this._listBox.add_child(row);
        }

        const displayTotal = (this._tab === 'all' && !this._query) ? totalCount : pool.length;
        this._footerLbl.text = displayTotal > shown.length
            ? `Mostrando ${shown.length} de ${displayTotal} canais (use Logos / Player para buscar todos)`
            : `${pool.length} canais · ${srcCount} listas`;
    }

    destroy() {
        this._destroyed = true;
        if (this._loadCanc) {
            try { this._loadCanc.cancel(); } catch (_e) {}
            this._loadCanc = null;
        }
        for (const id of this._timers) {
            try { GLib.source_remove(id); } catch (_e) {}
        }
        this._timers.clear();
        this._reloadId = 0;
        if (this._monitor) {
            try { this._monitor.cancel(); } catch (_e) {}
            this._monitor = null;
        }
        if (this._winCreatedId) {
            try { global.display.disconnect(this._winCreatedId); } catch (_e) {}
            this._winCreatedId = 0;
        }
        for (const win of [...this._pendingWins.keys()])
            this._untrackPendingWin(win);
        this._detachPlayerWindow();
        super.destroy();
    }
});
