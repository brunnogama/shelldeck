// Widgets interativos no Desktop (gnome-blur) — 100% compatível com desktop nativo e Adw-DING.
// - Clique direito (ou dois dedos no touchpad) no desktop -> "+ Widgets" para escolher e adicionar qualquer applet.
// - Arraste qualquer widget livremente para posicionar onde quiser na tela.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {RoundedBlur} from './blur.js';

const PICKER_WIDGETS = [
    ['clima',      'Clima',                'weather-few-clouds-symbolic',         '#ffd60a'],
    ['agenda',     'Agenda',               'x-office-calendar-symbolic',          '#ff9f0a'],
    ['monitor',    'Monitor do sistema',   'utilities-system-monitor-symbolic',   '#64d2ff'],
    ['rede',       'Internet ao vivo',     'network-transmit-receive-symbolic',   '#30d158'],
    ['discos',     'Discos',               'drive-harddisk-symbolic',             '#ffd60a'],
    ['tarefas',    'Tarefas (To-Do)',      'checkbox-checked-symbolic',           '#30d158'],
    ['notas',      'Notas rápidas',        'document-edit-symbolic',              '#ffd60a'],
    ['pomodoro',   'Pomodoro',             'alarm-symbolic',                      '#ff453a'],
    ['media',      'Som e mídia',          'audio-speakers-symbolic',             '#ff375f'],
    ['mail',       'E-mail',               'mail-unread-symbolic',                '#64d2ff'],
    ['downloads',  'Downloads',            'folder-download-symbolic',            '#64d2ff'],
    ['casa',       'Casa (HA)',            'user-home-symbolic',                  '#ff9f0a'],
    ['controle',   'Acesso rápido',        'preferences-system-symbolic',         '#64d2ff'],
    ['energia',    'Energia',              'power-profile-balanced-symbolic',     '#30d158'],
    ['monitores',  'Monitor externo',      'video-display-symbolic',              '#ffd60a'],
    ['ultrawide',  'Ultrawide 21:9',       'video-joined-displays-symbolic',      '#78aeed'],
    ['bluetooth',  'Bluetooth',            'bluetooth-active-symbolic',           '#64d2ff'],
    ['clipboard',  'Transferência',        'edit-paste-symbolic',                 '#78aeed'],
    ['celular',    'Celular',              'phone-symbolic',                      '#bf5af2'],
    ['reuniao',    'Reunião',              'audio-input-microphone-symbolic',     '#ff453a'],
    ['whatsapp',   'WhatsApp',             'chat-symbolic',                       '#30d158'],
    ['vpndns',     'VPN e DNS',            'network-vpn-symbolic',                '#bf5af2'],
    ['containers', 'Containers',           'application-x-executable-symbolic',   '#bf5af2'],
    ['avisos',     'Notificações',         'preferences-system-notifications-symbolic', '#ff9f0a'],
    ['session',    'Sessão',               'system-shutdown-symbolic',            '#ff453a'],
];

function isDesktopIconWindow(actor) {
    const w = actor?.meta_window;
    if (!w)
        return false;
    if (w.get_window_type?.() === Meta.WindowType.DESKTOP)
        return true;
    const appId = w.get_gtk_application_id?.() ?? '';
    const cls = w.get_wm_class?.() ?? '';
    return /com\.desktop\.ding|ding/i.test(appId) || /com\.desktop\.ding/i.test(cls);
}

function isInteractive(actor, stopAt) {
    let a = actor;
    while (a && a !== stopAt) {
        if (a instanceof St.Button || a instanceof St.Entry || a.has_style_class_name?.('slider'))
            return true;
        a = a.get_parent();
    }
    return false;
}

export class DesktopWidgetsController {
    constructor(settings, getSidePanel) {
        this._settings = settings;
        this._getSidePanel = getSidePanel;
        this._layer = null;
        this._items = new Map(); // id -> {wrap, blur, data}
        this._injectedMenus = new Set();
        this._picker = null;
        this._pickerBlur = null;
        this._pickerGrab = null;
        this._drag = null;
        this._destroyed = false;
        this._restackId = 0;
        this._liveId = 0;
        this._bgPatchId = 0;
        this._ignoreSettings = false;
        this._justAddedId = null;
    }

