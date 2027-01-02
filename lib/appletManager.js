// Cria, posiciona (arrastar e soltar) e remove os applets.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {panelBoxOf} from './applet.js';
import {
    BluetoothApplet, NotificationsApplet, PowerApplet, SoundApplet, WifiApplet,
} from './applets.js';
import {RoundedBlur} from './blur.js';
import {Caffeine} from './caffeine.js';
import {DragController} from './drag.js';
import {fuzzyMatch} from './fuzzySearch.js';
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
const APPLET_CATS = ['Todos', 'Sistema', 'Produtividade', 'Mídia & Rede', 'Dispositivos'];
const APPLET_CATALOG = [
    {id: 'logo',          title: 'Logo / Menu',           cat: 'Sistema',       desc: 'Atalhos do sistema e atualizações',         icon: 'start-here-symbolic',                      color: '#64d2ff', customSvg: 'fedora-logo-symbolic.svg'},
    {id: 'windowpill',    title: 'Contexto e Janela',     cat: 'Sistema',       desc: 'Perfil ativo, janela em foco, opacidade e ações rápidas', icon: 'window-new-symbolic',           color: '#64d2ff'},
    {id: 'taskbar',       title: 'Barra de tarefas',      cat: 'Sistema',       desc: 'Apps agrupados por área de trabalho',       icon: 'focus-windows-symbolic',                   color: '#5ac8fa'},
    {id: 'monitor',       title: 'Monitor do sistema',    cat: 'Sistema',       desc: 'CPU, memória, temperatura e processos',     icon: 'utilities-system-monitor-symbolic',        color: '#ff9f0a'},
    {id: 'power',         title: 'Energia e Bateria',     cat: 'Sistema',       desc: 'Bateria, periféricos, perfil e tela',       icon: 'battery-good-symbolic',                    color: '#30d158'},
    {id: 'sound',         title: 'Som',                   cat: 'Sistema',       desc: 'Volume, microfone e dispositivos de áudio', icon: 'audio-volume-high-symbolic',               color: '#64d2ff'},
    {id: 'notifications', title: 'Notificações',          cat: 'Sistema',       desc: 'Não perturbe e lista de notificações',      icon: 'preferences-system-notifications-symbolic', color: '#ff453a'},
    {id: 'tray',          title: 'Bandeja (Tray)',        cat: 'Sistema',       desc: 'Agrupa ícones da bandeja na barra',         icon: 'go-down-symbolic',                         color: '#98989d'},
    {id: 'session',       title: 'Sessão / Desligar',     cat: 'Sistema',       desc: 'Bloquear, suspender, reiniciar e desligar', icon: 'system-shutdown-symbolic',                 color: '#ff453a'},
    {id: 'containers',    title: 'Containers & Serviços', cat: 'Sistema',       desc: 'Podman, Docker e serviços systemd',         icon: 'application-x-executable-symbolic',        color: '#64d2ff'},
    {id: 'devports',      title: 'Portas Locais (Dev)',   cat: 'Sistema',       desc: 'Servidores localhost e kill rápido',        icon: 'utilities-terminal-symbolic',              color: '#30d158'},

    {id: 'gdrive',        title: 'Google Drive',          cat: 'Produtividade', desc: 'Sincronização bidirecional e pastas nuvem', icon: 'folder-remote-symbolic',                   color: '#34a853', customSvg: 'google-drive-symbolic.svg'},
    {id: 'fotos',         title: 'Fotos',                 cat: 'Dispositivos',  desc: 'Galeria recente, Memórias e sync do celular', icon: 'image-x-generic-symbolic',               color: '#ff9f0a'},
    {id: 'landrop',       title: 'Transferência LAN',     cat: 'Mídia & Rede',  desc: 'Enviar arquivos/pastas entre PCs Fedora e Nautilus', icon: 'send-to-symbolic',                   color: '#0a84ff'},
    {id: 'flow',          title: 'Flow (Teclado & Mouse)', cat: 'Dispositivos', desc: 'KVM contínuo entre PCs Fedora + Logitech MX',         icon: 'input-mouse-symbolic',               color: '#64d2ff'},
    {id: 'gemini',        title: 'Gemini / IA',           cat: 'Produtividade', desc: 'Assistente rápido com IA na barra',         icon: 'starred-symbolic',                         color: '#bf5af2'},
    {id: 'agenda',        title: 'Agenda',                cat: 'Produtividade', desc: 'Compromissos da semana e avisos urgentes',  icon: 'x-office-calendar-symbolic',               color: '#ff9f0a'},
    {id: 'mail',          title: 'E-mail',                cat: 'Produtividade', desc: 'Mensagens não lidas das Contas Online',     icon: 'mail-unread-symbolic',                     color: '#0a84ff'},
    {id: 'notas',         title: 'Notas rápidas',         cat: 'Produtividade', desc: 'Bloco de notas salvo automaticamente',      icon: 'document-edit-symbolic',                   color: '#ffd60a'},
    {id: 'tarefas',       title: 'Tarefas (To-Do)',       cat: 'Produtividade', desc: 'Lista de tarefas em Markdown com contador', icon: 'checkbox-checked-symbolic',                color: '#30d158'},
    {id: 'clipboard',     title: 'Área de transferência', cat: 'Produtividade', desc: 'Histórico de textos, links, cores e fotos', icon: 'edit-paste-symbolic',                      color: '#64d2ff'},
    {id: 'pomodoro',      title: 'Pomodoro & Relógio',    cat: 'Produtividade', desc: 'Timer de foco com Não Perturbe e fusos',    icon: 'alarm-symbolic',                           color: '#ff453a'},
    {id: 'downloads',     title: 'Downloads (Dinâmico)',  cat: 'Produtividade', desc: 'Arquivos em andamento e recentes',          icon: 'folder-download-symbolic',                 color: '#0a84ff'},
    {id: 'reuniao',       title: 'Reunião (Dinâmico)',    cat: 'Produtividade', desc: 'Atalhos de mic/câmera e Espelho Rápido',    icon: 'audio-input-microphone-symbolic',          color: '#ff375f'},

    {id: 'wifi',          title: 'Wi-Fi, Rede, VPN e DNS', cat: 'Mídia & Rede',  desc: 'Wi-Fi, cabeada, velocidade ao vivo, IP, VPN e DNS', icon: 'network-wireless-symbolic',         color: '#0a84ff'},
    {id: 'clima',         title: 'Clima',                 cat: 'Mídia & Rede',  desc: 'Temperatura atual e previsão de 5 dias',    icon: 'weather-clear-symbolic',                   color: '#ffd60a'},
    {id: 'media',         title: 'Mídia (Dinâmico)',      cat: 'Mídia & Rede',  desc: 'Controles de música e vídeo com capa',      icon: 'audio-x-generic-symbolic',                 color: '#bf5af2'},
    {id: 'iptv',          title: 'IPTV · Canais & PiP',   cat: 'Mídia & Rede',  desc: 'Listas M3U, favoritos e player flutuante',  icon: 'tv-symbolic',                              color: '#ff375f'},
    {id: 'whatsapp',      title: 'WhatsApp (Dinâmico)',   cat: 'Mídia & Rede',  desc: 'Mensagens novas e atalho rápido',           icon: 'mail-unread-symbolic',                     color: '#30d158'},

    {id: 'galaxy',        title: 'Ecossistema Mobile',    cat: 'Dispositivos',  desc: 'Pixel/Galaxy, Buds, Watch, Desktop e Webcam 4K', icon: 'phone-symbolic',                     color: '#bf5af2'},
    {id: 'bluetooth',     title: 'Bluetooth',             cat: 'Dispositivos',  desc: 'Dispositivos pareados e bateria sem fio',   icon: 'bluetooth-active-symbolic',                color: '#0a84ff'},
    {id: 'monitores',     title: 'Monitores & Ultrawide', cat: 'Dispositivos',  desc: 'Brilho DDC/CI, Hz, Modo Mesa e 21:9',       icon: 'video-display-symbolic',                   color: '#5ac8fa'},
    {id: 'discos',        title: 'Discos e USB',          cat: 'Dispositivos',  desc: 'Pendrives, HDs, montagens e ejeção rápida', icon: 'drive-removable-media-symbolic',           color: '#ff9f0a'},
    {id: 'casa',          title: 'Casa (Home Assistant)', cat: 'Dispositivos',  desc: 'Luzes, tomadas, clima e câmeras',           icon: 'user-home-symbolic',                       color: '#ffd60a'},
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
        const order = ['logo', 'windowpill', 'taskbar', 'ultrawide', 'reuniao', 'downloads', 'landrop', 'flow', 'gdrive', 'fotos', 'discos', 'containers', 'devports', 'iptv', 'galaxy', 'monitores', 'monitor', 'media', 'pomodoro', 'agenda', 'clima', 'casa', 'whatsapp', 'notas', 'tarefas', 'clipboard', 'gemini', 'mail', 'notifications', 'wifi', 'bluetooth', 'sound', 'power', 'session', 'tray'];
        const toCreate = [
            ...order.filter(i => wanted.includes(i)),
            ...wanted.filter(i => !order.includes(i)),
        ];
        for (const id of toCreate) {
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

    // Menu de contexto ao clicar com o botão direito em qualquer parte da topbar
    // (espaços livres, lacunas entre ilhas, relógio, atividades, quickSettings, etc.).
    // Applets do ShellDeck, ícones da bandeja e extensões de terceiros preservam seus menus próprios.
    _setupPanelContextMenu() {
        const PANEL_CTX_ROLES = new Set([
            'activities', 'dateMenu', 'quickSettings', 'a11y',
            'keyboard', 'dwellClick', 'screenRecording', 'screenSharing',
            'shelldeck-sidepanel',
        ]);
        this._panelCtxMenu = null;
        this._panelCtxPressed = false;
        Main.panel.connectObject('captured-event', (_panel, ev) => {
            const tp = ev.type();
            if (tp === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === 3 && this._panelCtxPressed) {
                this._panelCtxPressed = false;
                return Clutter.EVENT_STOP;
            }
            if (tp !== Clutter.EventType.BUTTON_PRESS || ev.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            // Sempre zera antes de qualquer return (o grab modal do menu pode absorver o BUTTON_RELEASE anterior)
            this._panelCtxPressed = false;
            if (this._locked || Main.sessionMode.isLocked)
                return Clutter.EVENT_PROPAGATE;

            const target = global.stage.get_event_actor(ev) ?? ev.get_source?.();
            if (!target)
                return Clutter.EVENT_PROPAGATE;

            for (const applet of this._applets.values()) {
                if (target === applet || applet.contains?.(target))
                    return Clutter.EVENT_PROPAGATE;
            }

            for (const [role, ind] of Object.entries(Main.panel.statusArea)) {
                if (!ind || PANEL_CTX_ROLES.has(role))
                    continue;
                if (target === ind || ind.contains?.(target))
                    return Clutter.EVENT_PROPAGATE;
            }

            this._panelCtxPressed = true;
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
        const mi = new PopupMenu.PopupImageMenuItem('Adicionar / Gerenciar applets…', 'view-grid-symbolic');
        mi.connect('activate', () => {
            try { onDone?.(); } catch (_e) {}
            const [px, py] = global.get_pointer();
            this.openAppletPicker(px, py);
        });
        menu.addMenuItem(mi);
    }

    _closeAppletPicker(animate = false) {
        if (this._pickerGrab) {
            try { Main.popModal(this._pickerGrab); } catch (_e) {}
            this._pickerGrab = null;
        }
        const panel = this._picker;
        const blur = this._pickerBlur;
        this._picker = null;
        this._pickerBlur = null;
        if (!panel) {
            try { blur?.destroy?.(); } catch (_e) {}
            return;
        }
        const finish = () => {
            try { blur?.destroy?.(); } catch (_e) {}
            try { Main.layoutManager.removeChrome(panel); } catch (_e) {}
            try { panel.destroy(); } catch (_e) {}
        };
        if (animate && panel.get_stage()) {
            panel.ease({
                opacity: 0,
                scale_x: 0.94,
                scale_y: 0.94,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: finish,
            });
        } else {
            finish();
        }
    }

    openAppletPicker(clickX = 0, clickY = 0) {
        this._closeAppletPicker(false);
        this._closePanelContextMenu();
        for (const a of this._applets.values()) {
            try { a.closeMenu(); } catch (_e) {}
        }

        const initialList = this._settings.get_strv('applets');
        const activeIds = new Set(initialList);
        let dirty = false;

        const commitIfDirty = () => {
            if (!dirty)
                return;
            dirty = false;
            // Preserva a ordem dos já existentes e anexa novos ao final
            const kept = initialList.filter(id => activeIds.has(id));
            const added = [...activeIds].filter(id => !initialList.includes(id));
            this._settings.set_strv('applets', [...kept, ...added]);
        };

        const closeAndApply = (apply = true) => {
            this._closeAppletPicker(true);
            if (apply)
                commitIfDirty();
        };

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
        hdrCol.add_child(new St.Label({text: 'Galeria de Applets', style_class: 'sd-dw-picker-title'}));
        const subHdrLbl = new St.Label({
            text: `${activeIds.size} de ${APPLET_CATALOG.length} applets ativos na barra`,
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
        closeBtn.connect('clicked', () => closeAndApply(true));
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        const searchEntry = new St.Entry({
            hint_text: 'Buscar applet (ex.: google drive, clima, som, iptv, galaxy)…',
            style_class: 'sd-dw-search',
            x_expand: true,
            can_focus: true,
            reactive: true,
            primary_icon: new St.Icon({icon_name: 'system-search-symbolic', icon_size: 15, style_class: 'sd-dw-search-icon'}),
        });
        searchEntry.clutter_text.editable = true;
        panel.add_child(searchEntry);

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

        const footer = new St.BoxLayout({style_class: 'sd-dw-picker-footer', x_expand: true});
        const footerHint = new St.Label({
            text: 'Clique para ativar ou remover applets da barra superior',
            style_class: 'sd-dw-picker-sub',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const applyBtn = new St.Button({
            label: 'Aplicar',
            style_class: 'button sd-cc-pill sd-cc-pill-on',
            can_focus: true,
            visible: false,
        });
        applyBtn.connect('clicked', () => closeAndApply(true));
        footer.add_child(footerHint);
        footer.add_child(applyBtn);

        const syncHeaderMeta = () => {
            subHdrLbl.text = `${activeIds.size} de ${APPLET_CATALOG.length} applets ativos na barra`;
            applyBtn.visible = dirty;
        };

        const hexAlpha = (hex, a) => {
            const m = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
            if (!m) return `rgba(255, 255, 255, ${a})`;
            return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${a})`;
        };

        const makeIcon = item => {
            if (item.customSvg && this._extensionDir) {
                const f = this._extensionDir.get_child('assets').get_child(item.customSvg);
                if (f.query_exists(null))
                    return new St.Icon({gicon: new Gio.FileIcon({file: f}), icon_size: 16, style: `color: ${item.color};`});
            }
            return new St.Icon({icon_name: item.icon, icon_size: 16, style: `color: ${item.color};`});
        };

        const renderGrid = () => {
            grid.destroy_all_children();
            const q = searchEntry.get_text().trim();
            const fuzzy = this._settings?.get_boolean('fuzzy-search-enabled') ?? true;
            const filtered = APPLET_CATALOG.filter(item => {
                if (activeCat !== 'Todos' && item.cat !== activeCat)
                    return false;
                if (!q)
                    return true;
                return fuzzyMatch(`${item.title} ${item.desc} ${item.cat} ${item.id}`, q, fuzzy);
            });

            if (!filtered.length) {
                grid.add_child(new St.Label({
                    text: 'Nenhum applet encontrado para essa busca.',
                    style_class: 'casa-state',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                return;
            }

            for (let i = 0; i < filtered.length; i += 2) {
                const row = new St.BoxLayout({style_class: 'sd-dw-picker-row', x_expand: true});
                row.layout_manager.homogeneous = true;
                const slice = filtered.slice(i, i + 2);
                for (const item of slice) {
                    let isOn = activeIds.has(item.id);
                    const inner = new St.BoxLayout({style_class: 'sd-dw-tile-inner', x_expand: true});
                    const iconWrap = new St.Bin({
                        style_class: 'sd-dw-tile-icon',
                        style: `background-color: ${hexAlpha(item.color, 0.16)}; border: 1px solid ${hexAlpha(item.color, 0.30)};`,
                        y_align: Clutter.ActorAlign.CENTER,
                        child: makeIcon(item),
                    });
                    inner.add_child(iconWrap);
                    const col = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: 'sd-dw-picker-col',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    const lbl = new St.Label({text: item.title, style_class: 'sd-dw-tile-title'});
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    const sub = new St.Label({text: item.desc, style_class: 'sd-dw-tile-desc'});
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
                            activeIds.delete(item.id);
                            btn.remove_style_class_name('sd-dw-picker-tile-on');
                            badge.visible = false;
                        } else {
                            isOn = true;
                            activeIds.add(item.id);
                            btn.add_style_class_name('sd-dw-picker-tile-on');
                            badge.visible = true;
                        }
                        dirty = true;
                        syncHeaderMeta();
                    });
                    row.add_child(btn);
                }
                if (slice.length === 1)
                    row.add_child(new St.Widget({x_expand: true, reactive: false}));
                grid.add_child(row);
            }
        };

        searchEntry.clutter_text.connect('text-changed', () => renderGrid());

        for (const cat of APPLET_CATS) {
            const b = new St.Button({
                label: cat,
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
            let px = mon ? Math.round(mon.x + (mon.width - pw) / 2) : Math.round(clickX - pw / 2);
            let py = mon ? Math.round(mon.y + panelH + 18) : Math.round(clickY + 12);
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
                closeAndApply(true);
                return Clutter.EVENT_STOP;
            }
            if (pickerDrag) {
                if (t === Clutter.EventType.MOTION) {
                    const [mx, my] = ev.get_coords();
                    panel.set_position(Math.round(pickerDrag.wx + (mx - pickerDrag.sx)),
                        Math.round(pickerDrag.wy + (my - pickerDrag.sy)));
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
                if (mx < px || mx > px + pw || my < py || my > py + ph) {
                    closeAndApply(true);
                    return Clutter.EVENT_STOP;
                }
                const [hx, hy] = hdr.get_transformed_position();
                const [hw, hh] = hdr.get_transformed_size();
                const [cx, cy] = closeBtn.get_transformed_position();
                const [cw, ch] = closeBtn.get_transformed_size();
                const inClose = mx >= cx && mx <= cx + cw && my >= cy && my <= cy + ch;
                if (!inClose && mx >= hx && mx <= hx + hw && my >= hy && my <= hy + hh) {
                    const [wx, wy] = panel.get_position();
                    pickerDrag = {sx: mx, sy: my, wx, wy};
                    blur._root.visible = false;
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            try { searchEntry.grab_key_focus(); } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    _openPanelContextMenu(x) {
        this._closePanelContextMenu();
        try { Main.panel.menuManager.activeMenu?.close?.(false); } catch (_e) {}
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
            this._closePanelContextMenu();
            this._closeAppletPicker(false);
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
        Main.panel._leftBox.connectObject('notify::allocation', relayout, this._dynSigOwner);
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
        try { Main.panel._leftBox.disconnectObject(this._dynSigOwner); } catch (_e) {}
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
    // espaço vazio entre o Clima e os applets da direita — aparecendo só quando há evento.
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
        const lBox = panel._leftBox;
        const cBox = panel._centerBox;
        const rBox = panel._rightBox;
        if (!panel.get_stage() || !lBox?.get_stage() || !cBox?.get_stage() || !rBox?.get_stage())
            return;

        const boxSpan = box => {
            const [bx] = box.get_transformed_position();
            const [bw] = box.get_transformed_size();
            let minX = bx;
            let maxX = bx + bw;
            for (const ch of box.get_children()) {
                if (!ch.visible)
                    continue;
                const [x] = ch.get_transformed_position();
                const [w] = ch.get_transformed_size();
                if (!Number.isFinite(x) || !Number.isFinite(w) || w <= 0)
                    continue;
                if (x < minX) minX = x;
                if (x + w > maxX) maxX = x + w;
            }
            return {left: minX, right: maxX};
        };

        const lSpan = boxSpan(lBox);
        const cSpan = boxSpan(cBox);
        const rSpan = boxSpan(rBox);
        const [, py] = panel.get_transformed_position();
        const [, ph] = panel.get_transformed_size();
        if (!Number.isFinite(lSpan.right) || !Number.isFinite(cSpan.left) || !Number.isFinite(rSpan.left) || !Number.isFinite(py))
            return;

        const [, natW] = dock.get_preferred_width(-1);
        const dw = Math.max(dock.width || 0, Math.ceil(natW || 0));
        const margin = 8;

        const rightGapLeft = cSpan.right + margin;
        const rightGapRight = rSpan.left - margin;
        const rightGapW = rightGapRight - rightGapLeft;

        const leftGapLeft = lSpan.right + margin;
        const leftGapRight = cSpan.left - margin;
        const leftGapW = leftGapRight - leftGapLeft;

        let targetX;
        if (rightGapW >= dw) {
            targetX = Math.round(rightGapLeft + (rightGapW - dw) / 2);
        } else if (leftGapW >= dw) {
            // Se o vão direito encolheu (ex.: Music Pill tocando), move automaticamente para o vão esquerdo
            targetX = Math.round(leftGapLeft + (leftGapW - dw) / 2);
        } else if (leftGapW > rightGapW) {
            targetX = Math.round(Math.max(leftGapLeft, leftGapRight - dw));
        } else {
            targetX = Math.round(Math.max(rightGapLeft, rightGapRight - dw));
        }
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
            const parsed = JSON.parse(this._settings.get_string('layout'));
            saved = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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
            const parsed = JSON.parse(this._settings.get_string('layout'));
            saved = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch (_e) {
            saved = {};
        }
        const boxes = this._boxes();
        const dynPill = this._settings.get_boolean('dynamic-applets-pill');
        const dynSet = this._getDynamicSet();
        const withSaved = this.applets
            .filter(a => Number.isFinite(saved[a.appletId]?.i) && a.appletId !== 'tray' && !(dynPill && dynSet.has(a.appletId)))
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
            const parsed = JSON.parse(this._settings.get_string('layout'));
            saved = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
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
            this._closeAppletPicker(false);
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
