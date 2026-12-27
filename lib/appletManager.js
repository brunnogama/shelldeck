// Cria, posiciona (arrastar e soltar) e remove os applets.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {panelBoxOf} from './applet.js';
import {
    BluetoothApplet, NotificationsApplet, PowerApplet, SoundApplet, WifiApplet,
} from './applets.js';
import {Caffeine} from './caffeine.js';
import {DragController} from './drag.js';
import {LogoApplet} from './logoApplet.js';
import {PanelStyle} from './panelStyle.js';
import {UpdateChecker} from './updates.js';
import {MediaApplet} from './mediaApplet.js';
import {MonitorApplet} from './monitorApplet.js';
import {SessionApplet} from './sessionApplet.js';
import {TrayApplet} from './trayApplet.js';
import {ItemMover} from './mover.js';

const FACTORIES = {
    wifi: ctx => new WifiApplet(ctx),
    bluetooth: ctx => new BluetoothApplet(ctx),
    sound: ctx => new SoundApplet(ctx),
    notifications: ctx => new NotificationsApplet(ctx),
    power: ctx => new PowerApplet(ctx),
    monitor: ctx => new MonitorApplet(ctx),
    media: ctx => new MediaApplet(ctx),
    session: ctx => new SessionApplet(ctx),
    logo: ctx => new LogoApplet(ctx),
    tray: ctx => new TrayApplet(ctx),
};

// Registro externo (o e-mail é carregado sob demanda)
export function registerApplet(id, factory) {
    FACTORIES[id] = factory;
}

const ROLE_PREFIX = 'meny-';
const NATIVE_DYNAMIC_APPLETS = new Set(['reuniao', 'media', 'downloads', 'monitores', 'whatsapp']);
const APPLET_CATALOG = [
    {id: 'casa',          title: 'Casa (Home Assistant)', icon: 'user-home-symbolic'},
    {id: 'whatsapp',      title: 'WhatsApp (Dinâmico)',   icon: 'mail-unread-symbolic'},
    {id: 'iptv',          title: 'IPTV · Canais & PiP',   icon: 'tv-symbolic'},
    {id: 'clima',         title: 'Clima',                 icon: 'weather-clear-symbolic'},
    {id: 'agenda',        title: 'Agenda',                icon: 'x-office-calendar-symbolic'},
    {id: 'mail',          title: 'E-mail',                icon: 'mail-unread-symbolic'},
    {id: 'notas',         title: 'Notas rápidas',         icon: 'document-edit-symbolic'},
    {id: 'tarefas',       title: 'Tarefas',               icon: 'checkbox-checked-symbolic'},
    {id: 'clipboard',     title: 'Área de transferência', icon: 'edit-paste-symbolic'},
    {id: 'downloads',     title: 'Downloads (Dinâmico)',  icon: 'folder-download-symbolic'},
    {id: 'media',         title: 'Mídia (Dinâmico)',      icon: 'audio-x-generic-symbolic'},
    {id: 'reuniao',       title: 'Reunião (Dinâmico)',    icon: 'audio-input-microphone-symbolic'},
    {id: 'monitores',     title: 'Monitores (Dinâmico)',  icon: 'video-display-symbolic'},
    {id: 'pomodoro',      title: 'Pomodoro',              icon: 'alarm-symbolic'},
    {id: 'gemini',        title: 'Gemini / IA',           icon: 'starred-symbolic'},
    {id: 'galaxy',        title: 'Ecossistema Galaxy',    icon: 'phone-symbolic'},
    {id: 'celular',       title: 'Celular e tablet',      icon: 'phone-symbolic'},
    {id: 'monitor',       title: 'Monitor do sistema',    icon: 'utilities-system-monitor-symbolic'},
    {id: 'rede',          title: 'Velocidade de rede',    icon: 'network-transmit-receive-symbolic'},
    {id: 'vpndns',        title: 'VPN e DNS',             icon: 'network-vpn-symbolic'},
    {id: 'discos',        title: 'Discos e USB',          icon: 'drive-removable-media-symbolic'},
    {id: 'containers',    title: 'Containers (Docker)',   icon: 'application-x-executable-symbolic'},
    {id: 'devports',      title: 'Portas Dev',            icon: 'utilities-terminal-symbolic'},
    {id: 'taskbar',       title: 'Barra de tarefas',      icon: 'focus-windows-symbolic'},
    {id: 'logo',          title: 'Logo / Menu',           icon: 'start-here-symbolic'},
    {id: 'notifications', title: 'Notificações',          icon: 'preferences-system-notifications-symbolic'},
    {id: 'wifi',          title: 'Wi-Fi',                 icon: 'network-wireless-symbolic'},
    {id: 'bluetooth',     title: 'Bluetooth',             icon: 'bluetooth-active-symbolic'},
    {id: 'sound',         title: 'Som',                   icon: 'audio-volume-high-symbolic'},
    {id: 'power',         title: 'Energia e Bateria',     icon: 'battery-good-symbolic'},
    {id: 'session',       title: 'Sessão / Desligar',     icon: 'system-shutdown-symbolic'},
    {id: 'tray',          title: 'Bandeja (Tray)',        icon: 'go-down-symbolic'},
];

