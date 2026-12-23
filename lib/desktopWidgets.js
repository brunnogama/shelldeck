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
    // Estudo & Trabalho
    ['timetracker', 'Tempo / Projetos',   'Estudo & Trabalho', 'Tempo por projeto/matéria',    'preferences-system-time-symbolic',          '#64d2ff'],
    ['flashcards',  'Flashcards',         'Estudo & Trabalho', 'Revisão rápida de estudo',     'accessories-dictionary-symbolic',           '#bf5af2'],
    ['focussounds', 'Sons de Foco',       'Estudo & Trabalho', 'Chuva, ruído marrom e oceano', 'audio-headphones-symbolic',                 '#30d158'],
    ['deadlines',   'Prazos e Provas',    'Estudo & Trabalho', 'Contagem regressiva de datas', 'appointment-soon-symbolic',                 '#ff453a'],
    ['gitdev',      'Git / Dev',          'Estudo & Trabalho', 'Branches e commits locais',    'emblem-system-symbolic',                    '#ff9f0a'],
    ['supabase',    'Supabase',           'Estudo & Trabalho', 'Status seguro via Keyring',    'network-server-symbolic',                   '#30d158'],
    ['shortcuts',   'Atalhos por Perfil', 'Estudo & Trabalho', 'Pastas e links da área',       'starred-symbolic',                          '#ffd60a'],
    ['snippets',    'Snippets',           'Estudo & Trabalho', 'Comandos em 1 clique',         'utilities-terminal-symbolic',               '#78aeed'],
    ['health',      'Pausa 20-20-20',     'Estudo & Trabalho', 'Água e descanso visual',       'emblem-favorite-symbolic',                  '#ff375f'],
    ['pomodoro',    'Pomodoro',           'Estudo & Trabalho', 'Foco 5/15/25/50 min',          'alarm-symbolic',                            '#ff453a'],
    // Produtividade
    ['tarefas',     'Tarefas (To-Do)',    'Produtividade',     'Pessoal · Estudo · Trabalho',  'checkbox-checked-symbolic',                 '#30d158'],
    ['notas',       'Notas rápidas',      'Produtividade',     'Bloco de notas por perfil',    'document-edit-symbolic',                    '#ffd60a'],
    ['agenda',      'Agenda',             'Produtividade',     'Compromissos dos próximos 7d', 'x-office-calendar-symbolic',                '#ff9f0a'],
    ['clima',       'Clima',              'Produtividade',     'Cidade, bairro e previsão',    'weather-few-clouds-symbolic',               '#ffd60a'],
    ['mail',        'E-mail',             'Produtividade',     'Mensagens recentes',           'mail-unread-symbolic',                      '#64d2ff'],
    ['downloads',   'Downloads',          'Produtividade',     'Arraste arquivos para apps',   'folder-download-symbolic',                  '#64d2ff'],
    ['clipboard',   'Transferência',      'Produtividade',     'Histórico de cópias',          'edit-paste-symbolic',                       '#78aeed'],
    ['whatsapp',    'WhatsApp',           'Produtividade',     'Acesso rápido',                'chat-symbolic',                             '#30d158'],
    // Sistema & Controle
    ['monitor',     'Monitor do sistema', 'Sistema',           'CPU, RAM e temperatura',       'utilities-system-monitor-symbolic',         '#64d2ff'],
    ['rede',        'Internet ao vivo',   'Sistema',           'Gráfico download / upload',    'network-transmit-receive-symbolic',         '#30d158'],
    ['discos',      'Discos',             'Sistema',           'Espaço livre em barras',       'drive-harddisk-symbolic',                   '#ffd60a'],
    ['containers',  'Containers',         'Sistema',           'Podman e Docker',              'application-x-executable-symbolic',         '#bf5af2'],
    ['media',       'Som e mídia',        'Sistema',           'Volume e reprodução',          'audio-speakers-symbolic',                   '#ff375f'],
    ['casa',        'Casa (HA)',          'Sistema',           'Luzes e sensores',             'user-home-symbolic',                        '#ff9f0a'],
    ['controle',    'Acesso rápido',      'Sistema',           'DND, Luz Noturna e Cafeína',   'preferences-system-symbolic',               '#64d2ff'],
    ['energia',     'Energia',            'Sistema',           'Perfis de bateria',            'power-profile-balanced-symbolic',           '#30d158'],
    ['monitores',   'Monitor externo',    'Sistema',           'DDC/CI, brilho e HDMI',        'video-display-symbolic',                    '#ffd60a'],
    ['ultrawide',   'Ultrawide 21:9',     'Sistema',           'Layouts de janela',            'video-joined-displays-symbolic',            '#78aeed'],
    ['bluetooth',   'Bluetooth',          'Sistema',           'Dispositivos rápidos',         'bluetooth-active-symbolic',                 '#64d2ff'],
    ['celular',     'Celular',            'Sistema',           'Espelhamento e Taildrop',      'phone-symbolic',                            '#bf5af2'],
    ['reuniao',     'Reunião',            'Sistema',           'Mic e câmera',                 'audio-input-microphone-symbolic',           '#ff453a'],
    ['vpndns',      'VPN e DNS',          'Sistema',           'Conexões e DNS',               'network-vpn-symbolic',                      '#bf5af2'],
    ['avisos',      'Notificações',       'Sistema',           'Central de avisos',            'preferences-system-notifications-symbolic', '#ff9f0a'],
    ['session',     'Sessão',             'Sistema',           'Bloquear e energia',           'system-shutdown-symbolic',                  '#ff453a'],
];

