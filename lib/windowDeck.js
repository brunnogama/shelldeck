// Deck de Janelas (App Switcher estilo iOS/Android adaptado para desktop — ShellDeck):
// Acionado ao encostar o cursor no canto inferior esquerdo (~180 ms de dwell),
// exibe um carrossel em vidro fosco com prévias ao vivo (Clutter.Clone) das janelas
// da área atual, scroll horizontal, clique do meio para fechar e micro-ações rápidas.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {readAppFolders} from './appFoldersStore.js';
import {RoundedBlur} from './blur.js';
import {snapWindowHalf} from './dockInteractive.js';

const CORNER_SIZE = 4;
const DWELL_MS = 180;
const COOLDOWN_MS = 500;

export class WindowDeckController {
    constructor(settings) {
        this._settings = settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._sensor = null;
        this._dwellId = 0;
        this._backdrop = null;
        this._panel = null;
        this._blur = null;
        this._capId = 0;
        this._winSigs = [];
        this._lastCloseMs = 0;
        this._activeFilter = null; // null = todas, ou folder.id
        this._hcCornerSettings = null;
        this._locked = false;
        this._destroyed = false;
    }

    get isOpen() {
        return Boolean(this._backdrop);
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject(
            'changed::window-deck-hot-corner', () => {
                this._applyHotCornersBinding();
                this._syncSensor();
            },
            'changed::embed-hot-corners', () => {
                this._applyHotCornersBinding();
                this._syncSensor();
            },
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layoutSensor();
            this.close();
        }, this);
        Main.overview.connectObject(
            'showing', () => {
                this._cancelDwell();
                this.close();
                this._syncSensor();
            },
            'hidden', () => this._syncSensor(),
            this
        );
        global.display.connectObject('in-fullscreen-changed', () => this._syncSensor(), this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.close(), this);

