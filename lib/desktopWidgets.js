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
import {fuzzyMatch} from './fuzzySearch.js';
import {getMotionTokens} from './motion.js';

const PICKER_WIDGETS = [
    // Ecossistema Mobile (Google Pixel, Samsung Galaxy e Android)
    ['galaxyhub',   'Ecossistema Hub',    'Ecossistema',       'Baterias Celular, Buds, Watch + Foco', 'starred-symbolic',                          '#64d2ff'],
    ['galaxys26',   'Smartphone',         'Ecossistema',       'Desktop, Webcam 4K, Notas e Fotos',      'phone-symbolic',                            '#64d2ff'],
    ['galaxybuds',  'Fones Buds',         'Ecossistema',       'ANC, Transparência, EQ e Auto-Switch',   'audio-headphones-symbolic',                 '#bf5af2'],
    ['galaxywatch', 'Smartwatch',         'Ecossistema',       'Passos, BPM, Sono e Proximidade',        'alarm-symbolic',                            '#30d158'],
    ['fotos',       'Fotos / Memórias',   'Ecossistema',       'Porta-retratos com recentes e Neste dia',  'image-x-generic-symbolic',                  '#ff9f0a'],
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
    ['landrop',     'Transferência LAN',  'Produtividade',     'Enviar arquivos entre PCs Fedora', 'send-to-symbolic',                        '#0a84ff'],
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
    ['reuniao',     'Reunião',            'Sistema',           'Mic e câmera',                 'audio-input-microphone-symbolic',           '#ff453a'],
    ['vpndns',      'VPN e DNS',          'Sistema',           'Conexões e DNS',               'network-vpn-symbolic',                      '#bf5af2'],
    ['avisos',      'Notificações',       'Sistema',           'Central de avisos',            'preferences-system-notifications-symbolic', '#ff9f0a'],
    ['session',     'Sessão',             'Sistema',           'Bloquear e energia',           'system-shutdown-symbolic',                  '#ff453a'],
];

const PICKER_CATS = ['Todos', 'Ecossistema', 'Estudo & Trabalho', 'Produtividade', 'Sistema'];

const GRID_STEP = 24;
const SIZE_CYCLE = ['sm', 'md', 'lg', 'banner'];
const WIDGET_SIZES = {
    sm:     {w: 204, compact: true,  cls: 'sd-dw-sm'},
    md:     {w: 340, compact: false, cls: 'sd-dw-md'},
    lg:     {w: 404, compact: false, cls: 'sd-dw-lg'},
    banner: {w: 468, compact: true,  cls: 'sd-dw-banner'},
};