export class AppletManager {
    constructor(settings, calendar, openPrefs = () => {}, extensionDir = null) {
        this._extensionDir = extensionDir;
        this._openPrefs = openPrefs;
        this._settings = settings;
        this._calendar = calendar;
        this._applets = new Map();
        this._drag = null;
        this._dynDock = null;
        this._dynSigOwner = {};
    }

    addDragSource(actor) {
        (this._dragSources ??= new Set()).add(actor);
        this._drag?.addSource(actor);
    }

    get applets() {
        return [...this._applets.values()];
    }

    enable() {
        const qs = Main.panel.statusArea.quickSettings;
        this._qs = qs;
        this._mover = new ItemMover(qs);
        const ctx = {
            qs, mover: this._mover, calendar: this._calendar,
            settings: this._settings, extensionDir: this._extensionDir,
            openPrefs: this._openPrefs, manager: this,
        };

        const wanted0 = this._settings.get_strv('applets');
        if (wanted0.includes('logo')) {
            this._updates = new UpdateChecker(this._settings);
            this._updates.enable();
            ctx.updates = this._updates;
        }
        this._caffeine = new Caffeine(this._settings);
        this._caffeine.enable();
        this._panelStyle = new PanelStyle(this._settings);
        this._panelStyle.enable();

        const wanted = this._settings.get_strv('applets');
        const order = ['logo', 'taskbar', 'ultrawide', 'reuniao', 'downloads', 'discos', 'containers', 'devports', 'iptv', 'celular', 'galaxy', 'monitores', 'vpndns', 'monitor', 'media', 'pomodoro', 'agenda', 'clima', 'rede', 'casa', 'whatsapp', 'notas', 'tarefas', 'clipboard', 'gemini', 'mail', 'notifications', 'wifi', 'bluetooth', 'sound', 'power', 'session', 'tray'];
        for (const id of order.filter(i => wanted.includes(i))) {
            const factory = FACTORIES[id];
            if (!factory)
                continue;
            try {
                const applet = factory(ctx);
                applet._settingsRef = this._settings;
                applet._openPrefsRef = this._openPrefs;
                applet._managerRef = this;
                this._applets.set(id, applet);
            } catch (e) {
                console.error(`[meny] applet ${id}: ${e}\n${e.stack}`);
            }
        }

        this._place();
        for (const applet of this._applets.values())
            applet.afterPlace?.();
        this._syncDynamicApplets();
        this._pinTrayToFarRight();
        this._patchCloseQuickSettings();
        this._addMoreIcon();
        this._settings.connectObject(
            'changed::hide-quick-settings', () => this._syncQuickSettingsVisibility(),
            'changed::dynamic-applets-pill', () => {
                this._syncDynamicApplets();
                this._applySaved();
            },
            'changed::dynamic-applets', () => {
                this._syncDynamicApplets();
                this._applySaved();
            },
            this
        );
        this._syncQuickSettingsVisibility();
        this._setupPanelContextMenu();

        if (this._settings.get_boolean('drag-enabled')) {
            this._drag = new DragController({
                applets: () => this._applets.values(),
                onDrop: (applet, box, before) => this._onDrop(applet, box, before),
                dragItemFor: actor => this._applets.get('tray')?.dragItemFor?.(actor) ?? null,
            });
            this._drag.enable();
            for (const a of this._dragSources ?? [])
                this._drag.addSource(a);
        }
    }