const PICKER_CATS = ['Todos', 'Estudo & Trabalho', 'Produtividade', 'Sistema'];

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
        this._entryGrab = null;
        this._entryCapId = 0;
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
        global.display.connectObject(
            'restacked', () => { this._restack(); this._scheduleRestack(); },
            'notify::focus-window', () => { this._restack(); this._scheduleRestack(); },
            this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._unfocusEntry();
                this._syncWorkspaceVisibility();
                this._restack();
                this._scheduleRestack();
            },
            this);
        global.window_group.connectObject(
            'child-added', () => this._scheduleRestack(),
            'child-removed', () => this._scheduleRestack(),
            this);
        Main.overview.connectObject(
            'showing', () => {
                this._closePicker();
                this._unfocusEntry();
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

    _activeWs() {
        return global.workspace_manager.get_active_workspace_index();
    }

    _itemKey(id, ws) {
        return `${ws ?? 0}:${id}`;
    }

    _syncWorkspaceVisibility() {
        const curWs = this._activeWs();
        for (const entry of this._items.values()) {
            const vis = entry.ws === curWs;
            entry.wrap.visible = vis;
            entry.blur._root.visible = vis;
            if (vis)
                entry.syncBlur?.();
        }
        global.stage.queue_redraw();
    }

    // Encontra o primeiro espaço livre a partir do canto superior esquerdo na workspace atual
    _findFreeSpotTopLeft(ws, compact = false) {
        const mon = Main.layoutManager.primaryMonitor;
        const panelH = Main.panel.height || 32;
        const w = compact ? 196 : 340;
        const h = 210;
        const padX = 24;
        const padY = 20;
        const stepX = 360;
        const stepY = 224;
        const startX = (mon?.x ?? 0) + padX;
        const startY = (mon?.y ?? 0) + panelH + padY;
        const maxX = (mon ? mon.x + mon.width : 1920) - w - padX;
        const maxY = (mon ? mon.y + mon.height : 1080) - 140;

        // Retângulos ocupados pelos widgets da workspace atual (e também evita cobrir a janela do picker)
        const occupied = [];
        for (const entry of this._items.values()) {
            if (entry.ws !== ws)
                continue;
            const [ex, ey] = entry.wrap.get_position();
            const [ew, eh] = entry.wrap.get_size();
            occupied.push({x: ex, y: ey, w: Math.max(ew, 180), h: Math.max(eh, 140)});
        }
        if (this._picker?.get_stage()) {
            const [px, py] = this._picker.get_position();
            const [pw, ph] = this._picker.get_size();
            occupied.push({x: px, y: py, w: pw, h: ph});
        }

        const overlaps = (x, y) => occupied.some(o =>
            x < o.x + o.w + 14 && x + w + 14 > o.x &&
            y < o.y + o.h + 14 && y + h + 14 > o.y
        );

        for (let y = startY; y <= maxY; y += stepY) {
            for (let x = startX; x <= maxX; x += stepX) {
                if (!overlaps(x, y))
                    return {x, y};
            }
        }
        // Fallback: cascata suave no canto superior esquerdo
        const n = occupied.length;
        return {
            x: Math.min(maxX, startX + (n % 4) * 32),
            y: Math.min(maxY, startY + (n % 4) * 32),
        };
    }

    // ── Seletor flutuante "+ Widgets" (gnome-blur, com categorias) ────────
    openWidgetPicker(clickX, clickY) {
        this._closePicker();
        const curWs = this._activeWs();
        const activeIds = new Set(
            this._readList()
                .filter(it => (it.workspace ?? 0) === curWs)
                .map(it => it.id)
        );

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker',
            reactive: true,
        });

        const hdr = new St.BoxLayout({style_class: 'sd-sp-card-hdr', x_expand: true, reactive: true});
        const hdrIcon = new St.Bin({
            style_class: 'sd-dw-picker-badge',
            child: new St.Icon({icon_name: 'view-grid-symbolic', icon_size: 16, style: 'color: #64d2ff;'}),
        });
        hdr.add_child(hdrIcon);
        const hdrCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        hdrCol.add_child(new St.Label({text: 'Galeria de Widgets', style_class: 'sd-dock-pop-title'}));
        hdrCol.add_child(new St.Label({
            text: `Área de trabalho ${curWs + 1} · Clique para adicionar`,
            style_class: 'agenda-when',
        }));
        hdr.add_child(hdrCol);
        const closeBtn = new St.Button({
            style_class: 'button sd-sp-resize-btn',
            can_focus: true,
            width: 28,
            height: 28,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this._closePicker());
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        // Barra de categorias
        let activeCat = 'Todos';
        const catRow = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        const catBtns = new Map();

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 390px;',
        });
        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker-grid',
            x_expand: true,
        });

        const renderGrid = () => {
            grid.destroy_all_children();
            const filtered = activeCat === 'Todos'
                ? PICKER_WIDGETS
                : PICKER_WIDGETS.filter(w => w[2] === activeCat);

            for (let i = 0; i < filtered.length; i += 2) {
                const row = new St.BoxLayout({style_class: 'sd-sp-pair', x_expand: true});
                for (const [id, title, _cat, desc, icon, color] of filtered.slice(i, i + 2)) {
                    let isOn = activeIds.has(id);
                    const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                    const iconWrap = new St.Bin({
                        style_class: 'sd-dw-tile-icon',
                        y_align: Clutter.ActorAlign.CENTER,
                        child: new St.Icon({icon_name: icon, icon_size: 16, style: `color: ${color};`}),
                    });
                    inner.add_child(iconWrap);
                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                    const lbl = new St.Label({text: title, style_class: 'agenda-title'});
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    const sub = new St.Label({text: desc, style_class: 'agenda-when'});
                    sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    col.add_child(lbl);
                    col.add_child(sub);
                    inner.add_child(col);

                    const checkIcon = new St.Icon({
                        icon_name: 'object-select-symbolic',
                        icon_size: 14,
                        style: 'color: #30d158;',
                        y_align: Clutter.ActorAlign.CENTER,
                        visible: isOn,
                    });
                    inner.add_child(checkIcon);

                    const btn = new St.Button({
                        style_class: `button sd-sp-tile sd-dw-picker-tile${isOn ? ' sd-sp-tile-on' : ''}`,
                        can_focus: true,
                        x_expand: true,
                        child: inner,
                    });
                    btn.connect('clicked', () => {
                        if (isOn) {
                            isOn = false;
                            activeIds.delete(id);
                            btn.remove_style_class_name('sd-sp-tile-on');
                            checkIcon.visible = false;
                            this.removeWidget(id, curWs);
                        } else {
                            isOn = true;
                            activeIds.add(id);
                            btn.add_style_class_name('sd-sp-tile-on');
                            checkIcon.visible = true;
                            const spot = this._findFreeSpotTopLeft(curWs, false);
                            this.addWidget(id, spot.x, spot.y, false, curWs);
                        }
                    });
                    row.add_child(btn);
                }
                grid.add_child(row);
            }
        };

        for (const cat of PICKER_CATS) {
            const b = new St.Button({
                label: cat === 'Estudo & Trabalho' ? 'Estudo/Trab.' : cat,
                style_class: `button casa-pill${cat === activeCat ? ' casa-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                activeCat = cat;
                for (const [k, btn] of catBtns) {
                    if (k === activeCat) btn.add_style_class_name('casa-pill-on');
                    else btn.remove_style_class_name('casa-pill-on');
                }
                renderGrid();
            });
            catBtns.set(cat, b);
            catRow.add_child(b);
        }
        panel.add_child(catRow);
        renderGrid();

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

    // Mantém a camada de widgets SEMPRE abaixo de TODAS as janelas normais (e acima do wallpaper / Adw-DING)
    _restack() {
        if (!this._layer || this._layer.get_parent() !== global.window_group)
            return;
        const children = global.window_group.get_children();
        let lastDesktopActor = null;
        let firstNormalWin = null;
        for (const ch of children) {
            if (ch === this._layer)
                continue;
            if (isDesktopIconWindow(ch)) {
                lastDesktopActor = ch;
            } else if (!firstNormalWin && ch.meta_window) {
                firstNormalWin = ch;
            }
        }
        try {
            if (firstNormalWin) {
                global.window_group.set_child_below_sibling(this._layer, firstNormalWin);
            } else if (lastDesktopActor) {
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

    addWidget(id, x = null, y = null, compact = false, workspace = null) {
        const ws = workspace ?? this._activeWs();
        const list = this._readList();
        const mon = Main.layoutManager.primaryMonitor;
        const w = compact ? 196 : 340;
        const panelH = Main.panel.height || 32;

        let px = x;
        let py = y;
        if (px === null || py === null) {
            const spot = this._findFreeSpotTopLeft(ws, compact);
            px = spot.x;
            py = spot.y;
        }

        if (mon) {
            px = Math.max(mon.x + 12, Math.min(Math.round(px), mon.x + mon.width - w - 12));
            py = Math.max(mon.y + panelH + 10, Math.min(Math.round(py), mon.y + mon.height - 120));
        }

        const existing = list.find(it => it.id === id && (it.workspace ?? 0) === ws);
        if (existing) {
            existing.x = px;
            existing.y = py;
            existing.compact = Boolean(compact);
            existing.workspace = ws;
        } else {
            list.push({id, x: px, y: py, compact: Boolean(compact), workspace: ws});
        }

        this._justAddedKey = this._itemKey(id, ws);
        if (!this._settings.get_boolean('desktop-widgets-enabled'))
            this._settings.set_boolean('desktop-widgets-enabled', true);
        this._saveList(list, false);
    }

    removeWidget(id, workspace = null) {
        const ws = workspace ?? this._activeWs();
        const key = this._itemKey(id, ws);
        const entry = this._items.get(key);
        const commit = () => {
            const list = this._readList().filter(it => !(it.id === id && (it.workspace ?? 0) === ws));
            this._saveList(list, false);
        };
        if (entry?.wrap && entry.wrap.get_stage() && entry.wrap.visible) {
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

    toggleSize(id, workspace = null) {
        const ws = workspace ?? this._activeWs();
        const list = this._readList();
        const item = list.find(it => it.id === id && (it.workspace ?? 0) === ws);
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
        const animKey = this._justAddedKey;
        this._justAddedKey = null;

        for (const item of list) {
            const ws = item.workspace ?? 0;
            this._mountWidget(sp, item, ws, this._itemKey(item.id, ws) === animKey);
        }

        this._syncWorkspaceVisibility();
        this._restack();
    }

    _mountWidget(sp, item, ws, animateEntry = false) {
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
            if (!wrap.get_stage() || !wrap.visible)
                return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0)
                blur.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        try {
            sp.buildWidgetForDesktop(item.id, Boolean(item.compact), wrap, {
                workspace: ws,
                onToggleSize: () => this.toggleSize(item.id, ws),
                onRemove: () => this.removeWidget(item.id, ws),
                onFocusEntry: entry => this._focusEntry(wrap, entry),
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
            this._startDrag(item, ws, wrap, blur, sx, sy);
            return Clutter.EVENT_STOP;
        });

        const key = this._itemKey(item.id, ws);
        const vis = ws === this._activeWs();
        wrap.visible = vis;
        blur._root.visible = vis;
        this._items.set(key, {wrap, blur, data: item, ws, syncBlur});

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });

        if (animateEntry && vis) {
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

    // Captura teclado temporariamente para digitar dentro de St.Entry nos Widgets do Desktop (Wayland)
    _focusEntry(wrap, entry) {
        if (!wrap?.get_stage() || !entry?.get_stage())
            return;
        if (this._entryWrap === wrap && this._entryGrab) {
            entry.grab_key_focus();
            global.stage.set_key_focus(entry.clutter_text);
            return;
        }
        this._unfocusEntry();
        try {
            this._entryGrab = Main.pushModal(wrap, {actionMode: Shell.ActionMode.NORMAL});
            this._entryWrap = wrap;
            this._entryCapId = wrap.connect('captured-event', (_a, ev) => {
                const t = ev.type();
                if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                    this._unfocusEntry();
                    return Clutter.EVENT_STOP;
                }
                if (t === Clutter.EventType.BUTTON_PRESS) {
                    const [mx, my] = ev.get_coords();
                    const [wx, wy] = wrap.get_transformed_position();
                    const [ww, wh] = wrap.get_transformed_size();
                    const inside = mx >= wx && mx <= wx + ww && my >= wy && my <= wy + wh;
                    if (!inside) {
                        this._unfocusEntry();
                        return Clutter.EVENT_PROPAGATE;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            });
        } catch (_e) {
            this._entryGrab = null;
        }
        entry.grab_key_focus();
        global.stage.set_key_focus(entry.clutter_text);
    }

    _unfocusEntry() {
        if (this._entryCapId && this._entryWrap) {
            try { this._entryWrap.disconnect(this._entryCapId); } catch (_e) {}
        }
        this._entryCapId = 0;
        this._entryWrap = null;
        if (this._entryGrab) {
            try { Main.popModal(this._entryGrab); } catch (_e) {}
            this._entryGrab = null;
        }
    }

    _startDrag(item, ws, wrap, blur, startX, startY) {
        this._unfocusEntry();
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
                const found = list.find(it => it.id === item.id && (it.workspace ?? 0) === ws);
                if (found) {
                    found.x = Math.round(fx);
                    found.y = Math.round(fy);
                    found.workspace = ws;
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
        this._unfocusEntry();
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
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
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
