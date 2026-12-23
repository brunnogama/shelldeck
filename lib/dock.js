// Dock nativa do ShellDeck (gnome-blur):
// Apps fixados + abertos, Stacks (Downloads), Drop Zone do Celular (Taildrop) ao lado
// esquerdo da Lixeira Inteligente, menu de contexto e Intellihide suave.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {attachFileDrag} from './fileDrag.js';

const PARTIAL_DL = /\.(part|crdownload|download|opdownload|aria2)$/i;
const BOTTOM_MARGIN = 10;

function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0)
        return '';
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024)
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function readDragPaths() {
    return new Promise(resolve => {
        try {
            const sel = global.display.get_selection();
            const stream = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, 'text/uri-list', 65536, stream, null, (_s, res) => {
                try {
                    sel.transfer_finish(res);
                    stream.close(null);
                    const bytes = stream.steal_as_bytes();
                    const text = new TextDecoder().decode(bytes.get_data());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#'))
                        .map(u => {
                            try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                        })
                        .filter(Boolean);
                    resolve(paths);
                } catch (_e) {
                    resolve([]);
                }
            });
        } catch (_e) {
            resolve([]);
        }
    });
}

function runCmdAsync(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve(out ?? '');
                    else
                        reject(new Error((err || out || 'erro').trim()));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

export class ShellDeckDock {
    constructor(settings, onOpenPhone = null, onSendPhoneFiles = null) {
        this._settings = settings;
        this._onOpenPhone = onOpenPhone;
        this._onSendPhoneFiles = onSendPhoneFiles;
        this._destroyed = false;
        this._hidden = false;
        this._hoverDock = false;
        this._popover = null;
        this._tooltip = null;
        this._dropHint = null;
        this._dropAura = null;
        this._dropAuraId = 0;
        this._dlPartials = new Set();
        this._dlKnown = new Set();
        this._dlHasFiles = false;
        this._dlAnimPhase = 0;
        this._dlAnimId = 0;
        this._dlPollId = 0;
        this._dlScanId = 0;
        this._dlMon = null;
        this._trashCount = 0;
        this._rebuildId = 0;
        this._hideCheckId = 0;
        this._edgeDwellId = 0;
        this._barrier = null;
        this._pressure = null;
        this._dnd = null;
        this._dndActive = false;
        this._dndFiles = null;
        this._dndFetching = false;
        this._dndPendingTarget = null;
        this._dragHover = null;
    }

    _hideNativeDash() {
        const dash = Main.overview.dash;
        if (!dash)
            return;
        this._nativeDash = dash;
        const suppress = () => {
            if (this._destroyed)
                return;
            dash.opacity = 0;
            dash.set_height(0);
            if (dash.visible)
                dash.hide();
        };
        suppress();
        dash.connectObject('notify::visible', suppress, this);
        Main.overview.connectObject('showing', suppress, this);
    }

    _restoreNativeDash() {
        if (!this._nativeDash)
            return;
        try { this._nativeDash.disconnectObject(this); } catch (_e) {}
        this._nativeDash.set_height(-1);
        this._nativeDash.opacity = 255;
        this._nativeDash.show();
        this._nativeDash = null;
    }

    _destroyBarrier() {
        if (this._barrier && this._pressure) {
            try { this._pressure.removeBarrier(this._barrier); } catch (_e) {}
        }
        if (this._barrier) {
            try { this._barrier.disconnectObject(this); } catch (_e) {}
            try { this._barrier.destroy(); } catch (_e) {}
            this._barrier = null;
        }
        if (this._pressure) {
            try { this._pressure.disconnectObject(this); } catch (_e) {}
            try { this._pressure.destroy(); } catch (_e) {}
            this._pressure = null;
        }
    }

    _iconSize() {
        return Math.max(32, Math.min(64, this._settings.get_int('dock-icon-size') || 48));
    }

    _updateBarrier(x1, x2, y) {
        this._destroyBarrier();
        const threshold = this._settings.get_int('dock-barrier-threshold');
        if (threshold <= 0 || x2 - x1 < 40)
            return;
        try {
            // Barreira magnética suave APENAS na largura da dock:
            // segura levemente o ponteiro para revelar a dock; empurrando um pouco mais,
            // libera para passar ao monitor de baixo. Fora da dock o mouse passa livre!
            this._pressure = new Layout.PressureBarrier(
                threshold, 500, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1: Math.round(x1),
                y1: Math.round(y),
                x2: Math.round(x2),
                y2: Math.round(y),
                directions: Meta.BarrierDirection.NEGATIVE_Y,
            });
            this._barrier.connectObject('hit', () => {
                if (this._destroyed)
                    return;
                this._setHidden(false);
                this._scheduleHideCheck(1500);
            }, this);
            this._pressure.connectObject('trigger', () => {
                // usuário empurrou com intenção para o monitor de baixo: esconde a dock
                this._hoverDock = false;
                this._scheduleHideCheck(120);
            }, this);
            this._pressure.addBarrier(this._barrier);
        } catch (e) {
            console.error(`[meny] dock barrier: ${e.message}`);
            this._destroyBarrier();
        }
    }

    enable() {
        this._appSys = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._favs = AppFavorites.getAppFavorites();

        // Oculta a dock padrão do GNOME (inclusive no Overview e Visão de Apps)
        this._hideNativeDash();

        // Container da dock flutuante (em layoutManager.addChrome com trackFullscreen: false
        // para que o arquivo arrastado no Wayland passe SEMPRE por cima da dock!)
        this._box = new St.BoxLayout({
            style_class: 'sd-dock',
            reactive: true,
        });
        Main.layoutManager.addChrome(this._box, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        // Desfoque real arredondado (binding unidirecional em visible/translation-y)
        this._blur = new RoundedBlur(this._box, 22);
        this._box.bind_property('visible', this._blur._root, 'visible', 0);
        this._box.bind_property('translation-y', this._blur._root, 'translation-y', 0);
        this._box.connectObject('notify::allocation', () => this._syncPosition(), this);

        // Faixa fina (3px) APENAS na largura da dock para revelar quando não há barreira ativa
        this._edge = new St.Widget({
            reactive: true,
            opacity: 0,
        });
        this._edge.connect('enter-event', () => {
            this._hoverDock = true;
            this._setHidden(false);
            return Clutter.EVENT_PROPAGATE;
        });
        Main.uiGroup.add_child(this._edge);

        this._box.connect('enter-event', () => {
            this._hoverDock = true;
            this._setHidden(false);
            return Clutter.EVENT_PROPAGATE;
        });
        this._box.connect('leave-event', () => {
            this._hoverDock = false;
            this._hideTooltip();
            this._scheduleHideCheck(350);
            return Clutter.EVENT_PROPAGATE;
        });

        // Sub-containers: [Apps Grid] [Apps] | [Downloads Stack] [Celular Drop] [Lixeira]
        this._appsBox = new St.BoxLayout({style_class: 'sd-dock-group'});
        this._appletsBox = new St.BoxLayout({style_class: 'sd-dock-group'});
        this._sep = new St.Widget({style_class: 'sd-dock-sep', y_align: Clutter.ActorAlign.CENTER});

        this._appsGridBtn = this._makeDockBtn('view-app-grid-symbolic', 'Aplicativos', () => {
            this._closePopover();
            Main.overview.showApps();
        }, null, this._iconSize());

        this._box.add_child(this._appsGridBtn);
        this._box.add_child(this._appsBox);
        this._box.add_child(this._sep);
        this._box.add_child(this._appletsBox);

        this._buildDockApplets();
        this._syncDockItemsVisibility();
        this._setupDownloadsMonitor();
        this._setupTrashMonitor();
        this._setupDnd();
        this._rebuildApps();

        // Sinais de aplicativos, favoritos e janelas
        this._appSys.connectObject('app-state-changed', () => this._scheduleRebuild(), this);
        this._favs.connectObject('changed', () => this._scheduleRebuild(), this);
        this._tracker.connectObject('notify::focus-app', () => this._scheduleRebuild(), this);
        global.display.connectObject(
            'notify::focus-window', () => this._scheduleHideCheck(120),
            'restacked', () => this._scheduleHideCheck(120),
            'in-fullscreen-changed', () => this._scheduleHideCheck(60),
            this);
        global.workspace_manager.connectObject('active-workspace-changed', () => {
            this._scheduleRebuild();
            this._scheduleHideCheck(120);
        }, this);
        Main.layoutManager.connectObject('monitors-changed', () => this._layout(), this);
        Main.overview.connectObject(
            'showing', () => { this._closePopover(); this._setHidden(false); },
            'hidden', () => this._scheduleHideCheck(200),
            this);
        this._settings.connectObject(
            'changed::dock-intellihide', () => this._scheduleHideCheck(50),
            'changed::dock-barrier-threshold', () => {
                if (this._dockRect) {
                    const mon = Main.layoutManager.primaryMonitor;
                    if (mon)
                        this._updateBarrier(this._dockRect.x, this._dockRect.x + this._dockRect.w, mon.y + mon.height);
                }
            },
            'changed::dock-icon-size', () => {
                this._applySizes();
                this._scheduleRebuild();
            },
            'changed::dock-show-apps', () => this._syncDockItemsVisibility(),
            'changed::dock-show-downloads', () => this._syncDockItemsVisibility(),
            'changed::dock-show-phone', () => this._syncDockItemsVisibility(),
            'changed::dock-show-trash', () => this._syncDockItemsVisibility(),
            this);

        // Fecha popover ao clicar fora ou apertar Esc
        global.stage.connectObject('captured-event', (_s, event) => {
            if (!this._popover)
                return Clutter.EVENT_PROPAGATE;
            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._closePopover();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [ex, ey] = event.get_coords();
                const [px, py] = this._popover.get_transformed_position();
                const [pw, ph] = this._popover.get_transformed_size();
                if (ex < px || ex > px + pw || ey < py || ey > py + ph)
                    this._closePopover();
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);

        this._layout();
        this._scheduleHideCheck(400);
    }

    _applySizes() {
        const sz = this._iconSize();
        const sys = Math.round(sz * 0.68);
        if (this._downloadsBtn) {
            this._dlWrap?.set_size(sz, sz);
            this._dlRing?.set_size(sz, sz);
            if (this._dlIcon) this._dlIcon.icon_size = sys;
        }
        if (this._phoneBtn) {
            this._phoneBtn._dockWrap?.set_size(sz, sz);
            if (this._phoneBtn._dockIcon) this._phoneBtn._dockIcon.icon_size = sys;
        }
        if (this._appsGridBtn) {
            this._appsGridBtn._dockWrap?.set_size(sz, sz);
            if (this._appsGridBtn._dockIcon) this._appsGridBtn._dockIcon.icon_size = sz;
        }
        if (this._trashBtn) {
            this._trashWrap?.set_size(sz, sz);
            if (this._trashIcon) this._trashIcon.icon_size = sys;
        }
    }

    _syncDockItemsVisibility() {
        const showApps = this._settings.get_boolean('dock-show-apps');
        const showDl = this._settings.get_boolean('dock-show-downloads') && this._dlHasFiles;
        const showPh = this._settings.get_boolean('dock-show-phone');
        const showTr = this._settings.get_boolean('dock-show-trash');
        if (this._appsGridBtn) this._appsGridBtn.visible = showApps;
        if (this._downloadsBtn) this._downloadsBtn.visible = showDl;
        if (this._phoneBtn) this._phoneBtn.visible = showPh;
        if (this._trashBtn) this._trashBtn.visible = showTr;
        const anyApplet = showDl || showPh || showTr;
        if (this._sep) this._sep.visible = anyApplet;
        if (this._appletsBox) this._appletsBox.visible = anyApplet;
    }

    _makeDockBtn(iconName, tipText, onClick, onRightClick = null, iconSize = null) {
        const sz = this._iconSize();
        const isz = iconSize ?? Math.round(sz * 0.68);
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: isz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const wrap = new St.Bin({
            style_class: 'sd-dock-sys-wrap',
            width: sz,
            height: sz,
            child: icon,
        });
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        col.add_child(wrap);
        const dots = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-dots',
        });
        dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        col.add_child(dots);
        const btn = new St.Button({
            style_class: 'button sd-dock-item',
            can_focus: true,
            child: col,
        });
        btn._dockWrap = wrap;
        btn._dockIcon = icon;
        btn._tipText = tipText;
        btn.connect('enter-event', () => {
            this._showTooltip(btn, btn._tipText);
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            if (b === 3 && onRightClick) {
                this._hideTooltip();
                onRightClick(btn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('clicked', () => {
            this._hideTooltip();
            onClick(btn);
        });
        return btn;
    }

    _buildDockApplets() {
        // 1) Stacks — Pasta Downloads (com anel animado + contagem central + animação de pouso ao concluir)
        const sz = this._iconSize();
        const dlStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: sz,
            height: sz,
        });
        this._dlWrap = dlStack;
        this._dlRing = new St.DrawingArea({
            width: sz,
            height: sz,
            reactive: false,
            visible: false,
        });
        this._dlRing.connect('repaint', a => this._drawDlRing(a));
        this._dlIcon = new St.Icon({
            icon_name: 'folder-download-symbolic',
            icon_size: Math.round(sz * 0.68),
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dlCountLbl = new St.Label({
            text: '',
            style_class: 'sd-dock-dl-count',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        dlStack.add_child(this._dlRing);
        dlStack.add_child(this._dlIcon);
        dlStack.add_child(this._dlCountLbl);

        const dlCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        dlCol.add_child(dlStack);
        const dlDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        dlDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        dlCol.add_child(dlDots);

        this._downloadsBtn = new St.Button({
            style_class: 'button sd-dock-item',
            can_focus: true,
            child: dlCol,
        });
        this._downloadsBtn._tipText = 'Downloads (Stacks)';
        this._downloadsBtn.connect('enter-event', () => {
            this._showTooltip(this._downloadsBtn, this._downloadsBtn._tipText);
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 3) {
                this._hideTooltip();
                this._openUri(Gio.File.new_for_path(
                    GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.get_home_dir()
                ).get_uri());
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('clicked', () => {
            this._hideTooltip();
            this._openDownloadsStack(this._downloadsBtn);
        });
        this._appletsBox.add_child(this._downloadsBtn);

        // 2) Drop Zone do Celular (ao lado esquerdo da Lixeira!)
        this._phoneBtn = this._makeDockBtn(
            'phone-symbolic',
            'Celular · Clique para abrir · Arraste arquivos para enviar',
            btn => this._openPhonePopover(btn)
        );
        this._appletsBox.add_child(this._phoneBtn);

        // 3) Lixeira Inteligente
        const trashStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: sz,
            height: sz,
        });
        this._trashWrap = trashStack;
        this._trashIcon = new St.Icon({
            icon_name: 'user-trash-symbolic',
            icon_size: Math.round(sz * 0.68),
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._trashBadge = new St.Label({
            text: '',
            style_class: 'sd-dock-badge',
            visible: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
        });
        trashStack.add_child(this._trashIcon);
        trashStack.add_child(this._trashBadge);

        const trashCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        trashCol.add_child(trashStack);
        const trashDots = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-dots',
        });
        trashDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        trashCol.add_child(trashDots);

        this._trashBtn = new St.Button({
            style_class: 'button sd-dock-item',
            can_focus: true,
            child: trashCol,
        });
        this._trashBtn._tipText = 'Lixeira (vazia)';
        this._trashBtn.connect('enter-event', () => {
            this._showTooltip(this._trashBtn, this._trashBtn._tipText);
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 3) {
                this._hideTooltip();
                this._openTrashMenu(this._trashBtn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('clicked', () => {
            this._hideTooltip();
            this._closePopover();
            this._openUri('trash:///');
        });
        this._appletsBox.add_child(this._trashBtn);
    }

    _scheduleRebuild() {
        if (this._rebuildId || this._destroyed)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            if (!this._destroyed)
                this._rebuildApps();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuildApps() {
        if (this._destroyed || !this._appsBox?.get_stage())
            return;
        this._appsBox.destroy_all_children();
        const favs = this._favs.getFavorites();
        const running = this._appSys.get_running().filter(a => !favs.includes(a));
        const all = [...favs, ...running];
        const focusedApp = this._tracker.focus_app;

        for (const app of all) {
            const wins = app.get_windows().filter(w => !w.is_skip_taskbar());
            const isRunning = wins.length > 0;
            const isFocused = app === focusedApp;

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-app-col',
            });
            const icon = app.create_icon_texture(this._iconSize());
            col.add_child(icon);

            // Pontos indicadores de janela aberta
            const dots = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-dots',
            });
            const count = Math.min(wins.length, 3);
            for (let i = 0; i < count; i++) {
                dots.add_child(new St.Widget({
                    style_class: `sd-dock-dot${isFocused ? ' sd-dock-dot-active' : ''}`,
                }));
            }
            if (!isRunning)
                dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
            col.add_child(dots);

            const btn = new St.Button({
                style_class: `button sd-dock-item${isFocused ? ' sd-dock-item-focused' : ''}`,
                can_focus: true,
                child: col,
            });
            btn.connect('enter-event', () => {
                this._showTooltip(btn, app.get_name());
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('leave-event', () => {
                this._hideTooltip();
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('button-press-event', (_a, ev) => {
                const b = ev.get_button();
                if (b === 2) {
                    this._hideTooltip();
                    app.open_new_window(-1);
                    return Clutter.EVENT_STOP;
                }
                if (b === 3) {
                    this._hideTooltip();
                    this._openAppMenu(btn, app, wins);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('clicked', () => {
                this._hideTooltip();
                this._closePopover();
                if (!wins.length) {
                    app.activate();
                } else if (wins.length === 1) {
                    const w = wins[0];
                    if (w.has_focus() && !w.minimized)
                        w.minimize();
                    else
                        Main.activateWindow(w);
                } else {
                    // Alterna entre as janelas abertas do app
                    const idx = wins.findIndex(w => w.has_focus());
                    const next = wins[(idx + 1) % wins.length];
                    Main.activateWindow(next);
                }
            });
            this._appsBox.add_child(btn);
        }

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed)
                this._layout();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Popovers da Dock (Apps, Downloads Stack, Lixeira) ────────────────
    _positionPopover(anchor) {
        if (!this._popover || this._destroyed || !this._popover.get_stage())
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        const [, pw] = this._popover.get_preferred_width(-1);
        const [, ph] = this._popover.get_preferred_height(-1);
        const w = Math.round(this._popover.width || pw);
        const h = Math.round(this._popover.height || ph);
        let px = Math.round(ax + aw / 2 - w / 2);
        let py = Math.round(dy - h - 10);
        if (mon) {
            px = Math.max(mon.x + 12, Math.min(px, mon.x + mon.width - w - 12));
            py = Math.max(mon.y + Main.panel.height + 8, Math.min(py, mon.y + mon.height - h - 12));
        }
        this._popover.set_position(px, py);
    }

    _openPopover(anchor, content) {
        this._closePopover();
        this._popover = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dock-popover',
            reactive: true,
        });
        this._popover.add_child(content);
        this._popover.connectObject('notify::allocation', () => this._positionPopover(anchor), this._popover);
        Main.layoutManager.addChrome(this._popover, {affectsStruts: false, trackFullscreen: false});

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._positionPopover(anchor);
            return GLib.SOURCE_REMOVE;
        });
    }

    _closePopover() {
        if (this._dlPopPollId) {
            GLib.source_remove(this._dlPopPollId);
            this._dlPopPollId = 0;
        }
        if (this._dlPopAnimId) {
            GLib.source_remove(this._dlPopAnimId);
            this._dlPopAnimId = 0;
        }
        this._dlPopBars = [];
        if (!this._popover)
            return;
        Main.layoutManager.removeChrome(this._popover);
        this._popover.destroy();
        this._popover = null;
    }

    _openAppMenu(anchor, app, wins) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: app.get_name(), style_class: 'sd-dock-pop-title'}));

        const addItem = (label, iconName, cb) => {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 15}));
            row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'button agenda-row', can_focus: true, x_expand: true, child: row});
            b.connect('clicked', () => {
                this._closePopover();
                cb();
            });
            box.add_child(b);
        };

        for (const w of wins.slice(0, 5)) {
            const title = (w.get_title() || app.get_name()).slice(0, 34);
            addItem(title, 'focus-windows-symbolic', () => Main.activateWindow(w));
        }
        addItem('Nova janela', 'window-new-symbolic', () => app.open_new_window(-1));

        const id = app.get_id();
        const isFav = this._favs.isFavorite(id);
        addItem(isFav ? 'Desafixar da dock' : 'Fixar na dock', 'view-pin-symbolic', () => {
            if (isFav)
                this._favs.removeFavorite(id);
            else
                this._favs.addFavorite(id);
        });

        if (wins.length) {
            addItem(wins.length > 1 ? `Fechar todas (${wins.length})` : 'Fechar', 'window-close-symbolic', () => {
                for (const w of wins)
                    w.delete(global.get_current_time());
            });
        }

        this._openPopover(anchor, box);
    }

    _drawDlProgressBlock(area, dlState) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = Math.min(12, h / 2);
        const clipRound = () => {
            cr.newSubPath();
            cr.arc(w - r, r, r, -Math.PI / 2, 0);
            cr.arc(w - r, h - r, r, 0, Math.PI / 2);
            cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
            cr.arc(r, r, r, Math.PI, (3 * Math.PI) / 2);
            cr.closePath();
        };

        cr.save();
        clipRound();
        cr.clip();

        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        const prog = Math.max(0.08, Math.min(1, dlState?.prog ?? 0.25));
        const fillW = w * prog;
        const grad = new Cairo.LinearGradient(0, 0, Math.max(1, fillW), 0);
        grad.addColorStopRGBA(0, 0.10, 0.25, 0.74, 0.78);
        grad.addColorStopRGBA(0.62, 0.18, 0.39, 0.94, 0.88);
        grad.addColorStopRGBA(1, 0.30, 0.54, 1.0, 0.95);
        cr.setSource(grad);
        cr.rectangle(0, 0, fillW, h);
        cr.fill();

        const waveW = Math.max(56, w * 0.40);
        const waveX = (this._dlAnimPhase * (fillW + waveW * 2)) - waveW;
        const shimmer = new Cairo.LinearGradient(waveX, 0, waveX + waveW, h * 0.45);
        shimmer.addColorStopRGBA(0, 0.65, 0.82, 1.0, 0);
        shimmer.addColorStopRGBA(0.5, 0.72, 0.88, 1.0, 0.26);
        shimmer.addColorStopRGBA(1, 0.65, 0.82, 1.0, 0);
        cr.save();
        cr.rectangle(0, 0, fillW, h);
        cr.clip();
        cr.setSource(shimmer);
        cr.rectangle(0, 0, fillW, h);
        cr.fill();
        cr.restore();

        if (fillW > 4 && fillW < w - 2) {
            const edge = new Cairo.LinearGradient(fillW - 10, 0, fillW + 2, 0);
            edge.addColorStopRGBA(0, 0.55, 0.78, 1.0, 0);
            edge.addColorStopRGBA(1, 0.75, 0.90, 1.0, 0.72);
            cr.setSource(edge);
            cr.rectangle(fillW - 10, 0, 12, h);
            cr.fill();
        }
        cr.restore();

        clipRound();
        cr.setSourceRGBA(0.32, 0.56, 1.0, 0.48);
        cr.setLineWidth(1.2);
        cr.stroke();
        cr.$dispose();
    }

    _openDownloadsStack(anchor) {
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        const dir = Gio.File.new_for_path(dlPath);
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list sd-dock-stack'});

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-dock-stack-hdr'});
        hdr.add_child(new St.Label({text: 'Downloads', style_class: 'sd-dock-pop-title', x_expand: true}));
        box.add_child(hdr);

        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        list.add_child(new St.Label({text: 'Carregando...', style_class: 'casa-state'}));
        box.add_child(list);

        this._openPopover(anchor, box);

        let showMore = false;
        const popState = new Map(); // rawName -> {t0, prog, target, prevSize, prevT, speed}
        this._dlPopBars = [];

        const refreshStack = () => {
            if (this._destroyed || !this._popover || !list.get_stage())
                return;
            dir.enumerate_children_async(
                'standard::name,standard::size,standard::icon,time::modified,standard::is-hidden',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                    try {
                        const en = d.enumerate_children_finish(res);
                        en.next_files_async(60, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                            try {
                                const infos = e.next_files_finish(r2) ?? [];
                                e.close(null);
                                if (this._destroyed || !this._popover || !list.get_stage())
                                    return;
                                const now = Date.now();
                                const all = infos
                                    .filter(i => !i.get_is_hidden() || PARTIAL_DL.test(i.get_name()))
                                    .sort((a, b) => (b.get_modification_date_time()?.to_unix() ?? 0) -
                                        (a.get_modification_date_time()?.to_unix() ?? 0));
                                const actives = all.filter(i => PARTIAL_DL.test(i.get_name()));
                                const activeClean = new Set(actives.map(i =>
                                    i.get_name().replace(PARTIAL_DL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')));
                                const done = all.filter(i => !PARTIAL_DL.test(i.get_name()) &&
                                    !(i.get_size() === 0 && activeClean.has(i.get_name())));

                                for (const a of actives) {
                                    const raw = a.get_name();
                                    const bytes = a.get_size();
                                    let st = popState.get(raw);
                                    if (!st) {
                                        st = {t0: now, prog: 0.14, target: 0.16, prevSize: bytes, prevT: now, speed: 0};
                                        popState.set(raw, st);
                                    } else {
                                        const dt = (now - st.prevT) / 1000;
                                        if (dt > 0.2) {
                                            st.speed = Math.max(0, (bytes - st.prevSize) / dt);
                                            st.prevSize = bytes;
                                            st.prevT = now;
                                        }
                                    }
                                    const elapsedSec = (now - st.t0) / 1000;
                                    const tgt = Math.min(0.94, 0.14 + 0.72 * (1 - Math.exp(-bytes / 12_000_000)) + Math.min(0.16, elapsedSec * 0.008));
                                    st.target = Math.max(st.target, tgt);
                                }

                                const addFileRow = (info, isActive = false) => {
                                    const rawName = info.get_name();
                                    const shown = isActive
                                        ? rawName.replace(PARTIAL_DL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')
                                        : rawName;
                                    const size = formatBytes(info.get_size());
                                    const child = dir.get_child(rawName);

                                    const revealInFolder = uri => {
                                        this._closePopover();
                                        try {
                                            Gio.DBus.session.call(
                                                'org.freedesktop.FileManager1',
                                                '/org/freedesktop/FileManager1',
                                                'org.freedesktop.FileManager1',
                                                'ShowItems',
                                                new GLib.Variant('(ass)', [[uri], '']),
                                                null, Gio.DBusCallFlags.NONE, 3000, null,
                                                (conn, r) => {
                                                    try { conn.call_finish(r); }
                                                    catch (_e) { this._openUri(dir.get_uri()); }
                                                }
                                            );
                                        } catch (_e) {
                                            this._openUri(dir.get_uri());
                                        }
                                    };

                                    const makeFolderBtn = uri => {
                                        const fb = new St.Button({
                                            style_class: 'button sd-dl-act',
                                            can_focus: true,
                                            y_align: Clutter.ActorAlign.CENTER,
                                            child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 14}),
                                        });
                                        fb.connect('clicked', () => revealInFolder(uri));
                                        return fb;
                                    };

                                    if (isActive) {
                                        const st = popState.get(rawName);
                                        const card = new St.Widget({
                                            layout_manager: new Clutter.BinLayout(),
                                            style_class: 'sd-dl-block-wrap',
                                            x_expand: true,
                                        });
                                        const bg = new St.DrawingArea({x_expand: true, y_expand: true});
                                        bg.connect('repaint', a => this._drawDlProgressBlock(a, st));
                                        card.add_child(bg);

                                        const fg = new St.BoxLayout({style_class: 'sd-dl-block-fg', x_expand: true});
                                        fg.add_child(new St.Icon({gicon: info.get_icon(), icon_size: 20, y_align: Clutter.ActorAlign.CENTER}));
                                        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                                        col.add_child(new St.Label({
                                            text: shown.length > 26 ? `${shown.slice(0, 25)}…` : shown,
                                            style_class: 'agenda-title',
                                        }));
                                        const spd = st?.speed >= 1024 ? ` · ${formatBytes(Math.round(st.speed))}/s` : '';
                                        col.add_child(new St.Label({
                                            text: `Baixando · ${size}${spd}`,
                                            style_class: 'sd-dl-block-meta',
                                        }));
                                        fg.add_child(col);
                                        fg.add_child(makeFolderBtn(child.get_uri()));
                                        card.add_child(fg);
                                        this._dlPopBars.push({area: bg, state: st});
                                        list.add_child(card);
                                        return;
                                    }

                                    const wrap = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
                                    const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                                    row.add_child(new St.Icon({gicon: info.get_icon(), icon_size: 20, y_align: Clutter.ActorAlign.CENTER}));
                                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                                    col.add_child(new St.Label({
                                        text: shown.length > 26 ? `${shown.slice(0, 25)}…` : shown,
                                        style_class: 'agenda-title',
                                    }));
                                    col.add_child(new St.Label({text: size, style_class: 'agenda-when'}));
                                    row.add_child(col);
                                    const mainBtn = new St.Button({
                                        style_class: 'sd-dl-main',
                                        can_focus: true,
                                        x_expand: true,
                                        x_align: Clutter.ActorAlign.FILL,
                                        child: row,
                                    });
                                    mainBtn.connect('clicked', () => {
                                        this._closePopover();
                                        this._openUri(child.get_uri());
                                    });
                                    attachFileDrag(mainBtn, {
                                        path: child.get_path(),
                                        name: shown,
                                        gicon: info.get_icon(),
                                        onDragStart: () => this._closePopover(),
                                    });
                                    wrap.add_child(mainBtn);
                                    wrap.add_child(makeFolderBtn(child.get_uri()));
                                    list.add_child(wrap);
                                };

                                const renderList = () => {
                                    list.destroy_all_children();
                                    this._dlPopBars = [];
                                    if (!actives.length && !done.length) {
                                        list.add_child(new St.Label({text: 'Pasta Downloads vazia', style_class: 'casa-state'}));
                                        return;
                                    }
                                    if (actives.length) {
                                        for (const a of actives)
                                            addFileRow(a, true);
                                        if (done.length) {
                                            if (!showMore) {
                                                const moreBtn = new St.Button({
                                                    label: `+ Ver baixados (${done.length})`,
                                                    style_class: 'button casa-pill',
                                                    can_focus: true,
                                                    x_expand: true,
                                                });
                                                moreBtn.connect('clicked', () => { showMore = true; renderList(); });
                                                list.add_child(moreBtn);
                                            } else {
                                                for (const f of done.slice(0, 8))
                                                    addFileRow(f, false);
                                            }
                                        }
                                    } else {
                                        const limit = showMore ? 12 : 5;
                                        for (const f of done.slice(0, limit))
                                            addFileRow(f, false);
                                        if (!showMore && done.length > 5) {
                                            const moreBtn = new St.Button({
                                                label: `+ Ver mais (${done.length - 5})`,
                                                style_class: 'button casa-pill',
                                                can_focus: true,
                                                x_expand: true,
                                            });
                                            moreBtn.connect('clicked', () => { showMore = true; renderList(); });
                                            list.add_child(moreBtn);
                                        }
                                    }
                                };
                                renderList();

                                // Anima os blocos azul royal em 30 FPS e atualiza tamanhos a cada 1s enquanto houver download ativo
                                if (actives.length && !this._dlPopAnimId) {
                                    this._dlPopAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                                        if (this._destroyed || !this._popover || !this._dlPopBars?.length) {
                                            this._dlPopAnimId = 0;
                                            return GLib.SOURCE_REMOVE;
                                        }
                                        for (const b of this._dlPopBars) {
                                            if (b.state)
                                                b.state.prog += (b.state.target - b.state.prog) * 0.12;
                                            if (b.area.get_stage())
                                                b.area.queue_repaint();
                                        }
                                        return GLib.SOURCE_CONTINUE;
                                    });
                                }
                                if (actives.length && !this._dlPopPollId) {
                                    this._dlPopPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                                        if (this._destroyed || !this._popover) {
                                            this._dlPopPollId = 0;
                                            return GLib.SOURCE_REMOVE;
                                        }
                                        refreshStack();
                                        return GLib.SOURCE_CONTINUE;
                                    });
                                } else if (!actives.length && this._dlPopPollId) {
                                    GLib.source_remove(this._dlPopPollId);
                                    this._dlPopPollId = 0;
                                }
                            } catch (_err) { /* ok */ }
                        });
                    } catch (_err) { /* ok */ }
                });
        };

        refreshStack();
    }

    _openPhonePopover(anchor) {
        this._closePopover();
        const cel = this._onOpenPhone?.() ?? null;
        if (cel?.toggleAt) {
            cel.toggleAt(anchor, St.Side.BOTTOM);
            return;
        }
        this._openPhoneFallback();
    }

    _openTrashMenu(anchor) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({
            text: this._trashCount ? `Lixeira (${this._trashCount})` : 'Lixeira vazia',
            style_class: 'sd-dock-pop-title',
        }));

        const openBtn = new St.Button({
            label: 'Abrir Lixeira',
            style_class: 'button agenda-row',
            can_focus: true,
            x_expand: true,
        });
        openBtn.connect('clicked', () => {
            this._closePopover();
            this._openUri('trash:///');
        });
        box.add_child(openBtn);

        if (this._trashCount > 0) {
            const emptyBtn = new St.Button({
                label: `Esvaziar Lixeira (${this._trashCount})`,
                style_class: 'button agenda-row sd-dock-danger',
                can_focus: true,
                x_expand: true,
            });
            emptyBtn.connect('clicked', () => {
                this._closePopover();
                this._emptyTrash();
            });
            box.add_child(emptyBtn);
        }
        this._openPopover(anchor, box);
    }

    // ── Monitoramento animado de Downloads na Dock (Firefox/Chrome/Edge) ──
    _setupDownloadsMonitor() {
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        this._dlDir = Gio.File.new_for_path(dlPath);
        try {
            this._dlMon = this._dlDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._dlMon.connect('changed', () => this._scheduleDlScan());
        } catch (_e) {}
        this._scanDownloads(true);
    }

    _scheduleDlScan() {
        if (this._dlScanId || this._dlPollId || this._destroyed)
            return;
        this._dlScanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._dlScanId = 0;
            this._scanDownloads(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scanDownloads(first = false) {
        if (this._destroyed || !this._dlDir)
            return;
        this._dlDir.enumerate_children_async('standard::name,standard::icon,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(120, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close(null);
                            if (this._destroyed) return;
                            const now = Date.now();
                            const partials = new Set();
                            const curFiles = new Set();
                            let visibleCount = 0;
                            let newlyCompleted = null;
                            for (const info of infos) {
                                const name = info.get_name();
                                if (!name.startsWith('.') || PARTIAL_DL.test(name))
                                    visibleCount++;
                                if (PARTIAL_DL.test(name)) {
                                    const mtime = (info.get_modification_date_time()?.to_unix() ?? 0) * 1000;
                                    if (now - mtime < 60_000 || this._dlPartials.has(name))
                                        partials.add(name);
                                } else if (!name.startsWith('.')) {
                                    curFiles.add(name);
                                    const mtime = (info.get_modification_date_time()?.to_unix() ?? 0) * 1000;
                                    // Qualquer arquivo novo concluído (inclusive Firefox com token aleatório no .part!)
                                    if (!first && !this._dlKnown.has(name) && now - mtime < 15_000) {
                                        if (!newlyCompleted || mtime > newlyCompleted.mtime)
                                            newlyCompleted = {name, icon: info.get_icon(), mtime};
                                    }
                                }
                            }
                            this._dlKnown = curFiles;
                            this._dlHasFiles = visibleCount > 0 || partials.size > 0;
                            this._syncDockItemsVisibility();

                            this._dlPartials = partials;
                            this._syncDockDlState();
                        } catch (_e2) {}
                    });
                } catch (_e) {}
            });
    }

    _syncDockDlState() {
        const n = this._dlPartials.size;
        if (this._dlRing) this._dlRing.visible = n > 0;
        if (this._dlIcon) this._dlIcon.visible = n === 0;
        if (this._dlCountLbl) {
            this._dlCountLbl.visible = n > 0;
            this._dlCountLbl.text = String(n);
        }
        if (this._downloadsBtn) {
            this._downloadsBtn._tipText = n > 0
                ? `Baixando ${n} ${n === 1 ? 'arquivo' : 'arquivos'}…`
                : 'Downloads (Stacks)';
        }
        if (n > 0) {
            if (!this._dlPollId) {
                this._dlPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    if (this._destroyed || !this._dlPartials.size) {
                        this._dlPollId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._scanDownloads(false);
                    return GLib.SOURCE_CONTINUE;
                });
            }
            if (!this._dlAnimId) {
                this._dlAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                    if (this._destroyed || !this._dlPartials.size) {
                        this._dlAnimId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._dlAnimPhase = (this._dlAnimPhase + 0.03) % 1;
                    this._dlRing?.queue_repaint();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            if (this._dlAnimId) {
                GLib.source_remove(this._dlAnimId);
                this._dlAnimId = 0;
            }
        }
    }

    _drawDlRing(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 4;
        // halo translúcido interno
        const bg = new Cairo.RadialGradient(cx, cy, 2, cx, cy, r);
        bg.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.22);
        bg.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0.04);
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSource(bg);
        cr.fill();
        // trilha
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(2.6);
        cr.stroke();
        // arco luminoso girando (ciano → lilás)
        const start = this._dlAnimPhase * Math.PI * 2 - Math.PI / 2;
        const grad = new Cairo.LinearGradient(0, 0, w, h);
        grad.addColorStopRGBA(0, 0.22, 0.91, 1.0, 1);
        grad.addColorStopRGBA(1, 0.68, 0.38, 1.0, 1);
        cr.arc(cx, cy, r, start, start + Math.PI * 1.25);
        cr.setSource(grad);
        cr.setLineWidth(3.0);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.stroke();
        cr.$dispose();
    }

    // Animação original "Voo Magnético": uma cápsula luminosa com o ícone do arquivo sai da
    // janela ativa (navegador) e voa até o ícone de Downloads na Dock com bounce + onda verde-ciano!
    _playDownloadLandAnim(gicon, _fileName = '') {
        if (this._destroyed || !this._downloadsBtn)
            return;
        this._setHidden(false);
        // garante que a posição da dock está atualizada (caso tenha acabado de aparecer)
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            if (this._destroyed || !this._downloadsBtn?.get_stage())
                return GLib.SOURCE_REMOVE;
            const mon = Main.layoutManager.primaryMonitor;
            const [ax, ay] = this._downloadsBtn.get_transformed_position();
            const [aw, ah] = this._downloadsBtn.get_transformed_size();
            const endX = Math.round(ax + aw / 2);
            const endY = Math.round(ay + ah / 2);

            // Ponto de partida: centro da janela ativa (navegador) ou centro do monitor
            let startX = mon ? Math.round(mon.x + mon.width / 2) : endX;
            let startY = mon ? Math.round(mon.y + mon.height * 0.35) : endY - 260;
            const win = global.display.get_focus_window();
            if (win && win.get_monitor() === Main.layoutManager.primaryIndex) {
                const r = win.get_frame_rect();
                startX = Math.round(r.x + r.width / 2);
                startY = Math.round(r.y + Math.min(r.height * 0.35, 220));
            }

            const orbSize = 52;
            const orb = new St.Bin({
                style_class: 'sd-dock-dl-orb',
                width: orbSize,
                height: orbSize,
                reactive: false,
                child: new St.Icon({
                    gicon: gicon ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
                    icon_size: 28,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
            orb.set_pivot_point(0.5, 0.5);
            orb.set_position(startX - orbSize / 2, startY - orbSize / 2);
            orb.set({opacity: 0, scale_x: 0.4, scale_y: 0.4});
            Main.layoutManager.addTopChrome(orb, {affectsStruts: false, trackFullscreen: false});

            // Fase 1: surge luminoso na janela do navegador
            orb.ease({
                opacity: 255,
                scale_x: 1.15,
                scale_y: 1.15,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => {
                    if (this._destroyed || !orb.get_stage()) {
                        orb.destroy();
                        return;
                    }
                    // Fase 2: voa direto até o ícone de Downloads na Dock
                    orb.ease({
                        x: endX - orbSize / 2,
                        y: endY - orbSize / 2,
                        scale_x: 0.3,
                        scale_y: 0.3,
                        opacity: 180,
                        duration: 520,
                        mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                        onComplete: () => {
                            try { Main.layoutManager.removeChrome(orb); } catch (_e) {}
                            orb.destroy();
                            if (this._destroyed) return;
                            // Fase 3: bounce elástico no ícone + onda radial verde-ciano!
                            this._dlWrap?.set_pivot_point(0.5, 0.5);
                            this._dlWrap?.ease({
                                scale_x: 1.30, scale_y: 1.30, duration: 150,
                                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                                onComplete: () => this._dlWrap?.ease({
                                    scale_x: 1, scale_y: 1, duration: 260,
                                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                                }),
                            });
                            this._playHuaweiBurst(this._downloadsBtn);
                        },
                    });
                },
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Monitoramento da Lixeira Inteligente ─────────────────────────────
    _setupTrashMonitor() {
        this._trashFile = Gio.File.new_for_uri('trash:///');
        try {
            this._trashMon = this._trashFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMon.connect('changed', () => this._refreshTrash());
        } catch (_e) { /* ok */ }
        this._refreshTrash();
    }

    _refreshTrash() {
        if (this._destroyed)
            return;
        this._trashFile.query_info_async('trash::item-count', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    const info = f.query_info_finish(res);
                    if (this._destroyed)
                        return;
                    const count = info.get_attribute_uint32('trash::item-count');
                    this._trashCount = count;
                    this._trashIcon.icon_name = count > 0 ? 'user-trash-full-symbolic' : 'user-trash-symbolic';
                    this._trashBadge.visible = count > 0;
                    this._trashBadge.text = count > 99 ? '99+' : String(count);
                    this._trashBtn._tipText = count > 0
                        ? `Lixeira (${count} ${count === 1 ? 'item' : 'itens'})`
                        : 'Lixeira (vazia)';
                } catch (_e) { /* ok */ }
            });
    }

    _emptyTrash() {
        this._trashFile.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(200, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close(null);
                            for (const info of infos) {
                                const child = this._trashFile.get_child(info.get_name());
                                child.delete_async(GLib.PRIORITY_DEFAULT, null, (c, r3) => {
                                    try { c.delete_finish(r3); } catch (_e3) {}
                                });
                            }
                            Main.notify('ShellDeck', 'Lixeira esvaziada');
                        } catch (_e2) {}
                    });
                } catch (_e) {}
            });
    }

    // ── Drag-and-Drop na Dock (Celular estilo Huawei HarmonyOS + Lixeira) ──
    _setupDnd() {
        const dnd = global.backend?.get_dnd?.();
        if (!dnd)
            return;
        this._dnd = dnd;
        dnd.connectObject(
            'dnd-enter', () => {
                this._dndActive = true;
                this._dndFiles = null;
                this._dndFetching = false;
                this._dndPendingTarget = null;
                this._setHidden(false);
            },
            'dnd-position-change', (_d, x, y) => {
                if (!this._dndActive)
                    return;
                const target = this._hitDndTarget(x, y);
                this._setDragHover(target);
            },
            'dnd-leave', () => {
                const target = this._dragHover;
                this._dndActive = false;
                this._setDragHover(null);
                if (!target)
                    return;
                if (this._dndFiles?.length) {
                    const files = this._dndFiles;
                    this._dndFiles = null;
                    this._dispatchDrop(target, files);
                } else if (this._dndFetching) {
                    this._dndPendingTarget = target;
                }
            },
            this);
    }

    _readDndUris(sel, mime) {
        if (this._dndFiles || this._dndFetching)
            return;
        this._dndFetching = true;
        try {
            const stream = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, mime, 65536, stream, null, (s, res) => {
                this._dndFetching = false;
                try {
                    s.transfer_finish(res);
                    stream.close(null);
                    const text = new TextDecoder().decode(stream.steal_as_bytes().get_data());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#') && l !== 'copy' && l !== 'cut')
                        .map(u => {
                            if (u.startsWith('file://')) {
                                try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                            }
                            return u.startsWith('/') ? u : null;
                        })
                        .filter(p => p && GLib.file_test(p, GLib.FileTest.EXISTS));
                    this._dndFiles = paths;
                    if (this._dndPendingTarget && !this._destroyed) {
                        const tgt = this._dndPendingTarget;
                        this._dndPendingTarget = null;
                        if (paths.length)
                            this._dispatchDrop(tgt, paths);
                    }
                } catch (_e) {
                    this._dndFiles = [];
                }
            });
        } catch (_e) {
            this._dndFetching = false;
            this._dndFiles = [];
        }
    }

    _dispatchDrop(target, paths) {
        if (!paths?.length || this._destroyed)
            return;
        if (target === 'phone') {
            this._playHuaweiBurst(this._phoneBtn);
            if (this._onSendPhoneFiles)
                this._onSendPhoneFiles(paths, this._phoneBtn);
            else
                this._sendToPhoneTaildrop(paths);
        } else if (target === 'trash') {
            this._moveToTrash(paths);
        }
    }

    _hitDndTarget(x, y) {
        for (const [id, actor] of [['phone', this._phoneBtn], ['trash', this._trashBtn]]) {
            if (!actor?.visible)
                continue;
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            if (x >= ax - 10 && x <= ax + aw + 10 && y >= ay - 16 && y <= ay + ah + 14)
                return id;
        }
        return null;
    }

    _setDragHover(target) {
        if (this._dragHover === target)
            return;
        // limpa estado anterior
        for (const [btn, cls] of [[this._phoneBtn, 'sd-dock-phone-drop'], [this._trashBtn, 'sd-dock-trash-drop']]) {
            if (!btn) continue;
            btn.remove_style_class_name(cls);
            const ic = btn._dockIcon ?? this._trashIcon;
            ic?.remove_all_transitions();
            ic?.ease({scale_x: 1, scale_y: 1, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        this._hideDropFx();
        this._dragHover = target;
        if (!target)
            return;

        const sel = global.display.get_selection();
        const mimes = sel?.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
        const mime = ['text/uri-list', 'x-special/gnome-copied-files', 'text/plain;charset=utf-8', 'text/plain']
            .find(m => mimes.includes(m));
        if (!mime) {
            this._dragHover = null;
            return;
        }
        this._readDndUris(sel, mime);

        if (target === 'phone' && this._phoneBtn) {
            this._phoneBtn.add_style_class_name('sd-dock-phone-drop');
            const ic = this._phoneBtn._dockIcon;
            if (ic) {
                ic.set_pivot_point(0.5, 0.5);
                ic.ease({scale_x: 1.24, scale_y: 1.24, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showHuaweiHoverAura(this._phoneBtn, 'Solte para enviar ao celular');
        } else if (target === 'trash' && this._trashBtn) {
            this._trashBtn.add_style_class_name('sd-dock-trash-drop');
            if (this._trashIcon) {
                this._trashIcon.set_pivot_point(0.5, 0.5);
                this._trashIcon.ease({scale_x: 1.22, scale_y: 1.22, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showDropHint(this._trashBtn, 'Solte para mover para a Lixeira', '#ff6961');
        }
    }

    _showDropHint(anchor, text, accent = '#64d2ff') {
        this._dropHint?.destroy();
        const hint = new St.BoxLayout({
            style_class: 'sd-dock-drop-hint',
            reactive: false,
        });
        hint.add_child(new St.Icon({icon_name: accent === '#64d2ff' ? 'document-send-symbolic' : 'user-trash-symbolic', icon_size: 16, style: `color: ${accent};`}));
        hint.add_child(new St.Label({text, style_class: 'agenda-title', y_align: Clutter.ActorAlign.CENTER}));
        Main.layoutManager.addTopChrome(hint, {affectsStruts: false, trackFullscreen: false});
        this._dropHint = hint;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._dropHint !== hint || this._destroyed || !hint.get_stage())
                return GLib.SOURCE_REMOVE;
            const [ax] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const [, dy] = this._box.get_transformed_position();
            const [, hw] = hint.get_preferred_width(-1);
            const [, hh] = hint.get_preferred_height(-1);
            const mon = Main.layoutManager.primaryMonitor;
            let x = Math.round(ax + aw / 2 - hw / 2);
            if (mon) x = Math.max(mon.x + 8, Math.min(x, mon.x + mon.width - hw - 8));
            hint.set_position(x, Math.round(dy - hh - 14));
            hint.set({opacity: 0, translation_y: 8});
            hint.ease({opacity: 255, translation_y: 0, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }

    // Aurora + ondas concêntricas pulsando para cima a partir do ícone do celular (estilo Huawei HarmonyOS)
    _showHuaweiHoverAura(anchor, text) {
        this._showDropHint(anchor, text, '#64d2ff');
        this._dropAura?.destroy();
        const W = 220, H = 120;
        let phase = 0;
        const canvas = new St.DrawingArea({width: W, height: H, reactive: false});
        canvas.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2;
            const cy = h - 4;
            // brilho aurora ciano → lilás subindo da dock
            const grad = new Cairo.RadialGradient(cx, cy, 6, cx, cy, w * 0.52);
            grad.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.55);
            grad.addColorStopRGBA(0.45, 0.58, 0.44, 0.96, 0.28);
            grad.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0.0);
            cr.setSource(grad);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            // 3 ondas concêntricas pulsantes
            for (let i = 0; i < 3; i++) {
                const p = (phase + i / 3) % 1;
                const r = 14 + p * 86;
                const alpha = (1 - p) * 0.55;
                cr.arc(cx, cy, r, Math.PI, Math.PI * 2);
                cr.setSourceRGBA(0.45, 0.84, 1.0, alpha);
                cr.setLineWidth(2.0 * (1 - p * 0.5));
                cr.stroke();
            }
            cr.$dispose();
        });
        Main.layoutManager.addTopChrome(canvas, {affectsStruts: false, trackFullscreen: false});
        this._dropAura = canvas;
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        canvas.set_position(Math.round(ax + aw / 2 - W / 2), Math.round(dy - H + 12));
        this._dropAuraId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            if (this._destroyed || this._dropAura !== canvas) {
                this._dropAuraId = 0;
                return GLib.SOURCE_REMOVE;
            }
            phase = (phase + 0.025) % 1;
            canvas.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _playHuaweiBurst(anchor) {
        if (!anchor) return;
        const W = 240, H = 130;
        let t = 0;
        const burst = new St.DrawingArea({width: W, height: H, reactive: false});
        burst.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2, cy = h - 4;
            const r = 16 + t * 105;
            const a = Math.max(0, 1 - t);
            const g = new Cairo.RadialGradient(cx, cy, 4, cx, cy, r);
            g.addColorStopRGBA(0, 0.25, 0.90, 0.65, a * 0.65);
            g.addColorStopRGBA(0.55, 0.39, 0.82, 1.0, a * 0.38);
            g.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0);
            cr.setSource(g);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            cr.arc(cx, cy, r, Math.PI, Math.PI * 2);
            cr.setSourceRGBA(0.55, 0.92, 1.0, a * 0.85);
            cr.setLineWidth(2.6 * a);
            cr.stroke();
            cr.$dispose();
        });
        Main.layoutManager.addTopChrome(burst, {affectsStruts: false, trackFullscreen: false});
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        burst.set_position(Math.round(ax + aw / 2 - W / 2), Math.round(dy - H + 12));
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            t += 0.07;
            if (t >= 1 || this._destroyed) {
                try { Main.layoutManager.removeChrome(burst); } catch (_e) {}
                burst.destroy();
                return GLib.SOURCE_REMOVE;
            }
            burst.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _hideDropFx() {
        if (this._dropAuraId) {
            GLib.source_remove(this._dropAuraId);
            this._dropAuraId = 0;
        }
        if (this._dropAura) {
            try { Main.layoutManager.removeChrome(this._dropAura); } catch (_e) {}
            this._dropAura.destroy();
            this._dropAura = null;
        }
        if (this._dropHint) {
            try { Main.layoutManager.removeChrome(this._dropHint); } catch (_e) {}
            this._dropHint.destroy();
            this._dropHint = null;
        }
    }

    async _sendToPhoneTaildrop(paths) {
        try {
            const raw = await runCmdAsync(['tailscale', 'status', '--json']);
            const st = JSON.parse(raw);
            const peers = Object.values(st.Peer ?? {});
            const android = peers.find(p => p.Online && /android/i.test(p.OS ?? '')) ??
                peers.find(p => p.Online && (p.TailscaleIPs?.length > 0));
            const targetIp = android?.TailscaleIPs?.[0];
            const name = android?.HostName || targetIp;
            if (!targetIp) {
                Main.notify('ShellDeck', 'Nenhum celular online no Tailscale');
                return;
            }
            Main.notify('ShellDeck', `Enviando ${paths.length} arquivo(s) para ${name}…`);
            await runCmdAsync(['tailscale', 'file', 'cp', ...paths, `${targetIp}:`]);
            Main.notify('ShellDeck', `Enviado para ${name}!`);
        } catch (e) {
            Main.notify('ShellDeck', `Falha no envio: ${e.message}`);
        }
    }

    _moveToTrash(paths) {
        for (const p of paths) {
            const f = Gio.File.new_for_path(p);
            f.trash_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
                try { file.trash_finish(res); } catch (_e) {}
            });
        }
        Main.notify('ShellDeck', `${paths.length} item(ns) movido(s) para a Lixeira`);
    }

    _openPhoneFallback() {
        runCmdAsync(['scrcpy', '--stay-awake']).catch(() => {
            Main.notify('ShellDeck', 'Ative o applet "Celular e tablet" ou conecte via USB/Tailscale');
        });
    }

    _openUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, null);
        } catch (e) {
            console.error(`[meny] dock open ${uri}: ${e.message}`);
        }
    }

    // ── Tooltip flutuante acima do ícone ─────────────────────────────────
    _showTooltip(anchor, text) {
        this._hideTooltip();
        if (!text || this._destroyed || !this._box?.visible)
            return;
        const tip = new St.Label({
            text,
            style_class: 'sd-dock-tooltip',
            reactive: false,
        });
        this._tooltip = tip;
        Main.uiGroup.add_child(tip);
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._tooltip !== tip || this._destroyed || !tip.get_stage())
                return GLib.SOURCE_REMOVE;
            const [ax] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const [, dy] = this._box.get_transformed_position();
            const [, tw] = tip.get_preferred_width(-1);
            const [, th] = tip.get_preferred_height(-1);
            tip.set_position(Math.round(ax + aw / 2 - tw / 2), Math.round(dy - th - 8));
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideTooltip() {
        this._tooltip?.destroy();
        this._tooltip = null;
    }

    // ── Posicionamento dinâmico e Intellihide ────────────────────────────
    _layout() {
        this._syncPosition();
    }

    _syncPosition() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || !this._box)
            return;
        const w = Math.round(this._box.width || this._box.get_preferred_width(-1)[1]);
        const h = Math.round(this._box.height || this._box.get_preferred_height(-1)[1]);
        if (w < 1 || h < 1)
            return;
        const x = Math.round(mon.x + (mon.width - w) / 2);
        const shownY = mon.y + mon.height - h - BOTTOM_MARGIN;

        const prev = this._dockRect;
        this._shownY = shownY;
        this._dockRect = {x, y: shownY, w, h};

        this._box.set_position(x, shownY);
        this._blur?.layout(x, shownY, w, h);

        // Atualiza faixa e barreira magnética APENAS na região horizontal da dock
        if (!prev || prev.x !== x || prev.w !== w || prev.y !== shownY) {
            this._edge?.set_position(x, mon.y + mon.height - 3);
            this._edge?.set_size(w, 3);
            this._updateBarrier(x, x + w, mon.y + mon.height);
        }
    }

    _scheduleHideCheck(delayMs = 150) {
        if (this._hideCheckId)
            GLib.source_remove(this._hideCheckId);
        this._hideCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hideCheckId = 0;
            if (!this._destroyed)
                this._checkIntellihide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _checkIntellihide() {
        if (Main.layoutManager.primaryMonitor?.inFullscreen) {
            this._setHidden(true);
            return;
        }
        if (!this._settings.get_boolean('dock-intellihide')) {
            this._setHidden(false);
            return;
        }
        if (this._hoverDock || this._popover || this._dndActive || Main.overview.visible) {
            this._setHidden(false);
            return;
        }
        const dr = this._dockRect;
        if (!dr)
            return;
        const ws = global.workspace_manager.get_active_workspace();
        const monIdx = Main.layoutManager.primaryIndex;
        const overlaps = ws.list_windows().some(w => {
            if (w.minimized || w.is_skip_taskbar() || !w.showing_on_its_workspace())
                return false;
            if (w.get_monitor() !== monIdx || w.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            const r = w.get_frame_rect();
            return r.x < dr.x + dr.w && r.x + r.width > dr.x &&
                r.y < dr.y + dr.h + BOTTOM_MARGIN && r.y + r.height > dr.y;
        });
        this._setHidden(overlaps);
    }

    _setHidden(hide) {
        if (hide === this._hidden || !this._box || this._shownY === undefined)
            return;
        this._hidden = hide;
        this._box.remove_all_transitions();
        if (!hide) {
            this._box.visible = true;
            this._syncPosition();
            this._box.translation_y = 14;
            this._box.ease({
                translation_y: 0, opacity: 255, duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._box.ease({
                translation_y: 14, opacity: 0, duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._destroyed && this._hidden) {
                        this._box.visible = false;
                        this._box.translation_y = 0;
                    }
                },
            });
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        if (this._hideCheckId) {
            GLib.source_remove(this._hideCheckId);
            this._hideCheckId = 0;
        }
        if (this._edgeDwellId) {
            GLib.source_remove(this._edgeDwellId);
            this._edgeDwellId = 0;
        }
        for (const id of [this._dlAnimId, this._dlPollId, this._dlScanId]) {
            if (id) GLib.source_remove(id);
        }
        this._dlAnimId = this._dlPollId = this._dlScanId = 0;
        this._dlMon?.cancel();
        this._dlMon = null;
        this._destroyBarrier();
        this._restoreNativeDash();
        this._hideDropFx();
        this._hideTooltip();
        this._closePopover();
        this._trashMon?.cancel();
        this._trashMon = null;
        try { this._dnd?.disconnectObject(this); } catch (_e) {}
        this._dnd = null;
        try { this._appSys?.disconnectObject(this); } catch (_e) {}
        try { this._favs?.disconnectObject(this); } catch (_e) {}
        try { this._tracker?.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { global.stage.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._blur?.destroy();
        this._blur = null;
        if (this._box) {
            try { Main.layoutManager.removeChrome(this._box); } catch (_e) {}
            this._box.destroy();
            this._box = null;
        }
        if (this._edge) {
            this._edge.get_parent()?.remove_child(this._edge);
            this._edge.destroy();
            this._edge = null;
        }
    }
}