        this._applyHotCornersBinding();
        this._syncSensor();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._cancelDwell();
            this.close();
        }
        this._syncSensor();
    }

    _ensureSensor() {
        if (this._sensor)
            return;
        const s = new St.Widget({
            reactive: true,
            can_focus: false,
            opacity: 0,
            width: CORNER_SIZE,
            height: CORNER_SIZE,
        });
        s.connect('enter-event', () => {
            if (this._destroyed || this._locked || Main.sessionMode.isLocked || Main.overview.visible || this._backdrop)
                return Clutter.EVENT_PROPAGATE;
            if (Date.now() - this._lastCloseMs < COOLDOWN_MS)
                return Clutter.EVENT_PROPAGATE;
            this._cancelDwell();
            this._dwellId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DWELL_MS, () => {
                this._dwellId = 0;
                if (!this._destroyed && !this._locked && !Main.sessionMode.isLocked &&
                    !Main.overview.visible && !this._backdrop) {
                    const mon = Main.layoutManager.primaryMonitor;
                    if (!mon?.inFullscreen)
                        this.open();
                }
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_PROPAGATE;
        });
        s.connect('leave-event', () => {
            this._cancelDwell();
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(s, {affectsStruts: false, trackFullscreen: false});
        this._sensor = s;
        this._layoutSensor();
    }

    _layoutSensor() {
        if (!this._sensor)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        this._sensor.set_position(mon.x, mon.y + mon.height - CORNER_SIZE);
        this._sensor.set_size(CORNER_SIZE, CORNER_SIZE);
    }

    _isEmbeddedHotCornersActive() {
        if (!this._settings?.get_boolean('embed-hot-corners'))
            return false;
        // Se a extensão original externa estiver ativa, embedded.js não carrega o motor embutido
        try {
            const ext = Main.extensionManager?.lookup?.('custom-hot-corners-extended@G-dH.github.com');
            if (ext?.state === 1 || ext?.stateObj)
                return false;
        } catch (_e) {}
        return true;
    }

    _getHcCornerSettings() {
        if (this._hcCornerSettings)
            return this._hcCornerSettings;
        try {
            const schemaDir = Gio.File.new_for_uri(import.meta.url)
                .get_parent().get_child('hotCornersEngine').get_child('schemas');
            const source = Gio.SettingsSchemaSource.new_from_directory(
                schemaDir.get_path(), Gio.SettingsSchemaSource.get_default(), false
            );
            const schema = source?.lookup('org.gnome.shell.extensions.custom-hot-corners-extended.corner', true);
            if (!schema)
                return null;
            this._hcCornerSettings = new Gio.Settings({
                settings_schema: schema,
                path: '/org/gnome/shell/extensions/custom-hot-corners-extended/monitor-0-bottom-left-0/',
            });
            return this._hcCornerSettings;
        } catch (_e) {
            return null;
        }
    }

    _applyHotCornersBinding() {
        if (this._destroyed || !this._isEmbeddedHotCornersActive())
            return;
        const corner = this._getHcCornerSettings();
        if (!corner)
            return;
        try {
            const enabled = Boolean(this._settings?.get_boolean('window-deck-hot-corner'));
            const cur = corner.get_string('action');
            if (enabled) {
                if (cur === 'disabled' || cur === 'show-overview' || cur === '')
                    corner.set_string('action', 'shelldeck-window-deck');
            } else if (cur === 'shelldeck-window-deck') {
                corner.set_string('action', 'disabled');
            }
        } catch (_e) {}
    }

    _isManagedByHotCorners() {
        if (!this._isEmbeddedHotCornersActive())
            return false;
        try {
            return this._getHcCornerSettings()?.get_string('action') === 'shelldeck-window-deck';
        } catch (_e) {
            return false;
        }
    }

    _syncSensor() {
        const enabled = Boolean(this._settings?.get_boolean('window-deck-hot-corner')) &&
            !this._destroyed && !this._locked && !Main.sessionMode.isLocked;
        if (!enabled || this._isManagedByHotCorners()) {
            this._cancelDwell();
            if (this._sensor)
                this._sensor.visible = false;
            return;
        }
        this._ensureSensor();
        const mon = Main.layoutManager.primaryMonitor;
        this._sensor.visible = !Main.overview.visible && !mon?.inFullscreen;
    }

    _cancelDwell() {
        if (this._dwellId) {
            GLib.source_remove(this._dwellId);
            this._dwellId = 0;
        }
    }

    _getWorkspaceWindows() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];
        const wins = (ws.list_windows?.() ?? []).filter(w =>
            w && !w.is_skip_taskbar() && w.get_window_type?.() === Meta.WindowType.NORMAL
        );
        wins.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
        return wins;
    }

    toggle() {
        if (this._backdrop)
            this.close();
        else
            this.open();
    }

    open(filterFolderId = null, {animate = true} = {}) {
        this.close(false);
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;

        this._activeFilter = filterFolderId;
        const allWins = this._getWorkspaceWindows();
        const folders = readAppFolders(this._settings);

        let shownWins = allWins;
        if (this._activeFilter) {
            const folder = folders.find(f => f.id === this._activeFilter);
            if (folder) {
                const appSet = new Set(folder.apps);
                shownWins = allWins.filter(w => {
                    const id = this._tracker?.get_window_app?.(w)?.get_id?.() ?? '';
                    return appSet.has(id);
                });
            }
        }

        const backdrop = new St.Widget({
            style_class: 'sd-wdeck-backdrop',
            reactive: true,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
        });
        backdrop.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (target === backdrop) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-wdeck-panel',
            reactive: true,
        });

        // ── Cabeçalho ──
        const hdr = new St.BoxLayout({
            style_class: 'sd-wdeck-hdr',
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(new St.Icon({
            icon_name: 'focus-windows-symbolic',
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const titleLbl = new St.Label({
            text: `Janelas abertas · ${shownWins.length}`,
            style_class: 'sd-wdeck-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(titleLbl);

        // Chips de filtro rápido por pasta (só pastas que têm pelo menos 1 janela aberta)
        const filterBox = new St.BoxLayout({
            style_class: 'sd-wdeck-filters',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const activeFolders = folders.filter(f => {
            const set = new Set(f.apps);
            return allWins.some(w => set.has(this._tracker?.get_window_app?.(w)?.get_id?.() ?? ''));
        });
        if (activeFolders.length > 0) {
            const mkChip = (label, id, color = null) => {
                const active = this._activeFilter === id;
                const b = new St.Button({
                    style_class: `sd-wdeck-chip${active ? ' active' : ''}`,
                    label,
                    style: active && color ? `border-color: ${color};` : '',
                });
                b.connect('clicked', () => this.open(id, {animate: false}));
                return b;
            };
            filterBox.add_child(mkChip('Todas', null));
            for (const f of activeFolders.slice(0, 5))
                filterBox.add_child(mkChip(f.name, f.id, f.color));
        }
        hdr.add_child(filterBox);

        if (allWins.length > 0) {
            const deskBtn = new St.Button({
                style_class: 'sd-wdeck-hdr-act',
                label: 'Mostrar Desktop',
                y_align: Clutter.ActorAlign.CENTER,
            });
            deskBtn.connect('clicked', () => {
                this.close();
                for (const w of allWins) {
                    try {
                        if (!w.minimized && w.get_compositor_private?.())
                            w.minimize();
                    } catch (_e) {}
                }
            });
            hdr.add_child(deskBtn);
        }

        const closeBtn = new St.Button({
            style_class: 'sd-expose-hdr-btn',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
            y_align: Clutter.ActorAlign.CENTER,
        });
        closeBtn.connect('clicked', () => this.close());
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        // ── Carrossel horizontal de janelas ──
        if (shownWins.length === 0) {
            const empty = new St.Label({
                text: 'Nenhuma janela aberta nesta área de trabalho.',
                style_class: 'sd-wdeck-empty',
            });
            panel.add_child(empty);
        } else {
            const scroll = new St.ScrollView({
                style_class: 'sd-wdeck-scroll',
                hscrollbar_policy: St.PolicyType.AUTOMATIC,
                vscrollbar_policy: St.PolicyType.NEVER,
                overlay_scrollbars: true,
                x_expand: true,
            });
            const strip = new St.BoxLayout({style_class: 'sd-wdeck-strip'});
            scroll.set_child(strip);

            // Roda do mouse desliza horizontalmente pelos cartões
            scroll.connect('scroll-event', (_a, ev) => {
                const hadj = scroll.get_hadjustment?.() ?? scroll.hscroll?.adjustment;
                if (!hadj)
                    return Clutter.EVENT_PROPAGATE;
                const dir = ev.get_scroll_direction();
                let delta = 0;
                if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT)
                    delta = -140;
                else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT)
                    delta = 140;
                else if (dir === Clutter.ScrollDirection.SMOOTH) {
                    const [dx, dy] = ev.get_scroll_delta();
                    delta = (Math.abs(dx) > Math.abs(dy) ? dx : dy) * 80;
                }
                if (delta !== 0) {
                    hadj.value = Math.max(hadj.lower, Math.min(hadj.upper - hadj.page_size, hadj.value + delta));
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });

            const THUMB_W = 248;
            const THUMB_H = 146;

            for (const w of shownWins) {
                const app = this._tracker?.get_window_app?.(w);
                const card = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: `sd-wdeck-card${w.has_focus() ? ' active' : ''}${w.minimized ? ' minimized' : ''}`,
                    reactive: true,
                });

                // Clique do meio em qualquer lugar do cartão fecha a janela (igual "arrastar pra cima" no mobile)
                card.connect('button-press-event', (_a, ev) => {
                    if (ev.get_button() === 2) {
                        if (w.get_compositor_private?.())
                            w.delete(global.get_current_time());
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });

                const top = new St.BoxLayout({style_class: 'sd-wdeck-card-top', y_align: Clutter.ActorAlign.CENTER});
                if (app) {
                    const ico = app.create_icon_texture(18);
                    ico.y_align = Clutter.ActorAlign.CENTER;
                    top.add_child(ico);
                }
                const title = w.get_title?.() || app?.get_name?.() || 'Janela';
                const lbl = new St.Label({
                    text: title,
                    style_class: 'sd-wdeck-card-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                top.add_child(lbl);

                const xBtn = new St.Button({
                    style_class: 'sd-dock-preview-close',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                    y_align: Clutter.ActorAlign.CENTER,
                });
                xBtn.connect('clicked', () => {
                    if (w.get_compositor_private?.())
                        w.delete(global.get_current_time());
                });
                top.add_child(xBtn);
                card.add_child(top);

                // Remove o cartão automaticamente quando a janela fecha de verdade
                const unmanId = w.connect('unmanaged', () => {
                    if (!card.get_stage())
                        return;
                    card.destroy();
                    const rem = strip.get_stage() ? strip.get_n_children() : 0;
                    if (rem === 0)
                        this.close();
                    else if (titleLbl.get_stage())
                        titleLbl.text = `Janelas abertas · ${rem}`;
                });
                this._winSigs.push([w, unmanId]);

                let thumb = null;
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
                if (!thumb)
                    thumb = app ? app.create_icon_texture(56) : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 56});

                const thumbBtn = new St.Button({
                    style_class: 'sd-dock-preview-thumb',
                    width: THUMB_W,
                    height: THUMB_H,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: thumb,
                });
                thumbBtn.connect('clicked', () => {
                    this.close();
                    if (w.get_compositor_private?.()) {
                        if (w.minimized) w.unminimize();
                        Main.activateWindow(w);
                    }
                });
                card.add_child(thumbBtn);

                // Micro-ações rápidas
                const actBar = new St.BoxLayout({style_class: 'sd-preview-act-bar', x_align: Clutter.ActorAlign.CENTER});
                const mkAct = (iconName, tip, cb) => {
                    const b = new St.Button({
                        style_class: 'sd-preview-act-btn',
                        accessible_name: tip,
                        child: new St.Icon({icon_name: iconName, icon_size: 13}),
                    });
                    b.connect('clicked', () => {
                        this.close();
                        cb();
                    });
                    return b;
                };
                actBar.add_child(mkAct('view-pin-symbolic', 'Fixar no topo', () =>
                    global._shelldeck?.windowPinPip?.toggleWindowPin?.(w)));
                actBar.add_child(mkAct('go-last-symbolic', 'Guardar na borda', () =>
                    global._shelldeck?.edgeStash?.stashWindow?.(w)));
                actBar.add_child(mkAct('object-flip-horizontal-symbolic', 'Metade esquerda', () =>
                    snapWindowHalf(w, 'left')));
                actBar.add_child(mkAct('go-next-symbolic', 'Metade direita', () =>
                    snapWindowHalf(w, 'right')));
                card.add_child(actBar);

                strip.add_child(card);
            }
            panel.add_child(scroll);
        }

        // Dica discreta no rodapé
        const hint = new St.Label({
            text: 'Clique para focar · Clique do meio no cartão para fechar · Scroll para navegar · Esc para sair',
            style_class: 'sd-wdeck-hint',
            x_align: Clutter.ActorAlign.CENTER,
        });
        panel.add_child(hint);

        backdrop.add_child(panel);
        const blur = new RoundedBlur(panel, 24);
        Main.layoutManager.addTopChrome(backdrop, {affectsStruts: false, trackFullscreen: true});

        const maxPanelW = Math.min(mon.width - 56, 1180);
        panel.set_style(`max-width: ${maxPanelW}px;`);

        const syncLayout = () => {
            if (!panel.get_stage())
                return;
            const [, pw] = panel.get_preferred_width(-1);
            const [, ph] = panel.get_preferred_height(-1);
            const finalW = Math.min(maxPanelW, Math.max(1, Math.round(panel.width || pw)));
            const finalH = Math.min(mon.height - 96, Math.max(1, Math.round(panel.height || ph)));
            const px = Math.round((mon.width - finalW) / 2);
            const py = Math.round(mon.height - finalH - 28);
            panel.set_position(px, py);
            blur.layout(px, py, finalW, finalH);
        };
        panel.connect('notify::allocation', syncLayout);
        syncLayout();

        let anim = animate;
        if (anim) {
            try {
                const st = St.Settings.get();
                anim = st.enable_animations &&
                    !(St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
            } catch (_e) {}
        }

        if (anim) {
            backdrop.opacity = 0;
            panel.translation_y = 26;
            backdrop.ease({opacity: 255, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            panel.ease({translation_y: 0, duration: 210, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        }

        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._backdrop = backdrop;
        this._panel = panel;
        this._blur = blur;
    }

    close(recordCooldown = true) {
        if (recordCooldown && this._backdrop)
            this._lastCloseMs = Date.now();
        for (const [w, sigId] of this._winSigs.splice(0)) {
            try { w.disconnect(sigId); } catch (_e) {}
        }
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._backdrop) {
            try { Main.layoutManager.removeChrome(this._backdrop); } catch (_e) {}
            try { this._backdrop.destroy(); } catch (_e) {}
            this._backdrop = null;
        }
        this._panel = null;
    }

    destroy() {
        this._destroyed = true;
        this._cancelDwell();
        this.close(false);
        this._hcCornerSettings = null;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        if (this._sensor) {
            try { Main.layoutManager.removeChrome(this._sensor); } catch (_e) {}
            try { this._sensor.destroy(); } catch (_e) {}
            this._sensor = null;
        }
    }
}