    enable() {
        this._destroyed = false;
        this._layer = new St.Widget({
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        global.window_group.add_child(this._layer);
        this._restack();

        global.stage.connectObject('notify::size', () => {
            this._layer?.set_size(global.stage.width, global.stage.height);
        }, this);
        global.display.connectObject('restacked', () => this._scheduleRestack(), this);
        global.window_group.connectObject(
            'child-added', () => this._scheduleRestack(),
            'child-removed', () => this._scheduleRestack(),
            this);
        Main.overview.connectObject(
            'showing', () => {
                this._closePicker();
                this._setOverviewHidden(true);
            },
            'hidden', () => this._setOverviewHidden(false),
            this);
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layer?.set_size(global.stage.width, global.stage.height);
            this._schedulePatchBgMenus();
            this._rebuildAll();
        }, this);
        Main.layoutManager._backgroundGroup?.connectObject(
            'child-added', () => this._schedulePatchBgMenus(),
            this);

        this._settings.connectObject(
            'changed::desktop-widgets', () => {
                if (!this._ignoreSettings)
                    this._rebuildAll();
            },
            'changed::desktop-widgets-enabled', () => this._syncEnabled(),
            this);

        this._patchBackgroundMenus();
        this._syncEnabled();
        this._rebuildAll();
        this._startLiveTimer();
    }