    // O menu rápido original fica com o que sobrou (modo noturno, avião...).
    _addMoreIcon() {
        this._moreIcon = new St.Icon({
            icon_name: 'view-more-symbolic',
            style_class: 'system-status-icon',
        });
        this._qs._indicators.add_child(this._moreIcon);
    }

    // Menu de contexto ao clicar com o botão direito em espaço livre da topbar
    _setupPanelContextMenu() {
        this._panelCtxMenu = null;
        Main.panel.connectObject('button-press-event', (_panel, ev) => {
            if (this._locked || ev.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            const target = global.stage.get_event_actor(ev);
            if (target !== Main.panel &&
                target !== Main.panel._leftBox &&
                target !== Main.panel._centerBox &&
                target !== Main.panel._rightBox)
                return Clutter.EVENT_PROPAGATE;
            const [x] = ev.get_coords();
            this._openPanelContextMenu(x);
            return Clutter.EVENT_STOP;
        }, this);
    }

    _closePanelContextMenu() {
        if (!this._panelCtxMenu)
            return;
        const m = this._panelCtxMenu;
        this._panelCtxMenu = null;
        try { Main.panel.menuManager.removeMenu(m); } catch (_e) {}
        try { m.close(false); } catch (_e) {}
        try { m.destroy(); } catch (_e) {}
    }

    addAddAppletSubmenu(menu, onDone = null) {
        const cur = new Set(this._settings.get_strv('applets'));
        const missing = APPLET_CATALOG.filter(item => !cur.has(item.id));
        const sub = new PopupMenu.PopupSubMenuMenuItem('Adicionar applet', true);
        sub.icon.icon_name = 'list-add-symbolic';
        if (!missing.length) {
            sub.menu.addMenuItem(new PopupMenu.PopupMenuItem('Todos os applets já estão na barra', {reactive: false}));
        } else {
            for (const item of missing) {
                const mi = new PopupMenu.PopupImageMenuItem(item.title, item.icon);
                mi.connect('activate', () => {
                    try { onDone?.(); } catch (_e) {}
                    const list = this._settings.get_strv('applets');
                    if (!list.includes(item.id)) {
                        this._settings.set_strv('applets', [...list, item.id]);
                        Main.notify('ShellDeck', `${item.title} adicionado à barra.`);
                    }
                });
                sub.menu.addMenuItem(mi);
            }
        }
        menu.addMenuItem(sub);
    }

    _openPanelContextMenu(x) {
        this._closePanelContextMenu();
        for (const a of this._applets.values()) {
            try { a.closeMenu(); } catch (_e) {}
        }
        const [, py] = Main.panel.get_transformed_position();
        const ph = Main.panel.height || 32;
        Main.layoutManager.setDummyCursorGeometry(Math.round(x), Math.round(py + ph), 1, 1);

        const m = new PopupMenu.PopupMenu(Main.layoutManager.dummyCursor, 0.5, St.Side.TOP);
        m.actor.add_style_class_name('panel-menu');
        m.box.add_style_class_name('painel-menu');
        Main.uiGroup.add_child(m.actor);
        m.actor.hide();
        Main.panel.menuManager.addMenu(m);
        this._panelCtxMenu = m;

        const hdr = new PopupMenu.PopupMenuItem('Barra Superior · ShellDeck', {reactive: false});
        hdr.label.set_style('font-weight: 700; opacity: 0.72; font-size: 0.88em;');
        m.addMenuItem(hdr);
        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.addAddAppletSubmenu(m, () => this._closePanelContextMenu());

        if (this._openPrefs) {
            const cfg = new PopupMenu.PopupImageMenuItem('Configurações do ShellDeck', 'emblem-system-symbolic');
            cfg.connect('activate', () => {
                const openPrefs = this._openPrefs;
                this._closePanelContextMenu();
                try { openPrefs(); } catch (_e) {}
            });
            m.addMenuItem(cfg);
        }

        m.connect('open-state-changed', (_menu, isOpen) => {
            if (!isOpen && this._panelCtxMenu === m) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (this._panelCtxMenu === m)
                        this._closePanelContextMenu();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        m.open(true);
    }

    // Oculta os applets privados do usuário na tela de bloqueio (unlock-dialog), deixando a barra limpa e discreta.
    setLocked(locked) {
        if (locked) {
            if (this._locked) return;
            this._locked = true;
            this._preLockVis = new Map();
            for (const a of this._applets.values()) {
                try { a.closeMenu(); } catch (_e) {}
                try { a.setLocked?.(true); } catch (_e) {}
                if (a.container) {
                    this._preLockVis.set(a, a.container.visible);
                    a.container.visible = false;
                }
            }
            if (this._dynDock)
                this._dynDock.visible = false;
            if (this._moreIcon)
                this._moreIcon.visible = false;
            if (this._qs?.container) {
                this._qs.visible = true;
                this._qs.container.visible = true;
            }
            this._panelStyle?.setLocked?.(true);
        } else {
            if (!this._locked) return;
            this._locked = false;
            for (const [a, vis] of this._preLockVis ?? []) {
                try {
                    if (a.container)
                        a.container.visible = vis;
                    a.setLocked?.(false);
                } catch (_e) {}
            }
            this._preLockVis = null;
            this._syncQuickSettingsVisibility();
            this._layoutDynDock();
            this._panelStyle?.setLocked?.(false);
        }
    }

    // Oculta completamente o menu padrão do sistema do GNOME quando ativado.
    _syncQuickSettingsVisibility() {
        if (this._locked)
            return;
        const qs = this._qs;
        if (!qs)
            return;
        const hide = this._settings.get_boolean('hide-quick-settings');

        qs.container?.disconnectObject(this);
        qs.disconnectObject(this);
        if (this._moreIcon)
            this._moreIcon.visible = !hide;

        if (!hide) {
            qs.visible = true;
            if (qs.container)
                qs.container.visible = true;
            return;
        }

        const enforceHidden = () => {
            if (this._locked || !this._settings.get_boolean('hide-quick-settings'))
                return;
            if (qs.visible)
                qs.visible = false;
            if (qs.container?.visible)
                qs.container.visible = false;
        };
        qs.connectObject('notify::visible', enforceHidden, this);
        qs.container?.connectObject('notify::visible', enforceHidden, this);
        enforceHidden();
    }

    _ensureDynDock() {
        if (this._dynDock)
            return this._dynDock;
        const dock = new St.BoxLayout({
            style_class: 'sd-dynamic-dock',
            reactive: false,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dynStackBadge = new St.Label({
            text: '',
            style_class: 'sd-dynamic-stack-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            reactive: false,
        });
        dock.add_child(this._dynStackBadge);
        Main.layoutManager.addChrome(dock, {
            affectsStruts: false,
            trackFullscreen: true,
        });
        const uiGroup = Main.layoutManager.uiGroup;
        if (Main.layoutManager.panelBox?.get_parent() === uiGroup)
            uiGroup.set_child_above_sibling(dock, Main.layoutManager.panelBox);

        const relayout = () => this._layoutDynDock();
        Main.panel.connectObject('notify::allocation', relayout, this._dynSigOwner);
        Main.panel._centerBox.connectObject('notify::allocation', relayout, this._dynSigOwner);
        Main.panel._rightBox.connectObject('notify::allocation', relayout, this._dynSigOwner);
        Main.layoutManager.connectObject('monitors-changed', relayout, this._dynSigOwner);
        dock.connectObject('notify::allocation', relayout, this._dynSigOwner);
        dock.connectObject('notify::visible', () => {
            if (dock.visible && !this._hasVisibleDynamicApplet())
                dock.visible = false;
        }, this._dynSigOwner);
        this._dynDock = dock;
        return dock;
    }

    _getDynamicSet() {
        try {
            return new Set(this._settings.get_strv('dynamic-applets'));
        } catch (_e) {
            return new Set(NATIVE_DYNAMIC_APPLETS);
        }
    }

    _hasGenericDynamicEvent(id, a) {
        if (!a)
            return false;
        if (a.menu?.isOpen)
            return true;
        switch (id) {
        case 'mail':
        case 'discos':
            return Boolean(a._badge?.visible);
        case 'agenda':
            return Boolean(a._events?.length > 0 || a._hasUpcoming);
        case 'pomodoro':
            return Boolean(a._running || (a._remaining ?? 0) > 0);
        case 'casa':
            return Boolean(a._card?.has_style_class_name?.('meny-card-active'));
        case 'galaxy':
            return Boolean(a._phoneConnected || a._pillLbl?.visible);
        default:
            // Se o applet não expõe sinal de atividade conhecido, mantém visível para nunca sumir
            return true;
        }
    }

    _syncGenericDynamicVis() {
        if (this._locked)
            return;
        const dynSet = this._getDynamicSet();
        let anyChanged = false;
        for (const id of dynSet) {
            if (NATIVE_DYNAMIC_APPLETS.has(id))
                continue;
            const a = this._applets.get(id);
            if (!a?.container)
                continue;
            const show = this._hasGenericDynamicEvent(id, a);
            if (a.visible !== show || a.container.visible !== show) {
                a.visible = show;
                a.container.visible = show;
                anyChanged = true;
            }
        }
        if (anyChanged)
            this._layoutDynDock();
    }

    _stopGenericDynPoll() {
        if (this._dynPollId) {
            GLib.source_remove(this._dynPollId);
            this._dynPollId = 0;
        }
    }

    _visibleDynamicApplets() {
        if (this._locked || !this._dynDock)
            return [];
        const dynSet = this._getDynamicSet();
        const visible = [];
        for (const id of dynSet) {
            const a = this._applets.get(id);
            if (a?.container?.get_parent() === this._dynDock && a.container.visible && a.visible)
                visible.push(a);
        }
        return visible;
    }

    _hasVisibleDynamicApplet() {
        return this._visibleDynamicApplets().length > 0;
    }

    _destroyDynDock(reattachToRight = false) {
        if (!this._dynDock)
            return;
        try { Main.panel.disconnectObject(this._dynSigOwner); } catch (_e) {}
        try { Main.panel._centerBox.disconnectObject(this._dynSigOwner); } catch (_e) {}
        try { Main.panel._rightBox.disconnectObject(this._dynSigOwner); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this._dynSigOwner); } catch (_e) {}
        try { this._dynDock.disconnectObject(this._dynSigOwner); } catch (_e) {}

        const right = Main.panel._rightBox;
        for (const child of [...this._dynDock.get_children()]) {
            this._dynDock.remove_child(child);
            if (child === this._dynStackBadge) {
                try { child.destroy(); } catch (_e) {}
                continue;
            }
            if (reattachToRight && right)
                right.insert_child_at_index(child, 0);
        }
        this._dynStackBadge = null;
        try { Main.layoutManager.removeChrome(this._dynDock); } catch (_e) {}
        try { this._dynDock.destroy(); } catch (_e) {}
        this._dynDock = null;
    }

    // Destaca applets dinâmicos (configuráveis em dynamic-applets) num dock flutuante centralizado no
    // espaço vazio entre o Clima e os applets da direita — aparecendo só quando há evento e sem barra de título.
    _syncDynamicApplets() {
        const pillMode = this._settings.get_boolean('dynamic-applets-pill');
        const dynSet = this._getDynamicSet();
        this._stopGenericDynPoll();

        // Limpa estado dinâmico de todos os applets e devolve à barra os que saíram de dynamic-applets
        const right = Main.panel._rightBox;
        for (const [id, a] of this._applets) {
            const c = a?.container;
            if (!c)
                continue;
            a.disconnectObject(this._dynSigOwner);
            c.disconnectObject(this._dynSigOwner);
            a._badge?.disconnectObject?.(this._dynSigOwner);
            a.menu?.disconnectObject?.(this._dynSigOwner);
            a.remove_style_class_name('sd-dynamic-pill');
            a.remove_style_class_name(`sd-dynamic-pill-${id}`);
            if (a._sdDynHidCard) {
                a._card?.setCompactHeader?.(false);
                a._sdDynHidCard = false;
            }
            if ((!pillMode || !dynSet.has(id)) && this._dynDock && c.get_parent() === this._dynDock) {
                this._dynDock.remove_child(c);
                if (right)
                    right.insert_child_at_index(c, 0);
                if (!NATIVE_DYNAMIC_APPLETS.has(id)) {
                    a.visible = true;
                    c.visible = true;
                }
            }
        }

        if (!pillMode || dynSet.size === 0) {
            this._destroyDynDock(true);
            return;
        }

        const dock = this._ensureDynDock();
        let hasGeneric = false;
        for (const id of dynSet) {
            const a = this._applets.get(id);
            const c = a?.container;
            if (!c?.get_parent())
                continue;
            a.add_style_class_name('sd-dynamic-pill');
            a.add_style_class_name(`sd-dynamic-pill-${id}`);
            // Oculta a barra de título redundante mantendo apenas os botões de ação (quando houver)
            if (a._card?.setCompactHeader) {
                a._card.setCompactHeader(true);
                a._sdDynHidCard = true;
            }
            if (c.get_parent() !== dock) {
                c.get_parent().remove_child(c);
                dock.add_child(c);
            }
            a.connectObject('notify::visible', () => this._layoutDynDock(), this._dynSigOwner);
            c.connectObject('notify::visible', () => this._layoutDynDock(), this._dynSigOwner);

            if (!NATIVE_DYNAMIC_APPLETS.has(id)) {
                hasGeneric = true;
                a._badge?.connectObject?.('notify::visible', () => this._syncGenericDynamicVis(), this._dynSigOwner);
                a.menu?.connectObject?.('open-state-changed', () => this._syncGenericDynamicVis(), this._dynSigOwner);
            }
        }

        if (hasGeneric) {
            this._syncGenericDynamicVis();
            this._dynPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                if (!this._dynDock) {
                    this._dynPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._syncGenericDynamicVis();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._layoutDynDock();
    }

    _layoutDynDock() {
        const dock = this._dynDock;
        if (!dock)
            return;
        const visible = this._visibleDynamicApplets();
        if (visible.length === 0) {
            dock.visible = false;
            dock.remove_style_class_name('sd-dynamic-dock-stack');
            if (this._dynStackBadge)
                this._dynStackBadge.visible = false;
            return;
        }
        const stacked = visible.length > 1;
        if (stacked) {
            dock.add_style_class_name('sd-dynamic-dock-stack');
            if (this._dynStackBadge) {
                this._dynStackBadge.text = String(visible.length);
                this._dynStackBadge.visible = true;
            }
        } else {
            dock.remove_style_class_name('sd-dynamic-dock-stack');
            if (this._dynStackBadge)
                this._dynStackBadge.visible = false;
        }
        const wasHidden = !dock.visible;
        dock.visible = true;

        const panel = Main.panel;
        const cBox = panel._centerBox;
        const rBox = panel._rightBox;
        if (!panel.get_stage() || !cBox?.get_stage() || !rBox?.get_stage())
            return;

        const [cx] = cBox.get_transformed_position();
        const [cw] = cBox.get_transformed_size();
        const [rx] = rBox.get_transformed_position();
        const [, py] = panel.get_transformed_position();
        const [, ph] = panel.get_transformed_size();
        if (!Number.isFinite(cx) || !Number.isFinite(rx) || !Number.isFinite(py))
            return;

        const [, natW] = dock.get_preferred_width(-1);
        const dw = Math.max(dock.width || 0, Math.ceil(natW || 0));
        const gapLeft = cx + cw;
        const gapRight = rx;
        const gapW = gapRight - gapLeft;
        const targetX = gapW > dw + 12
            ? Math.round(gapLeft + (gapW - dw) / 2)
            : Math.round(Math.max(gapLeft + 4, gapRight - dw - 4));
        const targetY = Math.round(py);
        const targetH = Math.max(24, Math.round(ph));

        if (dock.height !== targetH)
            dock.height = targetH;
        if (Math.abs(dock.x - targetX) >= 1 || Math.abs(dock.y - targetY) >= 1)
            dock.set_position(targetX, targetY);

        if (wasHidden) {
            dock.remove_all_transitions();
            dock.opacity = 0;
            dock.ease({
                opacity: 255,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    // Mantém o applet Bandeja fixado no extremo direito da barra (estilo barra "Mostrar área de trabalho").
    _pinTrayToFarRight() {
        const tray = this._applets.get('tray');
        const c = tray?.container;
        const right = Main.panel._rightBox;
        if (!c || !right || !c.get_parent())
            return;
        if (c.get_parent() === right) {
            if (c.get_next_sibling() !== null)
                right.set_child_at_index(c, right.get_n_children() - 1);
        } else {
            c.get_parent().remove_child(c);
            right.add_child(c);
        }
    }

    _boxes() {
        const p = Main.panel;
        return {left: p._leftBox, center: p._centerBox, right: p._rightBox};
    }

    _roleOf(applet) {
        return `${ROLE_PREFIX}${applet.appletId}`;
    }

    _roleForContainer(container) {
        for (const [role, ind] of Object.entries(Main.panel.statusArea)) {
            if (ind?.container === container)
                return role;
        }
        return null;
    }

    _place() {
        const boxes = this._boxes();
        let saved = {};
        try {
            saved = JSON.parse(this._settings.get_string('layout'));
        } catch (_e) {
            saved = {};
        }

        // todos entram primeiro na posição padrão (antes do menu rápido)
        const qsBox = this._qs.container.get_parent();
        for (const applet of this._applets.values()) {
            if (applet.defaultBox === 'left') {
                // logo: logo depois do botão de Atividades
                Main.panel.addToStatusArea(this._roleOf(applet), applet, applet.defaultIndex ?? 1, 'left');
                continue;
            }
            Main.panel.addToStatusArea(this._roleOf(applet), applet, 0, 'right');
            qsBox.set_child_below_sibling(applet.container, this._qs.container);
        }

        this._applySaved();
        this._watchSettling();
    }

    /**
     * Aplica as posições salvas. Processa do último para o primeiro de cada
     * caixa: assim, quando um applet pede "fique antes de X", X (que está à
     * direita) já foi colocado. É seguro repetir.
     */
    _applySaved() {
        let saved = {};
        try {
            saved = JSON.parse(this._settings.get_string('layout'));
        } catch (_e) {
            saved = {};
        }
        const boxes = this._boxes();
        const dynPill = this._settings.get_boolean('dynamic-applets-pill');
        const dynSet = this._getDynamicSet();
        const withSaved = this.applets
            .filter(a => saved[a.appletId] && a.appletId !== 'tray' && !(dynPill && dynSet.has(a.appletId)))
            .sort((a, b) => saved[b.appletId].i - saved[a.appletId].i);
        for (const applet of withSaved) {
            const s = saved[applet.appletId];
            const box = boxes[s.box] ?? boxes.right;
            const c = applet.container;
            const anchor = s.before ? Main.panel.statusArea[s.before]?.container : null;

            if (anchor && anchor.get_parent() === box) {
                if (c.get_parent() === box && c.get_next_sibling() === anchor)
                    continue;
                c.get_parent()?.remove_child(c);
                box.insert_child_below(c, anchor);
            } else if (s.before === null) {
                if (c.get_parent() === box && c.get_next_sibling() === null)
                    continue;
                c.get_parent()?.remove_child(c);
                box.add_child(c);
            } else {
                // âncora ainda não existe (outra extensão carrega depois): usa o índice
                c.get_parent()?.remove_child(c);
                box.insert_child_at_index(c, Math.min(s.i, box.get_n_children()));
            }
        }
        this._syncDynamicApplets();
        this._pinTrayToFarRight();
    }

    // Outras extensões criam seus itens depois do Meny. Nos primeiros segundos
    // refazemos a ordem salva a cada item novo na barra, para ela "assentar".
    _watchSettling() {
        this._settled = false;
        const reapply = () => {
            if (this._settled || this._reapplyId)
                return;
            this._reapplyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                this._reapplyId = 0;
                if (!this._settled)
                    this._applySaved();
                return GLib.SOURCE_REMOVE;
            });
        };
        for (const box of Object.values(this._boxes()))
            box.connectObject('child-added', reapply, this);
        this._settleTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            this._settleTimer = 0;
            this._settled = true;
            for (const box of Object.values(this._boxes()))
                box.disconnectObject(this);
            return GLib.SOURCE_REMOVE;
        });
    }

    saveLayout() {
        this._saveLayout();
    }

    /**
     * Adiciona um botão avulso à barra (ex.: ícone de app fixado). A posição vem
     * do ponto onde foi solto, da ordem salva ou, na falta de ambos, fica ao
     * lado de `nextTo`.
     */
    addExtraItem(item, slot = null, nextTo = null) {
        const role = this._roleOf(item);
        if (Main.panel.statusArea[role])
            return;
        Main.panel.addToStatusArea(role, item, 0, 'right');
        this._applets.set(item.appletId, item);

        let saved = {};
        try {
            saved = JSON.parse(this._settings.get_string('layout'));
        } catch (_e) {
            saved = {};
        }
        if (slot) {
            const box = this._boxes()[slot.boxName];
            const c = item.container;
            c.get_parent()?.remove_child(c);
            if (slot.before && slot.before.get_parent() === box)
                box.insert_child_below(c, slot.before);
            else
                box.add_child(c);
            this._saveLayout();
        } else if (saved[item.appletId]) {
            this._applySaved();
        } else if (nextTo?.get_parent()) {
            nextTo.get_parent().set_child_below_sibling(item.container, nextTo);
        }
        this._pinTrayToFarRight();
    }

    removeExtraItem(id) {
        const item = this._applets.get(id);
        if (!item)
            return;
        this._applets.delete(id);
        try {
            item.destroy();
        } catch (e) {
            console.error(`[meny] remover item ${id}: ${e.message}`);
        }
    }

    _onDrop(applet, boxName, beforeActor) {
        this._settled = true; // o usuário assumiu o controle: não reorganizar mais
        const box = this._boxes()[boxName];
        const c = applet.container;
        c.get_parent()?.remove_child(c);
        if (beforeActor && beforeActor.get_parent() === box)
            box.insert_child_below(c, beforeActor);
        else
            box.add_child(c);
        this._pinTrayToFarRight();
        this._saveLayout();
    }

    _saveLayout() {
        const layout = {};
        for (const applet of this._applets.values()) {
            const c = applet.container;
            const parent = c.get_parent();
            const box = panelBoxOf(c);
            if (!box)
                continue;
            const sibling = c.get_next_sibling();
            layout[applet.appletId] = {
                box,
                before: sibling ? this._roleForContainer(sibling) : null,
                i: parent.get_children().indexOf(c),
            };
        }
        this._settings.set_string('layout', JSON.stringify(layout));
    }

    // Ações dos itens movidos chamam closeQuickSettings(); fecha nossos menus.
    _patchCloseQuickSettings() {
        const panel = Main.panel;
        this._origClose = panel.closeQuickSettings;
        panel.closeQuickSettings = (...args) => {
            this._origClose.apply(panel, args);
            for (const a of this._applets.values())
                a.closeMenu();
        };
    }

    disable() {
        this._settled = true;
        for (const id of [this._reapplyId, this._settleTimer]) {
            if (id)
                GLib.source_remove(id);
        }
        this._reapplyId = this._settleTimer = 0;
        for (const box of Object.values(this._boxes()))
            box.disconnectObject(this);
        try {
            Main.panel.disconnectObject(this);
            this._closePanelContextMenu();
            this._panelStyle?.disable();
            this._panelStyle = null;
            this._caffeine?.disable();
            this._caffeine = null;
            this._settings.disconnectObject(this);
            if (this._qs) {
                this._qs.disconnectObject(this);
                this._qs.container?.disconnectObject(this);
                this._qs.visible = true;
                if (this._qs.container)
                    this._qs.container.visible = true;
            }
            this._stopGenericDynPoll();
            for (const a of this._applets.values()) {
                a?.disconnectObject(this._dynSigOwner);
                a?.container?.disconnectObject(this._dynSigOwner);
                a?._badge?.disconnectObject?.(this._dynSigOwner);
                a?.menu?.disconnectObject?.(this._dynSigOwner);
                if (a?._sdDynHidCard) {
                    a._card?.setCompactHeader?.(false);
                    a._sdDynHidCard = false;
                }
            }
            this._destroyDynDock(false);
            this._drag?.disable();
            this._drag = null;

            if (this._origClose) {
                Main.panel.closeQuickSettings = this._origClose;
                this._origClose = null;
            }

            for (const a of this._applets.values()) {
                try { a.closeMenu(); } catch (_e) {}
            }
            this._moreIcon?.destroy();
            this._moreIcon = null;
            this._calendar?.releaseMessageList();
        } catch (e) {
            console.error(`[meny] desativar gerenciador: ${e}`);
        } finally {
            // Garante que indicadores/itens nativos sempre voltam ao GNOME mesmo em erro
            try { this._mover?.restore(); } catch (e) { console.error(`[meny] mover.restore: ${e}`); }
            this._mover = null;
        }

        for (const applet of this._applets.values()) {
            try {
                applet.destroy();
            } catch (e) {
                console.error(`[meny] destruir applet: ${e}`);
            }
        }
        this._applets.clear();
        this._updates?.disable();
        this._updates = null;
    }
}