function resolveWidgetSize(item) {
    if (item?.size && WIDGET_SIZES[item.size])
        return item.size;
    return item?.compact ? 'sm' : 'md';
}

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
        this._layer._sdRole = 'desktop-widgets';
        global.window_group.add_child(this._layer);
        this._restack();

        global.stage.connectObject('notify::size', () => {
            this._layer?.set_size(global.stage.width, global.stage.height);
        }, this);
        global.display.connectObject(
            'restacked', () => this._restack(),
            'notify::focus-window', () => this._restack(),
            this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._unfocusEntry();
                this._syncWorkspaceVisibility();
                this._restack();
            },
            'workspace-removed', (_wm, removedIdx) => this._onWorkspaceRemoved(removedIdx),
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
                if (this._ignoreSettings)
                    return;
                // Sincroniza edições externas das Preferências com o slot do monitor atual
                if (this._settings.get_boolean('desktop-widgets-per-monitor')) {
                    try {
                        const list = JSON.parse(this._settings.get_string('desktop-widgets') || '[]');
                        if (Array.isArray(list)) {
                            let map = {};
                            try {
                                const prev = JSON.parse(this._settings.get_string('desktop-widgets-monitor-layouts') || '{}');
                                if (prev && typeof prev === 'object')
                                    map = prev;
                            } catch (_e) {}
                            map[this._monitorLayoutKey()] = list;
                            this._ignoreSettings = true;
                            try {
                                this._settings.set_string('desktop-widgets-monitor-layouts', JSON.stringify(map));
                            } finally {
                                this._ignoreSettings = false;
                            }
                        }
                    } catch (_e) {}
                }
                this._rebuildAll();
            },
            'changed::desktop-widgets-monitor-layouts', () => {
                if (!this._ignoreSettings && this._settings.get_boolean('desktop-widgets-per-monitor'))
                    this._rebuildAll();
            },
            'changed::desktop-widgets-per-monitor', () => this._rebuildAll(),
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
        const w = compact ? WIDGET_SIZES.sm.w : WIDGET_SIZES.md.w;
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

        const hdr = new St.BoxLayout({style_class: 'sd-dw-picker-hdr', x_expand: true, reactive: true});
        const hdrIcon = new St.Bin({
            style_class: 'sd-dw-picker-badge',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'view-grid-symbolic', icon_size: 18, style: 'color: #64d2ff;'}),
        });
        hdr.add_child(hdrIcon);
        const hdrCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker-col',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdrCol.add_child(new St.Label({text: 'Galeria de Widgets', style_class: 'sd-dw-picker-title'}));
        const subHdrLbl = new St.Label({
            text: `Área de trabalho ${curWs + 1} · ${activeIds.size} ativo${activeIds.size === 1 ? '' : 's'}`,
            style_class: 'sd-dw-picker-sub',
        });
        hdrCol.add_child(subHdrLbl);
        hdr.add_child(hdrCol);
        const closeBtn = new St.Button({
            style_class: 'button sd-card-ico-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fechar galeria',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this._closePicker(true));
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        // Campo de busca instantânea
        const searchEntry = new St.Entry({
            hint_text: 'Buscar widget (ex.: clima, som, tarefas, supabase)…',
            style_class: 'sd-dw-search',
            x_expand: true,
            can_focus: true,
            reactive: true,
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', icon_size: 15, style_class: 'sd-dw-search-icon'}),
        });
        searchEntry.clutter_text.editable = true;
        panel.add_child(searchEntry);

        // Barra segmentada de categorias (larguras iguais)
        let activeCat = 'Todos';
        const catRow = new St.BoxLayout({style_class: 'sd-dw-cat-bar', x_expand: true});
        catRow.layout_manager.homogeneous = true;
        const catBtns = new Map();

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 410px;',
        });
        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dw-picker-grid',
            x_expand: true,
        });

        // Rodapé com contagem e ação rápida "Limpar área"
        const footer = new St.BoxLayout({style_class: 'sd-dw-picker-footer', x_expand: true});
        const footerHint = new St.Label({
            text: 'Arraste os widgets no desktop para reposicionar',
            style_class: 'sd-dw-picker-sub',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const clearWsBtn = new St.Button({
            label: 'Limpar esta área',
            style_class: 'button sd-dw-clear-btn',
            can_focus: true,
            visible: activeIds.size > 0,
        });
        footer.add_child(footerHint);
        footer.add_child(clearWsBtn);

        const syncHeaderMeta = () => {
            const n = activeIds.size;
            subHdrLbl.text = `Área de trabalho ${curWs + 1} · ${n} ${n === 1 ? 'widget ativo' : 'widgets ativos'}`;
            clearWsBtn.visible = n > 0;
        };

        const hexAlpha = (hex, a) => {
            const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
            if (!m) return `rgba(255, 255, 255, ${a})`;
            return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${a})`;
        };

        const renderGrid = () => {
            grid.destroy_all_children();
            const q = searchEntry.get_text().trim();
            const fuzzy = this._settings?.get_boolean('fuzzy-search-enabled') ?? true;
            const filtered = PICKER_WIDGETS.filter(w => {
                if (activeCat !== 'Todos' && w[2] !== activeCat)
                    return false;
                if (!q)
                    return true;
                return fuzzyMatch(`${w[1]} ${w[3]} ${w[2]}`, q, fuzzy);
            });

            if (!filtered.length) {
                grid.add_child(new St.Label({
                    text: 'Nenhum widget encontrado para essa busca.',
                    style_class: 'casa-state',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                return;
            }

            for (let i = 0; i < filtered.length; i += 2) {
                const row = new St.BoxLayout({style_class: 'sd-dw-picker-row', x_expand: true});
                row.layout_manager.homogeneous = true;
                const slice = filtered.slice(i, i + 2);
                for (const [id, title, _cat, desc, icon, color] of slice) {
                    let isOn = activeIds.has(id);
                    const inner = new St.BoxLayout({style_class: 'sd-dw-tile-inner', x_expand: true});
                    const iconWrap = new St.Bin({
                        style_class: 'sd-dw-tile-icon',
                        style: `background-color: ${hexAlpha(color, 0.16)}; border: 1px solid ${hexAlpha(color, 0.30)};`,
                        y_align: Clutter.ActorAlign.CENTER,
                        child: new St.Icon({icon_name: icon, icon_size: 16, style: `color: ${color};`}),
                    });
                    inner.add_child(iconWrap);
                    const col = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: 'sd-dw-picker-col',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    const lbl = new St.Label({text: title, style_class: 'sd-dw-tile-title'});
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    const sub = new St.Label({text: desc, style_class: 'sd-dw-tile-desc'});
                    sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    col.add_child(lbl);
                    col.add_child(sub);
                    inner.add_child(col);

                    const badge = new St.Bin({
                        style_class: 'sd-dw-tile-check',
                        y_align: Clutter.ActorAlign.CENTER,
                        visible: isOn,
                        child: new St.Icon({icon_name: 'object-select-symbolic', icon_size: 12, style: 'color: #30d158;'}),
                    });
                    inner.add_child(badge);

                    const btn = new St.Button({
                        style_class: `button sd-dw-picker-tile${isOn ? ' sd-dw-picker-tile-on' : ''}`,
                        can_focus: true,
                        x_expand: true,
                        x_align: Clutter.ActorAlign.FILL,
                        child: inner,
                    });
                    btn.connect('clicked', () => {
                        if (isOn) {
                            isOn = false;
                            activeIds.delete(id);
                            btn.remove_style_class_name('sd-dw-picker-tile-on');
                            badge.visible = false;
                            this.removeWidget(id, curWs);
                        } else {
                            isOn = true;
                            activeIds.add(id);
                            btn.add_style_class_name('sd-dw-picker-tile-on');
                            badge.visible = true;
                            const spot = this._findFreeSpotTopLeft(curWs, false);
                            this.addWidget(id, spot.x, spot.y, false, curWs);
                        }
                        syncHeaderMeta();
                    });
                    row.add_child(btn);
                }
                // Se a última linha tiver apenas 1 item, preenche a 2ª coluna com espaçador invisível para manter alinhamento 50/50
                if (slice.length === 1)
                    row.add_child(new St.Widget({x_expand: true, reactive: false}));
                grid.add_child(row);
            }
        };

        searchEntry.clutter_text.connect('text-changed', () => renderGrid());
        clearWsBtn.connect('clicked', () => {
            const remaining = this._readList().filter(it => (it.workspace ?? 0) !== curWs);
            activeIds.clear();
            this._saveList(remaining, false);
            syncHeaderMeta();
            renderGrid();
        });

        for (const cat of PICKER_CATS) {
            const b = new St.Button({
                label: cat === 'Estudo & Trabalho' ? 'Estudo & Trab.' : cat,
                style_class: `button sd-dw-cat-btn${cat === activeCat ? ' sd-dw-cat-btn-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                activeCat = cat;
                for (const [k, btn] of catBtns) {
                    if (k === activeCat) btn.add_style_class_name('sd-dw-cat-btn-on');
                    else btn.remove_style_class_name('sd-dw-cat-btn-on');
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
        panel.add_child(footer);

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
                this._closePicker(true);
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
                    this._closePicker(true);
                    return Clutter.EVENT_STOP;
                }
                // Permite arrastar a janela do seletor clicando na área do cabeçalho (fora do botão fechar)
                const [hx, hy] = hdr.get_transformed_position();
                const [hw, hh] = hdr.get_transformed_size();
                const [cx, cy] = closeBtn.get_transformed_position();
                const [cw, ch] = closeBtn.get_transformed_size();
                const inClose = mx >= cx - 4 && mx <= cx + cw + 4 && my >= cy - 4 && my <= cy + ch + 4;
                const inHdr = mx >= hx && mx <= hx + hw && my >= hy && my <= hy + hh;
                if (ev.get_button() === 1 && inClose) {
                    this._closePicker(true);
                    return Clutter.EVENT_STOP;
                }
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

    _closePicker(animate = false) {
        if (this._pickerGrab) {
            try { Main.popModal(this._pickerGrab); } catch (_e) {}
            this._pickerGrab = null;
        }
        const panel = this._picker;
        const blur = this._pickerBlur;
        this._picker = null;
        this._pickerBlur = null;
        if (!panel) {
            try { blur?.destroy(); } catch (_e) {}
            return;
        }
        if (animate && panel.get_stage()) {
            panel.reactive = false;
            try { blur?._root?.ease({opacity: 0, duration: 130, mode: Clutter.AnimationMode.EASE_IN_QUAD}); } catch (_e) {}
            panel.set_pivot_point(0.5, 0.5);
            let cleaned = false;
            const finish = () => {
                if (cleaned) return;
                cleaned = true;
                try { blur?.destroy(); } catch (_e) {}
                try { Main.layoutManager.removeChrome(panel); } catch (_e) {}
                try { panel.destroy(); } catch (_e) {}
            };
            panel.ease({
                opacity: 0,
                scale_x: 0.90,
                scale_y: 0.90,
                translation_y: 8,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onStopped: finish,
            });
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
                finish();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        try { blur?.destroy(); } catch (_e) {}
        try { Main.layoutManager.removeChrome(panel); } catch (_e) {}
        try { panel.destroy(); } catch (_e) {}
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

    // Mantém a camada de widgets SEMPRE acima do relógio/recorte e abaixo de TODAS as janelas normais
    _restack() {
        if (this._restacking || !this._layer || this._layer.get_parent() !== global.window_group)
            return;
        const children = global.window_group.get_children();
        let lastDesktopActor = null;
        let clockLayer = null;
        let firstNormalWin = null;
        for (const ch of children) {
            if (ch === this._layer)
                continue;
            if (ch._sdRole === 'desktop-clock') {
                clockLayer = ch;
            } else if (isDesktopIconWindow(ch)) {
                lastDesktopActor = ch;
            } else if (!firstNormalWin && ch.meta_window) {
                firstNormalWin = ch;
            }
        }
        const myIdx = children.indexOf(this._layer);
        const firstWinIdx = firstNormalWin ? children.indexOf(firstNormalWin) : -1;
        this._restacking = true;
        try {
            if (firstNormalWin) {
                if (myIdx > firstWinIdx || (clockLayer && myIdx < children.indexOf(clockLayer)))
                    global.window_group.set_child_below_sibling(this._layer, firstNormalWin);
            } else if (clockLayer) {
                if (myIdx !== children.indexOf(clockLayer) + 1)
                    global.window_group.set_child_above_sibling(this._layer, clockLayer);
            } else if (lastDesktopActor) {
                if (myIdx !== children.indexOf(lastDesktopActor) + 1)
                    global.window_group.set_child_above_sibling(this._layer, lastDesktopActor);
            } else {
                const bg = Main.layoutManager._backgroundGroup;
                if (bg && bg.get_parent() === global.window_group) {
                    if (myIdx !== children.indexOf(bg) + 1)
                        global.window_group.set_child_above_sibling(this._layer, bg);
                } else if (myIdx !== 0) {
                    global.window_group.set_child_at_index(this._layer, 0);
                }
            }
        } catch (_e) { /* ok */ } finally {
            this._restacking = false;
        }
    }

    _onWorkspaceRemoved(removedIdx) {
        if (this._destroyed)
            return;
        const maxWs = Math.max(0, global.workspace_manager.n_workspaces - 1);
        const list = this._readList();
        let changed = false;
        const seen = new Set();
        const next = [];
        for (const it of list) {
            let ws = Number.isInteger(it.workspace) ? it.workspace : 0;
            if (ws === removedIdx) {
                // Remove widgets pertencentes ao workspace excluído em vez de misturá-los ao seguinte
                changed = true;
                continue;
            }
            if (ws > removedIdx) {
                ws -= 1;
                changed = true;
            }
            if (ws > maxWs) {
                ws = maxWs;
                changed = true;
            }
            const k = this._itemKey(it.id, ws);
            if (seen.has(k)) {
                changed = true;
                continue;
            }
            seen.add(k);
            next.push({...it, workspace: ws});
        }
        // Remapeia perfis de Tarefas/Notas por workspace (descarta o removido e desloca os seguintes)
        try {
            const raw = this._settings.get_string('workspace-profiles') || '{}';
            const map = JSON.parse(raw);
            if (map && typeof map === 'object') {
                const remapped = {};
                let profChanged = false;
                for (const [k, v] of Object.entries(map)) {
                    const idx = Number.parseInt(k, 10);
                    if (!Number.isInteger(idx) || idx < 0)
                        continue;
                    if (idx === removedIdx) {
                        profChanged = true;
                        continue;
                    }
                    const nextIdx = idx > removedIdx ? idx - 1 : idx;
                    if (nextIdx !== idx)
                        profChanged = true;
                    remapped[String(nextIdx)] = v;
                }
                if (profChanged)
                    this._settings.set_string('workspace-profiles', JSON.stringify(remapped));
            }
        } catch (_e) {}
        if (changed)
            this._saveList(next, false);
        else
            this._syncWorkspaceVisibility();
    }

    _monitorLayoutKey() {
        const mon = Main.layoutManager.primaryMonitor;
        const n = Main.layoutManager.monitors?.length || 1;
        if (!mon)
            return `default-${n}`;
        return `${mon.width}x${mon.height}-m${n}`;
    }

    _readList() {
        try {
            let parsed = null;
            if (this._settings.get_boolean('desktop-widgets-per-monitor')) {
                const map = JSON.parse(this._settings.get_string('desktop-widgets-monitor-layouts') || '{}');
                const key = this._monitorLayoutKey();
                if (map && typeof map === 'object' && Array.isArray(map[key]))
                    parsed = map[key];
            }
            if (!Array.isArray(parsed))
                parsed = JSON.parse(this._settings.get_string('desktop-widgets') || '[]');
            if (!Array.isArray(parsed))
                return [];
            const validIds = new Set(PICKER_WIDGETS.map(w => w[0]));
            const filtered = parsed.filter(it => it && typeof it === 'object' && typeof it.id === 'string' && validIds.has(it.id.trim()));
            if (filtered.length !== parsed.length)
                this._saveList(filtered, true);
            return filtered;
        } catch (_e) {
            return [];
        }
    }

    _saveList(list, silent = false) {
        // Evita rebuild duplicado quando grava monitor-layouts + desktop-widgets juntos
        this._ignoreSettings = true;
        try {
            if (this._settings.get_boolean('desktop-widgets-per-monitor')) {
                let map = {};
                try {
                    const prev = JSON.parse(this._settings.get_string('desktop-widgets-monitor-layouts') || '{}');
                    if (prev && typeof prev === 'object')
                        map = prev;
                } catch (_e) {}
                map[this._monitorLayoutKey()] = list;
                this._settings.set_string('desktop-widgets-monitor-layouts', JSON.stringify(map));
            }
            this._settings.set_string('desktop-widgets', JSON.stringify(list));
        } finally {
            this._ignoreSettings = false;
        }
        if (!silent)
            this._rebuildAll();
    }

    addWidget(id, x = null, y = null, compact = false, workspace = null) {
        const ws = workspace ?? this._activeWs();
        const list = this._readList();
        const mon = Main.layoutManager.primaryMonitor;
        const w = compact ? WIDGET_SIZES.sm.w : WIDGET_SIZES.md.w;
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
        if (entry?._closing)
            return;

        if (this._entryWrap === entry?.wrap)
            this._unfocusEntry();
        if (this._drag?.wrap === entry?.wrap)
            this._cancelDrag();

        const list = this._readList().filter(it => !(it.id === id && (it.workspace ?? 0) === ws));

        if (entry?.wrap && entry.wrap.get_stage() && entry.wrap.visible) {
            entry._closing = true;
            entry.wrap.reactive = false;
            this._items.delete(key);
            // Persiste em modo silencioso para não recriar/piscar os outros widgets do desktop
            this._saveList(list, true);

            let done = false;
            const cleanup = () => {
                if (done) return;
                done = true;
                try { entry.blur?.destroy(); } catch (_e) {}
                try { entry.wrap?.destroy(); } catch (_e) {}
                global.stage.queue_redraw();
            };

            // Oculta o blur imediatamente para não deixar rastro retangular durante o encolhimento
            if (entry.blur?._root) {
                try {
                    entry.blur._root.remove_all_transitions();
                    entry.blur._root.visible = false;
                } catch (_e) {}
            }
            global.stage.queue_redraw();

            // Efeito suave de fechamento: micro-pulso + encolhimento elástico com fade e queda leve
            entry.wrap.set_pivot_point(0.5, 0.5);
            entry.wrap.add_style_class_name('sd-dw-closing');
            entry.wrap.remove_all_transitions();
            entry.wrap.ease({
                scale_x: 1.04,
                scale_y: 1.04,
                duration: 75,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onStopped: () => {
                    if (done || !entry.wrap?.get_stage()) {
                        cleanup();
                        return;
                    }
                    entry.wrap.ease({
                        opacity: 0,
                        scale_x: 0.62,
                        scale_y: 0.62,
                        translation_y: 18,
                        duration: 230,
                        mode: Clutter.AnimationMode.EASE_IN_BACK,
                        onStopped: cleanup,
                    });
                },
            });

            // Garantia absoluta de limpeza mesmo se animações do GNOME estiverem desativadas
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
                cleanup();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            if (entry) {
                try { entry.blur?.destroy(); } catch (_e) {}
                try { entry.wrap?.destroy(); } catch (_e) {}
                this._items.delete(key);
            }
            this._saveList(list, true);
        }
    }

    toggleSize(id, workspace = null) {
        if (this._settings.get_boolean('desktop-widgets-locked'))
            return;
        const ws = workspace ?? this._activeWs();
        const list = this._readList();
        const item = list.find(it => it.id === id && (it.workspace ?? 0) === ws);
        if (!item)
            return;
        const curSize = resolveWidgetSize(item);
        const nextSize = SIZE_CYCLE[(SIZE_CYCLE.indexOf(curSize) + 1) % SIZE_CYCLE.length];
        item.size = nextSize;
        item.compact = WIDGET_SIZES[nextSize].compact;
        const mon = Main.layoutManager.primaryMonitor;
        if (mon && Number.isFinite(item.x)) {
            const nextW = WIDGET_SIZES[nextSize].w;
            item.x = Math.max(mon.x + 12, Math.min(Math.round(item.x), mon.x + mon.width - nextW - 12));
        }
        this._saveList(list, false);
    }

    _rebuildAll() {
        if (this._destroyed || !this._layer)
            return;
        this._unfocusEntry();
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
        // Mantém a chave global espelhada com o layout do monitor ativo para as Preferências
        if (this._settings.get_boolean('desktop-widgets-per-monitor')) {
            const serialized = JSON.stringify(list);
            if (this._settings.get_string('desktop-widgets') !== serialized) {
                this._ignoreSettings = true;
                try {
                    this._settings.set_string('desktop-widgets', serialized);
                } finally {
                    this._ignoreSettings = false;
                }
            }
        }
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
        const sizeKey = resolveWidgetSize(item);
        const sizeSpec = WIDGET_SIZES[sizeKey];
        const w = sizeSpec.w;
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: `sd-dw-card ${sizeSpec.cls}`,
            width: w,
            reactive: true,
        });
        const mon = Main.layoutManager.primaryMonitor;
        const panelH = Main.panel.height || 32;
        const rawX = Number.isFinite(item.x) ? item.x : 80;
        const rawY = Number.isFinite(item.y) ? item.y : 80;
        const stageW = Math.max(w + 20, global.stage.width || (mon?.width ?? 1920));
        const stageH = Math.max(200, global.stage.height || (mon?.height ?? 1080));
        const clampedX = Math.max(8, Math.min(Math.round(rawX), stageW - w - 8));
        const clampedY = Math.max(panelH + 6, Math.min(Math.round(rawY), stageH - 100));
        wrap.set_position(clampedX, clampedY);

        this._layer.add_child(wrap);
        const blur = new RoundedBlur(wrap, 16, {blurRadius: 22, brightness: 0.94, maxBands: 2});

        let lastRect = '';
        const syncBlur = () => {
            if (!wrap.get_stage() || !wrap.visible)
                return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) {
                blur.layout(bx, by, bw, bh);
                const rk = `${Math.round(bx)},${Math.round(by)},${Math.round(bw)},${Math.round(bh)}`;
                if (rk !== lastRect) {
                    lastRect = rk;
                    global.stage.queue_redraw();
                }
            }
        };
        wrap.connect('notify::allocation', syncBlur);

        try {
            sp.buildWidgetForDesktop(item.id, sizeSpec.compact, wrap, {
                workspace: ws,
                size: sizeKey,
                onToggleSize: () => this.toggleSize(item.id, ws),
                onRemove: () => this.removeWidget(item.id, ws),
                onFocusEntry: entry => this._focusEntry(wrap, entry),
            });
        } catch (e) {
            console.error(`[meny] desktop widget ${item.id}: ${e.message}`);
            wrap.add_child(new St.Label({text: `Widget: ${item.id}`, style_class: 'casa-state'}));
        }

        // Captura clique nos botões de cabeçalho (fechar/redimensionar) com margem extra para nunca falhar em window_group
        let hdrAction = null;
        const hitBtn = (btn, mx, my) => {
            if (!btn?.visible || !btn.get_stage())
                return false;
            const [bx, by] = btn.get_transformed_position();
            const [bw, bh] = btn.get_transformed_size();
            return mx >= bx - 4 && mx <= bx + bw + 4 && my >= by - 4 && my <= by + bh + 4;
        };
        wrap.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.BUTTON_PRESS && ev.get_button() === 1) {
                const [mx, my] = ev.get_coords();
                if (hitBtn(wrap._sdCloseBtn, mx, my)) {
                    hdrAction = 'close';
                    return Clutter.EVENT_STOP;
                }
                if (hitBtn(wrap._sdSizeBtn, mx, my)) {
                    hdrAction = 'size';
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === 1 && hdrAction) {
                const act = hdrAction;
                hdrAction = null;
                const [mx, my] = ev.get_coords();
                if (act === 'close' && hitBtn(wrap._sdCloseBtn, mx, my)) {
                    this.removeWidget(item.id, ws);
                    return Clutter.EVENT_STOP;
                }
                if (act === 'size' && hitBtn(wrap._sdSizeBtn, mx, my)) {
                    this.toggleSize(item.id, ws);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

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
        blur._root.visible = vis && !animateEntry;
        this._items.set(key, {wrap, blur, data: item, ws, syncBlur});

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });

        if (animateEntry && vis) {
            const tok = getMotionTokens(this._settings);
            wrap.set_pivot_point(0.5, 0.5);
            if (tok.popupIn > 0) {
                wrap.set({opacity: 0, scale_x: 0.90, scale_y: 0.90});
                wrap.add_style_class_name('sd-dw-landing');
                wrap.ease({
                    opacity: 255,
                    scale_x: 1,
                    scale_y: 1,
                    duration: tok.popupIn,
                    mode: tok.modeIn,
                    onComplete: () => {
                        if (!this._destroyed && wrap.get_stage() && wrap.visible) {
                            lastRect = '';
                            syncBlur();
                            blur._root.visible = true;
                            global.stage.queue_redraw();
                        }
                        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
                            try { wrap.remove_style_class_name('sd-dw-landing'); } catch (_e) {}
                            global.stage.queue_redraw();
                            return GLib.SOURCE_REMOVE;
                        });
                    },
                });
            } else {
                syncBlur();
                blur._root.visible = true;
            }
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
        if (this._settings.get_boolean('desktop-widgets-locked'))
            return;
        this._unfocusEntry();
        this._cancelDrag();
        const [wx, wy] = wrap.get_position();
        try {
            this._layer.set_child_above_sibling(blur._root, null);
            this._layer.set_child_above_sibling(wrap, blur._root);
            if (blur._sheen)
                this._layer.set_child_above_sibling(blur._sheen, wrap);
        } catch (_e) {}

        // Oculta o blur durante o arraste para evitar rastro de BlurEffect em global.window_group
        blur._root.visible = false;
        wrap.add_style_class_name('sd-dw-dragging');
        global.stage.queue_redraw();

        const capId = global.stage.connect('captured-event', (_s, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.MOTION) {
                if (!(ev.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                    const [fx, fy] = wrap.get_position();
                    const [bw, bh] = wrap.get_size();
                    this._cancelDrag();
                    if (bw > 0 && bh > 0)
                        blur.layout(fx, fy, bw, bh);
                    blur._root.visible = true;
                    global.stage.queue_redraw();
                    return Clutter.EVENT_STOP;
                }
                const [mx, my] = ev.get_coords();
                let nx = Math.round(wx + (mx - startX));
                let ny = Math.round(wy + (my - startY));
                if (this._settings.get_boolean('desktop-widgets-grid-snap')) {
                    nx = Math.round(nx / GRID_STEP) * GRID_STEP;
                    ny = Math.round(ny / GRID_STEP) * GRID_STEP;
                }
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

    _hasLiveWidgets() {
        for (const entry of this._items.values()) {
            const wid = entry.data?.id;
            if ((wid === 'monitor' || wid === 'rede') && entry.wrap?.visible)
                return true;
        }
        return false;
    }

    _startLiveTimer() {
        if (this._liveId)
            return;
        this._liveId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (this._destroyed) {
                this._liveId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._items.size && this._layer?.visible && this._hasLiveWidgets()) {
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