    // ── Injeção de "+ Widgets" no menu de botão direito do Desktop ────────
    _schedulePatchBgMenus() {
        if (this._bgPatchId || this._destroyed)
            return;
        this._bgPatchId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._bgPatchId = 0;
            if (!this._destroyed)
                this._patchBackgroundMenus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _patchBackgroundMenus() {
        const actors = new Set();
        for (const mgr of Main.layoutManager._bgManagers ?? []) {
            if (mgr?.backgroundActor)
                actors.add(mgr.backgroundActor);
        }
        for (const ch of Main.layoutManager._backgroundGroup?.get_children?.() ?? [])
            actors.add(ch);

        for (const actor of actors) {
            const menu = actor?._backgroundMenu;
            if (!menu || menu._sdWidgetsItem)
                continue;
            const sep = new PopupMenu.PopupSeparatorMenuItem();
            const item = new PopupMenu.PopupImageMenuItem('Widgets', 'list-add-symbolic');
            item.connect('activate', () => {
                const [px, py] = global.get_pointer();
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (!this._destroyed)
                        this.openWidgetPicker(px, py);
                    return GLib.SOURCE_REMOVE;
                });
            });
            menu.addMenuItem(sep);
            menu.addMenuItem(item);
            menu._sdWidgetsSep = sep;
            menu._sdWidgetsItem = item;
            this._injectedMenus.add(menu);
        }
    }

    _unpatchBackgroundMenus() {
        for (const menu of this._injectedMenus) {
            try { menu._sdWidgetsSep?.destroy(); } catch (_e) {}
            try { menu._sdWidgetsItem?.destroy(); } catch (_e) {}
            delete menu._sdWidgetsSep;
            delete menu._sdWidgetsItem;
        }
        this._injectedMenus.clear();
    }

    // ── Seletor flutuante "+ Widgets" (gnome-blur) ────────────────────────
    openWidgetPicker(clickX, clickY) {
        this._closePicker();
        const activeIds = new Set(this._readList().map(it => it.id));

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker',
            reactive: true,
        });

        const hdr = new St.BoxLayout({style_class: 'sd-sp-card-hdr', x_expand: true, reactive: true});
        hdr.add_child(new St.Icon({icon_name: 'list-add-symbolic', icon_size: 16, style: 'color: #64d2ff;'}));
        hdr.add_child(new St.Label({
            text: 'Adicionar Widget ao Desktop',
            style_class: 'sd-dock-pop-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const closeBtn = new St.Button({
            style_class: 'button sd-sp-resize-btn',
            can_focus: true,
            width: 26,
            height: 26,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this._closePicker());
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 360px;',
        });
        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker-grid',
            x_expand: true,
        });

        let addOffset = 0;
        for (let i = 0; i < PICKER_WIDGETS.length; i += 2) {
            const row = new St.BoxLayout({style_class: 'sd-sp-pair', x_expand: true});
            for (const [id, title, icon, color] of PICKER_WIDGETS.slice(i, i + 2)) {
                let isOn = activeIds.has(id);
                const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                inner.add_child(new St.Icon({icon_name: icon, icon_size: 16, style: `color: ${color};`}));
                const lbl = new St.Label({
                    text: title,
                    style_class: 'agenda-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                inner.add_child(lbl);
                const checkIcon = new St.Icon({
                    icon_name: 'object-select-symbolic',
                    icon_size: 13,
                    style: 'color: #30d158;',
                    visible: isOn,
                });
                inner.add_child(checkIcon);

                const btn = new St.Button({
                    style_class: `button sd-sp-tile${isOn ? ' sd-sp-tile-on' : ''}`,
                    can_focus: true,
                    x_expand: true,
                    child: inner,
                });
                btn.connect('clicked', () => {
                    if (isOn) {
                        isOn = false;
                        btn.remove_style_class_name('sd-sp-tile-on');
                        checkIcon.visible = false;
                        this.removeWidget(id);
                    } else {
                        isOn = true;
                        btn.add_style_class_name('sd-sp-tile-on');
                        checkIcon.visible = true;
                        this.addWidget(id, clickX - 170 + addOffset, clickY - 40 + addOffset, false);
                        addOffset = (addOffset + 28) % 140;
                    }
                });
                row.add_child(btn);
            }
            grid.add_child(row);
        }

        scroll.set_child(grid);
        panel.add_child(scroll);

        Main.layoutManager.addTopChrome(panel, {affectsStruts: false, trackFullscreen: false});
        const blur = new RoundedBlur(panel, 18);

        let pickerPositioned = false;
        const syncPickerBlur = () => {
            if (!panel.get_stage())
                return;
            const [bx, by] = panel.get_position();
            const [bw, bh] = panel.get_size();
            if (bw > 0 && bh > 0)
                blur.layout(bx, by, bw, bh);
        };

        const positionPicker = () => {
            if (!panel.get_stage() || pickerPositioned)
                return;
            const [, pw] = panel.get_preferred_width(-1);
            const [, ph] = panel.get_preferred_height(pw);
            const mon = Main.layoutManager.monitors.find(m =>
                clickX >= m.x && clickX < m.x + m.width && clickY >= m.y && clickY < m.y + m.height
            ) ?? Main.layoutManager.primaryMonitor;
            const panelH = Main.panel.height || 32;
            let px = Math.round(clickX - pw / 2);
            let py = Math.round(clickY - 24);
            if (mon) {
                px = Math.max(mon.x + 12, Math.min(px, mon.x + mon.width - pw - 12));
                py = Math.max(mon.y + panelH + 10, Math.min(py, mon.y + mon.height - ph - 12));
            }
            pickerPositioned = true;
            panel.set_position(px, py);
            blur.layout(px, py, pw, ph);
        };

        panel.connect('notify::allocation', () => {
            if (!pickerPositioned)
                positionPicker();
            else
                syncPickerBlur();
        });
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            positionPicker();
            return GLib.SOURCE_REMOVE;
        });

        panel.set_pivot_point(0.5, 0.5);
        panel.set({opacity: 0, scale_x: 0.92, scale_y: 0.92});
        panel.ease({
            opacity: 255, scale_x: 1, scale_y: 1, duration: 170,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
            onComplete: syncPickerBlur,
        });

        this._picker = panel;
        this._pickerBlur = blur;
        try {
            this._pickerGrab = Main.pushModal(panel, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._pickerGrab = null;
        }

        let pickerDrag = null;
        panel.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closePicker();
                return Clutter.EVENT_STOP;
            }
            if (pickerDrag) {
                if (t === Clutter.EventType.MOTION) {
                    const [mx, my] = ev.get_coords();
                    const nx = Math.round(pickerDrag.wx + (mx - pickerDrag.sx));
                    const ny = Math.round(pickerDrag.wy + (my - pickerDrag.sy));
                    panel.set_position(nx, ny);
                    global.stage.queue_redraw();
                    return Clutter.EVENT_STOP;
                }
                if (t === Clutter.EventType.BUTTON_RELEASE) {
                    pickerDrag = null;
                    syncPickerBlur();
                    blur._root.visible = true;
                    global.stage.queue_redraw();
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [mx, my] = ev.get_coords();
                const [px, py] = panel.get_transformed_position();
                const [pw, ph] = panel.get_transformed_size();
                const inside = mx >= px && mx <= px + pw && my >= py && my <= py + ph;
                if (!inside) {
                    this._closePicker();
                    return Clutter.EVENT_STOP;
                }
                // Permite arrastar a janela do seletor clicando na área do cabeçalho (fora do botão fechar)
                const [hx, hy] = hdr.get_transformed_position();
                const [hw, hh] = hdr.get_transformed_size();
                const [cx, cy] = closeBtn.get_transformed_position();
                const [cw, ch] = closeBtn.get_transformed_size();
                const inClose = mx >= cx && mx <= cx + cw && my >= cy && my <= cy + ch;
                const inHdr = mx >= hx && mx <= hx + hw && my >= hy && my <= hy + hh;
                if (ev.get_button() === 1 && inHdr && !inClose) {
                    const [wx, wy] = panel.get_position();
                    blur._root.visible = false;
                    pickerDrag = {sx: mx, sy: my, wx, wy};
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _closePicker() {
        if (this._pickerGrab) {
            try { Main.popModal(this._pickerGrab); } catch (_e) {}
            this._pickerGrab = null;
        }
        try { this._pickerBlur?.destroy(); } catch (_e) {}
        this._pickerBlur = null;
        if (this._picker) {
            try { Main.layoutManager.removeChrome(this._picker); } catch (_e) {}
            try { this._picker.destroy(); } catch (_e) {}
            this._picker = null;
        }
    }

    // ── Camada de Widgets no Desktop ──────────────────────────────────────
    _setOverviewHidden(hidden) {
        if (!this._layer || !this._settings.get_boolean('desktop-widgets-enabled'))
            return;
        if (hidden) {
            this._cancelDrag();
            this._layer.ease({
                opacity: 0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._layer && Main.overview.visible)
                        this._layer.visible = false;
                },
            });
        } else {
            this._layer.visible = true;
            this._layer.ease({
                opacity: 255,
                duration: 200,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            this._scheduleRestack();
        }
    }

    _syncEnabled() {
        const on = this._settings.get_boolean('desktop-widgets-enabled');
        if (this._layer)
            this._layer.visible = on && !Main.overview.visible;
    }

    _scheduleRestack() {
        if (this._restackId || this._destroyed)
            return;
        this._restackId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._restackId = 0;
            if (!this._destroyed)
                this._restack();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restack() {
        if (!this._layer || this._layer.get_parent() !== global.window_group)
            return;
        const children = global.window_group.get_children();
        let lastDesktopActor = null;
        for (const ch of children) {
            if (ch === this._layer)
                continue;
            if (isDesktopIconWindow(ch))
                lastDesktopActor = ch;
        }
        try {
            if (lastDesktopActor) {
                global.window_group.set_child_above_sibling(this._layer, lastDesktopActor);
            } else {
                const bg = Main.layoutManager._backgroundGroup;
                if (bg && bg.get_parent() === global.window_group)
                    global.window_group.set_child_above_sibling(this._layer, bg);
                else
                    global.window_group.set_child_at_index(this._layer, 0);
            }
        } catch (_e) { /* ok */ }
    }

    _readList() {
        try {
            const parsed = JSON.parse(this._settings.get_string('desktop-widgets') || '[]');
            return Array.isArray(parsed) ? parsed : [];
        } catch (_e) {
            return [];
        }
    }

    _saveList(list, silent = false) {
        this._ignoreSettings = silent;
        try {
            this._settings.set_string('desktop-widgets', JSON.stringify(list));
        } finally {
            this._ignoreSettings = false;
        }
    }

    addWidget(id, x = null, y = null, compact = false) {
        const list = this._readList();
        const mon = Main.layoutManager.primaryMonitor;
        const w = compact ? 196 : 340;
        const panelH = Main.panel.height || 32;

        let px = x;
        let py = y;
        if (px === null || py === null) {
            const idx = list.length;
            const col = idx % 2;
            const row = Math.floor(idx / 2);
            px = mon ? mon.x + mon.width - 370 - col * 360 : 80 + col * 360;
            py = mon ? mon.y + panelH + 28 + row * 210 : 60 + row * 210;
        }

        if (mon) {
            px = Math.max(mon.x + 12, Math.min(Math.round(px), mon.x + mon.width - w - 12));
            py = Math.max(mon.y + panelH + 10, Math.min(Math.round(py), mon.y + mon.height - 120));
        }

        const existing = list.find(it => it.id === id);
        if (existing) {
            existing.x = px;
            existing.y = py;
            existing.compact = Boolean(compact);
        } else {
            list.push({id, x: px, y: py, compact: Boolean(compact)});
        }

        this._justAddedId = id;
        if (!this._settings.get_boolean('desktop-widgets-enabled'))
            this._settings.set_boolean('desktop-widgets-enabled', true);
        this._saveList(list, false);
    }

    removeWidget(id) {
        const entry = this._items.get(id);
        const commit = () => {
            const list = this._readList().filter(it => it.id !== id);
            this._saveList(list, false);
        };
        if (entry?.wrap && entry.wrap.get_stage()) {
            entry.wrap.set_pivot_point(0.5, 0.5);
            entry.wrap.ease({
                opacity: 0,
                scale_x: 0.78,
                scale_y: 0.78,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: commit,
            });
        } else {
            commit();
        }
    }

    toggleSize(id) {
        const list = this._readList();
        const item = list.find(it => it.id === id);
        if (!item)
            return;
        item.compact = !item.compact;
        this._saveList(list, false);
    }

    _rebuildAll() {
        if (this._destroyed || !this._layer)
            return;
        this._cancelDrag();
        for (const entry of this._items.values()) {
            try { entry.blur?.destroy(); } catch (_e) {}
            try { entry.wrap?.destroy(); } catch (_e) {}
        }
        this._items.clear();

        const sp = this._getSidePanel?.();
        if (!sp?.buildWidgetForDesktop)
            return;

        const list = this._readList();
        const animId = this._justAddedId;
        this._justAddedId = null;

        for (const item of list)
            this._mountWidget(sp, item, item.id === animId);

        this._restack();
    }

    _mountWidget(sp, item, animateEntry = false) {
        const w = item.compact ? 196 : 340;
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-card',
            width: w,
            reactive: true,
        });
        wrap.set_position(Math.round(item.x ?? 80), Math.round(item.y ?? 80));

        this._layer.add_child(wrap);
        const blur = new RoundedBlur(wrap, 18);

        const syncBlur = () => {
            if (!wrap.get_stage())
                return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0)
                blur.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        try {
            sp.buildWidgetForDesktop(item.id, Boolean(item.compact), wrap, {
                onToggleSize: () => this.toggleSize(item.id),
                onRemove: () => this.removeWidget(item.id),
            });
        } catch (e) {
            console.error(`[meny] desktop widget ${item.id}: ${e.message}`);
            wrap.add_child(new St.Label({text: `Widget: ${item.id}`, style_class: 'casa-state'}));
        }

        // Arrastar livremente o widget para qualquer posição no desktop
        wrap.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 1)
                return Clutter.EVENT_PROPAGATE;
            const src = ev.get_source();
            if (src && isInteractive(src, wrap))
                return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = ev.get_coords();
            this._startDrag(item, wrap, blur, sx, sy);
            return Clutter.EVENT_STOP;
        });

        this._items.set(item.id, {wrap, blur, data: item});

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });

        if (animateEntry) {
            wrap.set_pivot_point(0.5, 0.5);
            wrap.set({opacity: 0, scale_x: 0.72, scale_y: 0.72});
            wrap.add_style_class_name('sd-dw-landing');
            wrap.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: 320,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => {
                    syncBlur();
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                        try { wrap.remove_style_class_name('sd-dw-landing'); } catch (_e) {}
                        return GLib.SOURCE_REMOVE;
                    });
                },
            });
        }
    }

    _startDrag(item, wrap, blur, startX, startY) {
        this._cancelDrag();
        const [wx, wy] = wrap.get_position();
        try {
            this._layer.set_child_above_sibling(blur._root, null);
            this._layer.set_child_above_sibling(wrap, blur._root);
        } catch (_e) {}

        // Oculta o blur durante o arraste para evitar rastro de BlurEffect em global.window_group
        blur._root.visible = false;
        wrap.add_style_class_name('sd-dw-dragging');
        global.stage.queue_redraw();

        const capId = global.stage.connect('captured-event', (_s, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.MOTION) {
                const [mx, my] = ev.get_coords();
                let nx = Math.round(wx + (mx - startX));
                let ny = Math.round(wy + (my - startY));
                const mon = Main.layoutManager.primaryMonitor;
                const panelH = Main.panel.height || 32;
                if (mon && ny < mon.y + panelH + 6 && nx >= mon.x && nx <= mon.x + mon.width)
                    ny = mon.y + panelH + 6;
                wrap.set_position(nx, ny);
                global.stage.queue_redraw();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_RELEASE) {
                const [fx, fy] = wrap.get_position();
                const [bw, bh] = wrap.get_size();
                this._cancelDrag();
                if (bw > 0 && bh > 0)
                    blur.layout(fx, fy, bw, bh);
                blur._root.visible = true;
                global.stage.queue_redraw();
                const list = this._readList();
                const found = list.find(it => it.id === item.id);
                if (found) {
                    found.x = Math.round(fx);
                    found.y = Math.round(fy);
                    this._saveList(list, true);
                }
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                wrap.set_position(wx, wy);
                const [bw, bh] = wrap.get_size();
                this._cancelDrag();
                if (bw > 0 && bh > 0)
                    blur.layout(wx, wy, bw, bh);
                blur._root.visible = true;
                global.stage.queue_redraw();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._drag = {wrap, blur, capId};
    }

    _cancelDrag() {
        if (!this._drag)
            return;
        try { global.stage.disconnect(this._drag.capId); } catch (_e) {}
        try { this._drag.wrap?.remove_style_class_name('sd-dw-dragging'); } catch (_e) {}
        if (this._drag.blur?._root) {
            try { this._drag.blur._root.visible = true; } catch (_e) {}
        }
        this._drag = null;
    }

    _startLiveTimer() {
        if (this._liveId)
            return;
        this._liveId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (this._destroyed) {
                this._liveId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._items.size && this._layer?.visible) {
                const sp = this._getSidePanel?.();
                sp?.tickDesktopLive?.();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    destroy() {
        this._destroyed = true;
        this._closePicker();
        this._cancelDrag();
        this._unpatchBackgroundMenus();
        if (this._restackId)
            GLib.source_remove(this._restackId);
        if (this._liveId)
            GLib.source_remove(this._liveId);
        if (this._bgPatchId)
            GLib.source_remove(this._bgPatchId);
        this._restackId = this._liveId = this._bgPatchId = 0;
        try { global.stage.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_group.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager._backgroundGroup?.disconnectObject(this); } catch (_e) {}
        try { this._settings.disconnectObject(this); } catch (_e) {}
        for (const entry of this._items.values()) {
            try { entry.blur?.destroy(); } catch (_e) {}
            try { entry.wrap?.destroy(); } catch (_e) {}
        }
        this._items.clear();
        try { this._layer?.destroy(); } catch (_e) {}
        this._layer = null;
    }
}
