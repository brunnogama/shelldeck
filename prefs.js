import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {loadMetadata} from './lib/embedded.js';
import {clearImported, getImportedStats, importTakeoutFile, readMemory, saveMemory} from './lib/geminiMemory.js';
import {getJson} from './lib/http.js';
import {HaClient, groupEntitiesByDevice, loadConfig, loadUrl, saveConfig, shortSubName} from './lib/casa/ha.js';
import {
    BUDS_ANC_MODES,
    BUDS_EQ_PRESETS,
    CAM_FACINGS,
    CAM_SIZES,
    DEX_PRESETS,
    MULTICONTROL_EDGES,
    MULTICONTROL_MODES,
    V4L2_SETUP_CMD,
    isLocalSyncthingUrl,
    parsePinnedApps,
} from './lib/galaxyConfig.js';
import {
    DOWNLOADS_STACK_KEY,
    STACK_ICONS,
    defaultStackIcon,
    getCustomStackIcon,
    resolveStackIcon,
    saveStackIcon,
} from './lib/stackIcons.js';
import {
    FOLDER_COLORS,
    addAppToFolder,
    createAppFolder,
    deleteAppFolder,
    migrateWorkspacesToFolders,
    moveAppFolder,
    readAppFolders,
    removeAppFromFolder,
    updateAppFolder,
} from './lib/appFoldersStore.js';
import {PROFILES} from './lib/profilesStore.js';

const APPLETS = [
    ['logo', 'Menu do logo (sistema e atualizações)', 'Logo do Fedora com atalhos e atualização do sistema; pulsa quando há atualização'],
    ['windowpill', 'Pílula de Contexto e Janela Ativa', 'Mostra o perfil ativo (Pessoal/Estudo/Trabalho) e a janela em foco no topo esquerdo; scroll ajusta opacidade e clique abre ações rápidas'],
    ['monitor', 'Monitor do sistema', 'CPU, memória, temperatura e processos mais pesados'],
    ['taskbar', 'Barra de tarefas por área de trabalho', 'Apps abertos agrupados por área de trabalho; arraste um ícone para mover a janela de área'],
    ['vpndns', 'VPN e DNS', 'Estado de cada VPN (interface, IP, gateway) e os servidores DNS em uso'],
    ['monitores', 'Monitores externos e Ultrawide', 'Só aparece com monitor conectado: brilho, contraste, HDMI/DP (DDC/CI), Hz, Modo Mesa e layouts Ultrawide 21:9 + Modo Foco'],
    ['pomodoro', 'Pomodoro e relógio mundial', 'Timer de foco na barra com Não perturbe automático e fuso horário de cidades'],
    ['downloads', 'Downloads', 'Arquivos em andamento e recentes da pasta Downloads, com aviso ao concluir'],
    ['landrop', 'Transferência LAN (Fedora ↔ Fedora)', 'Descoberta automática na rede local, envio de qualquer arquivo/pasta e menu "Enviar para" no Nautilus'],
    ['flow', 'Flow (Teclado & Mouse entre PCs)', 'Compartilha mouse e teclado como se o outro Fedora fosse um segundo monitor (KVM Rede padrão + Logitech MX Easy-Switch)'],
    ['gdrive', 'Google Drive', 'Sincronização bidirecional via rclone com pastas sob demanda (offline / apenas online) e links rápidos'],
    ['discos', 'Discos e montagens', 'Pendrives, HDs externos, montagens de rede com ejeção em 1 clique e espaço livre'],
    ['containers', 'Containers e serviços', 'Containers Podman/Docker e serviços systemd favoritos com ligar/parar'],
    ['devports', 'Portas Locais (Dev HUD)', 'Detecta servidores locais (3000, 5173, 8000, 5432…) para abrir, copiar URL ou matar PID'],
    ['iptv', 'IPTV & Player PiP', 'Listas .m3u/.m3u8, logos personalizados, favoritos e player nativo flutuante com encaixe em cantos, Ultrawide e múltiplos monitores'],
    ['galaxy', 'Ecossistema Mobile (Pixel · Galaxy · Buds · Watch)', 'Hub unificado adaptativo: baterias em anéis, Modo Desktop/DeX, Webcam 4K, ANC dos Buds e Saúde do Watch'],
    ['reuniao', 'Reunião (Teams e Meet)', 'Atalhos para silenciar o microfone e ligar/desligar a câmera'],
    ['agenda', 'Avisos da agenda', 'Ícone de calendário com os compromissos da semana; pulsa no aviso urgente até você dar "Ciente"'],
    ['clima', 'Clima', 'Temperatura na barra e previsão de 5 dias (Open-Meteo)'],
    ['rede', 'Rede e VPN', 'Velocidade ao vivo, IP local/público e liga/desliga de VPN'],
    ['whatsapp', 'WhatsApp', 'Mensagens novas (lidas das notificações do app) e atalho para abrir'],
    ['notas', 'Notas rápidas', 'Bloco de notas salvo automaticamente'],
    ['tarefas', 'Tarefas (To-Do)', 'Lista de tarefas em Markdown com contador na barra e sincronização pela pasta das Notas'],
    ['clipboard', 'Área de transferência', 'Histórico nativo (textos, links, cores e imagens) com Super+V, modo privado e KDE Connect/GSConnect'],
    ['gemini', 'Gemini (IA rápida)', 'Balão de perguntas na barra conectado à sua conta Google paga (Gemini CLI) ou chave API no Keyring'],
    ['casa', 'Casa (Home Assistant)', 'Luzes, tomadas, clima, câmeras e mais, direto da barra'],
    ['mail', 'E-mail', 'Não lidos no topo e lidos abaixo, das Contas Online'],
    ['notifications', 'Notificações (sino)', 'Não perturbe e lista de notificações'],
    ['wifi', 'Wi-Fi e rede', 'Redes disponíveis, rede conectada, cabeada e VPN'],
    ['bluetooth', 'Bluetooth e periféricos', 'Dispositivos Bluetooth pareados/conectados e bateria de periféricos sem fio'],
    ['sound', 'Som', 'Volume, microfone e dispositivos'],
    ['power', 'Energia, bateria e tela', 'Bateria, modo de energia, brilho, saúde e limite de carga (60/80/100%), e tela/teclado'],
    ['media', 'Mídia', 'Controles do player (Spotify, navegador…) com título e capa'],
    ['tray', 'Bandeja (agrupar ícones)', 'Botão que esconde/mostra os ícones da bandeja, como o Veil'],
    ['session', 'Sessão', 'Bloquear, suspender, reiniciar, desligar e sair'],
];

// ---------- helpers de linhas ----------
// Escapa '&', '<' e '>' pois Adw.PreferencesGroup e Adw.ActionRow interpretam Pango markup
function escMarkup(s) {
    return s ? GLib.markup_escape_text(String(s), -1) : '';
}

function stripAccents(s) {
    return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function unescapeMarkup(s) {
    return String(s || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function shortcutRow(settings, key, title, subtitle = '', presets = []) {
    const cur = (settings.get_strv(key)?.[0] || '').trim();
    const row = new Adw.EntryRow({
        title: escMarkup(title),
        text: cur,
        show_apply_button: true,
    });
    if (subtitle)
        row.set_tooltip_text(subtitle);

    const applyVal = raw => {
        const val = (raw || '').trim();
        if (!val) {
            row.remove_css_class('error');
            settings.set_strv(key, []);
            return;
        }
        try {
            const [ok, keyval] = Gtk.accelerator_parse(val);
            if (!ok || !keyval) {
                row.add_css_class('error');
                return;
            }
        } catch (_e) {}
        row.remove_css_class('error');
        const extras = (settings.get_strv(key) || []).slice(1).filter(x => x && x !== val);
        settings.set_strv(key, [val, ...extras]);
    };
    row.connect('apply', () => applyVal(row.text));
    row.connect('changed', () => row.remove_css_class('error'));

    if (presets.length) {
        const menu = new Gio.Menu();
        const grp = new Gio.SimpleActionGroup();
        presets.forEach(([accel, label], i) => {
            const act = new Gio.SimpleAction({name: `p${i}`});
            act.connect('activate', () => {
                row.text = accel;
                applyVal(accel);
            });
            grp.add_action(act);
            menu.append(label, `sc.p${i}`);
        });
        row.insert_action_group('sc', grp);
        const btn = new Gtk.MenuButton({
            icon_name: 'go-down-symbolic',
            valign: Gtk.Align.CENTER,
            menu_model: menu,
            tooltip_text: 'Escolher atalho pronto',
        });
        btn.add_css_class('flat');
        row.add_suffix(btn);
    }
    return row;
}

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title: escMarkup(title), subtitle: escMarkup(subtitle)});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title: escMarkup(title),
        subtitle: escMarkup(subtitle),
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function comboRow(settings, key, title, options, subtitle = '') {
    const row = new Adw.ComboRow({
        title: escMarkup(title),
        subtitle: escMarkup(subtitle),
        model: Gtk.StringList.new(options.map(o => o[1])),
    });
    row.selected = Math.max(0, options.findIndex(o => o[0] === settings.get_string(key)));
    row.connect('notify::selected', () => settings.set_string(key, options[row.selected][0]));
    return row;
}

// Reúne os grupos de várias páginas em uma só, com um título por página original.
function mergePages(pages, title, icon) {
    const merged = new Adw.PreferencesPage({title, icon_name: icon});
    const findGroups = (widget, out) => {
        for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
            if (c instanceof Adw.PreferencesGroup)
                out.push(c);
            else
                findGroups(c, out);
        }
        return out;
    };
    for (const page of pages) {
        const groups = findGroups(page, []);
        if (!groups.length)
            continue;
        if (pages.length > 1)
            merged.add(new Adw.PreferencesGroup({title: escMarkup(`── ${page.title} ──`)}));
        for (const group of groups) {
            page.remove(group);
            merged.add(group);
        }
    }
    return merged;
}

function newPage(host, title, icon) {
    const page = new Adw.PreferencesPage({title, icon_name: icon});
    host.add(page);
    return page;
}

function newGroup(page, title, description = '') {
    const group = new Adw.PreferencesGroup({
        title: escMarkup(title),
        description: escMarkup(description),
    });
    page.add(group);
    return group;
}

export default class ShellDeckPrefs extends ExtensionPreferences {
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(1100, 700);
        this._window = window;

        // Menu lateral (em vez das abas): uma lista à esquerda e a página à direita.
        const shell = this._buildShell(window);
        const host = {add: page => shell.addPage(page)};
        // as páginas do Music Pill e do Blur my Shell fazem parte do Meny: entram junto com as demais
        const emb = await this._loadEmbedded(window);

        shell.section = 'Geral';
        const geral = newPage(host, 'Visão geral', 'preferences-system-symbolic');
        const dockPage = newPage(host, 'Dock', 'view-grid-symbolic');
        const sidePanelPage = newPage(host, 'Painel Lateral', 'sidebar-show-right-symbolic');
        const desktopPage = newPage(host, 'Desktop', 'preferences-desktop-wallpaper-symbolic');
        if (emb['hotCornersEngine'])
            shell.addPage(emb['hotCornersEngine']);
        shell.section = 'Ecossistema';
        const galaxyHubPage = newPage(host, 'Ecossistema (Hub)', 'starred-symbolic');
        const galaxyS26Page = newPage(host, 'Smartphone', 'phone-symbolic');
        const galaxyBudsPage = newPage(host, 'Fones (Buds)', 'audio-headphones-symbolic');
        const galaxyWatchPage = newPage(host, 'Smartwatch', 'alarm-symbolic');

        shell.section = 'Experiência & UI';
        const launcherPage = newPage(host, 'Launcher (Super)', 'system-search-symbolic');
        const windowsPage = newPage(host, 'Janelas & Foco', 'focus-windows-symbolic');
        const cursorPage = newPage(host, 'Cursor, Radial & Shelf', 'input-keyboard-symbolic');
        const liveHudPage = newPage(host, 'Ilha Dinâmica & HUD', 'audio-x-generic-symbolic');
        const smartPrintPage = newPage(host, 'Captura (Print + OCR)', 'camera-photo-symbolic');
        const clockBriefPage = newPage(host, 'Relógio & Resumo', 'preferences-system-time-symbolic');
        const wsEnvPage = newPage(host, 'Overview & Workspaces', 'preferences-desktop-wallpaper-symbolic');

        shell.section = 'Temas';
        const estilo = newPage(host, 'Estilo dos menus', 'applications-graphics-symbolic');
        const barra = newPage(host, 'Barra', 'preferences-desktop-appearance-symbolic');
        const notificacoes = newPage(host, 'Notificações', 'preferences-system-notifications-symbolic');
        if (emb['blur-my-shell'])
            shell.addPage(emb['blur-my-shell']);
        const login = newPage(host, 'Bloqueio & Login', 'system-lock-screen-symbolic');

        shell.section = 'Sistema';
        const sync = newPage(host, 'Sincronização', 'emblem-synchronizing-symbolic');
        const sistema = newPage(host, 'Sistema', 'computer-symbolic');

        this._buildGeral(geral, settings);
        this._buildDock(dockPage, settings);
        this._buildSidePanel(sidePanelPage, settings);
        this._buildDesktopWidgets(desktopPage, settings);
        this._buildGalaxyHub(galaxyHubPage, settings);
        this._buildGalaxyS26(galaxyS26Page, settings);
        this._buildGalaxyBuds(galaxyBudsPage, settings);
        this._buildGalaxyWatch(galaxyWatchPage, settings);
        this._buildLauncher(launcherPage, settings);
        this._buildWindowsFocus(windowsPage, settings);
        this._buildCursorRadialShelf(cursorPage, settings);
        this._buildLiveHud(liveHudPage, settings);
        this._buildSmartPrint(smartPrintPage, settings);
        this._buildClockBrief(clockBriefPage, settings);
        this._buildWorkspaceEnv(wsEnvPage, settings);
        this._buildEstilo(estilo, settings);
        this._buildBarra(barra, settings);
        this._buildNotificacoes(notificacoes, settings);
        this._buildLogin(login, settings);
        this._buildSync(sync, settings);
        this._buildSistema(sistema, settings);

        // Submenu dedicado "Applets": todos os applets em ordem alfabética com suas configurações
        this._buildAllAppletsSubmenu(shell, settings, emb);
        window.set_resizable(true);
        window.set_default_size(1160, 740); // o Blur my Shell redimensiona a janela
        window.search_enabled = false;
        shell.buildSearchIndex();
        shell.selectFirst();
    }

    /**
     * Troca o conteúdo da janela por um painel dividido: menu lateral à
     * esquerda (com busca global e agrupado por seção) e as páginas à direita,
     * com botão explícito para maximizar/restaurar a janela.
     */
    _buildShell(window) {
        const stack = new Gtk.Stack({transition_type: Gtk.StackTransitionType.CROSSFADE, hexpand: true, vexpand: true});
        const title = new Adw.WindowTitle({title: '', subtitle: ''});
        const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
        list.add_css_class('navigation-sidebar');

        const searchList = new Gtk.ListBox({
            selection_mode: Gtk.SelectionMode.SINGLE,
            activate_on_single_click: true,
        });
        searchList.add_css_class('navigation-sidebar');

        const appletsList = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
        appletsList.add_css_class('navigation-sidebar');

        const appletsBackBtn = new Gtk.Button({
            halign: Gtk.Align.START,
            margin_start: 8,
            margin_end: 8,
            margin_top: 4,
            margin_bottom: 4,
        });
        appletsBackBtn.add_css_class('flat');
        const backBox = new Gtk.Box({spacing: 6});
        backBox.append(new Gtk.Image({icon_name: 'go-previous-symbolic'}));
        backBox.append(new Gtk.Label({label: 'Voltar · Applets'}));
        appletsBackBtn.set_child(backBox);

        const appletsPane = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, vexpand: true});
        appletsPane.append(appletsBackBtn);
        appletsPane.append(new Gtk.Separator({orientation: Gtk.Orientation.HORIZONTAL}));
        appletsPane.append(new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: appletsList,
        }));

        const sideStack = new Gtk.Stack({transition_type: Gtk.StackTransitionType.SLIDE_LEFT_RIGHT, vexpand: true});
        sideStack.add_named(new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: list,
        }), 'nav');
        sideStack.add_named(appletsPane, 'applets');
        sideStack.add_named(new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: searchList,
        }), 'search');

        appletsBackBtn.connect('clicked', () => {
            sideStack.set_visible_child_name('nav');
        });

        const searchEntry = new Gtk.SearchEntry({
            placeholder_text: 'Buscar configuração…',
            hexpand: true,
            margin_start: 10,
            margin_end: 10,
            margin_top: 4,
            margin_bottom: 6,
        });

        const sideHeader = new Adw.HeaderBar();
        sideHeader.set_title_widget(new Adw.WindowTitle({title: 'ShellDeck', subtitle: 'Configurações'}));
        const sideView = new Adw.ToolbarView();
        sideView.add_top_bar(sideHeader);
        sideView.add_top_bar(searchEntry);
        sideView.set_content(sideStack);

        const contentHeader = new Adw.HeaderBar();
        contentHeader.set_title_widget(title);
        // Botão explícito de Maximizar / Restaurar (funciona mesmo quando button-layout oculta maximize)
        const maxBtn = new Gtk.Button({
            icon_name: window.is_maximized() ? 'window-restore-symbolic' : 'window-maximize-symbolic',
            tooltip_text: 'Maximizar / Restaurar janela',
            valign: Gtk.Align.CENTER,
        });
        maxBtn.add_css_class('flat');
        maxBtn.connect('clicked', () => {
            if (window.is_maximized())
                window.unmaximize();
            else
                window.maximize();
        });
        const maxSig = window.connect('notify::maximized', () => {
            maxBtn.icon_name = window.is_maximized() ? 'window-restore-symbolic' : 'window-maximize-symbolic';
        });
        window.connect('destroy', () => {
            try { window.disconnect(maxSig); } catch (_e) {}
        });
        contentHeader.pack_end(maxBtn);

        const contentView = new Adw.ToolbarView();
        contentView.add_top_bar(contentHeader);
        contentView.set_content(stack);

        const split = new Adw.NavigationSplitView({
            min_sidebar_width: 240, max_sidebar_width: 310, sidebar_width_fraction: 0.27,
            sidebar: new Adw.NavigationPage({title: 'ShellDeck', child: sideView}),
            content: new Adw.NavigationPage({title: 'Configurações', child: contentView}),
        });

        // Atalho Ctrl+F na janela foca a busca de configurações
        const keyCtl = new Gtk.EventControllerKey();
        keyCtl.connect('key-pressed', (_c, keyval, _kc, state) => {
            if ((state & Gdk.ModifierType.CONTROL_MASK) !== 0 &&
                (keyval === Gdk.KEY_f || keyval === Gdk.KEY_F)) {
                searchEntry.grab_focus();
                return true;
            }
            return false;
        });
        window.add_controller(keyCtl);

        list.set_header_func((row, before) => {
            if (!before || before._section !== row._section) {
                const label = new Gtk.Label({label: row._section, xalign: 0});
                label.add_css_class('heading');
                label.add_css_class('dim-label');
                label.set_margin_top(row._section === this._firstSection ? 6 : 14);
                label.set_margin_bottom(4);
                label.set_margin_start(12);
                row.set_header(label);
            } else {
                row.set_header(null);
            }
        });

        let count = 0;
        const rows = [];
        const pageMeta = [];
        let searchIndex = [];

        const collectWidgets = (widget, pageInfo, groupTitle = '') => {
            if (!widget) return;
            if (widget instanceof Adw.PreferencesGroup) {
                const gt = unescapeMarkup(widget.title || '');
                const gd = unescapeMarkup(widget.description || '');
                if (gt) {
                    searchIndex.push({
                        ...pageInfo,
                        title: gt,
                        sub: gd || `${pageInfo.section} · ${pageInfo.title}`,
                        hay: stripAccents(`${gt} ${gd} ${pageInfo.title} ${pageInfo.section}`),
                        widget,
                    });
                }
                for (let c = widget.get_first_child(); c; c = c.get_next_sibling())
                    collectWidgets(c, pageInfo, gt);
                return;
            }
            if (widget instanceof Adw.PreferencesRow) {
                const rt = unescapeMarkup(widget.title || '');
                const rs = typeof widget.subtitle === 'string' ? unescapeMarkup(widget.subtitle) : '';
                if (rt) {
                    searchIndex.push({
                        ...pageInfo,
                        title: rt,
                        sub: rs || (groupTitle ? `${pageInfo.title} · ${groupTitle}` : `${pageInfo.section} · ${pageInfo.title}`),
                        hay: stripAccents(`${rt} ${rs} ${groupTitle} ${pageInfo.title} ${pageInfo.section}`),
                        widget,
                    });
                }
            }
            for (let c = widget.get_first_child?.(); c; c = c.get_next_sibling?.())
                collectWidgets(c, pageInfo, groupTitle);
        };

        const openPageByRow = (navRow, focusWidget = null) => {
            if (!navRow) return;
            if (navRow._isAppletRow) {
                sideStack.set_visible_child_name('applets');
                appletsList.select_row(navRow);
            } else {
                sideStack.set_visible_child_name('nav');
                list.select_row(navRow);
            }
            stack.set_visible_child_name(navRow._name);
            title.title = navRow._title;
            title.subtitle = navRow._section;
            split.show_content = true;
            if (focusWidget) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    try { focusWidget.grab_focus(); } catch (_e) {}
                    return GLib.SOURCE_REMOVE;
                });
            }
        };

        const updateSearch = () => {
            const raw = searchEntry.text.trim();
            if (!raw) {
                sideStack.set_visible_child_name('nav');
                return;
            }
            sideStack.set_visible_child_name('search');
            let child;
            while ((child = searchList.get_first_child()))
                searchList.remove(child);

            const terms = stripAccents(raw).split(/\s+/).filter(Boolean);
            const matches = searchIndex.filter(it => terms.every(t => it.hay.includes(t))).slice(0, 40);

            if (!matches.length) {
                const empty = new Gtk.Label({
                    label: 'Nenhuma configuração encontrada',
                    margin_top: 18,
                    margin_bottom: 18,
                    margin_start: 12,
                    margin_end: 12,
                });
                empty.add_css_class('dim-label');
                searchList.append(new Gtk.ListBoxRow({activatable: false, selectable: false, child: empty}));
                return;
            }

            for (const m of matches) {
                const box = new Gtk.Box({
                    orientation: Gtk.Orientation.VERTICAL,
                    spacing: 2,
                    margin_top: 6,
                    margin_bottom: 6,
                    margin_start: 10,
                    margin_end: 10,
                });
                const tLbl = new Gtk.Label({label: m.title, xalign: 0, ellipsize: 3});
                tLbl.add_css_class('heading');
                const sLbl = new Gtk.Label({label: `${m.section} → ${m.pageTitle}`, xalign: 0, ellipsize: 3});
                sLbl.add_css_class('caption');
                sLbl.add_css_class('dim-label');
                box.append(tLbl);
                box.append(sLbl);
                const r = new Gtk.ListBoxRow({child: box});
                r._match = m;
                searchList.append(r);
            }
        };

        searchEntry.connect('search-changed', updateSearch);
        searchEntry.connect('stop-search', () => { searchEntry.text = ''; });
        searchList.connect('row-activated', (_l, row) => {
            if (!row?._match) return;
            openPageByRow(row._match.navRow, row._match.widget);
        });

        const appletRows = [];
        let appletsEntryRow = null;
        let appletsCountLbl = null;

        const ensureAppletsEntry = () => {
            if (appletsEntryRow)
                return;
            const box = new Gtk.Box({spacing: 10, margin_top: 8, margin_bottom: 8, margin_start: 8, margin_end: 8});
            box.append(new Gtk.Image({icon_name: 'view-grid-symbolic'}));
            box.append(new Gtk.Label({label: 'Applets', xalign: 0, hexpand: true, ellipsize: 3}));
            appletsCountLbl = new Gtk.Label({label: '0', xalign: 1});
            appletsCountLbl.add_css_class('caption');
            appletsCountLbl.add_css_class('dim-label');
            box.append(appletsCountLbl);
            box.append(new Gtk.Image({icon_name: 'go-next-symbolic'}));
            appletsEntryRow = new Gtk.ListBoxRow({child: box, selectable: false});
            appletsEntryRow._section = 'Applets';
            appletsEntryRow._isAppletsLauncher = true;
            list.append(appletsEntryRow);
        };

        const shell = {
            section: 'ShellDeck',
            addPage: page => {
                // remove o símbolo de origem ("♪ ", "⧉ ") do título: a seção já identifica
                const clean = (page.title ?? '').replace(/^[♪⧉]\s*/, '') || 'Página';
                const name = `p${count++}`;
                stack.add_named(page, name);

                const box = new Gtk.Box({spacing: 10, margin_top: 8, margin_bottom: 8, margin_start: 8, margin_end: 8});
                box.append(new Gtk.Image({icon_name: page.icon_name || 'preferences-system-symbolic'}));
                box.append(new Gtk.Label({label: clean, xalign: 0, hexpand: true, ellipsize: 3}));
                const row = new Gtk.ListBoxRow({child: box});
                row._section = shell.section;
                row._name = name;
                row._title = clean;
                this._firstSection ??= shell.section;
                list.append(row);
                rows.push(row);
                pageMeta.push({page, navRow: row, pageTitle: clean, title: clean, section: shell.section});
            },
            addAppletPage: page => {
                ensureAppletsEntry();
                const clean = (page.title ?? '').replace(/^[♪⧉]\s*/, '') || 'Applet';
                const name = `p${count++}`;
                stack.add_named(page, name);

                const box = new Gtk.Box({spacing: 10, margin_top: 7, margin_bottom: 7, margin_start: 8, margin_end: 8});
                box.append(new Gtk.Image({icon_name: page.icon_name || 'view-grid-symbolic'}));
                box.append(new Gtk.Label({label: clean, xalign: 0, hexpand: true, ellipsize: 3}));
                const row = new Gtk.ListBoxRow({child: box});
                row._section = 'Applets';
                row._name = name;
                row._title = clean;
                row._isAppletRow = true;
                appletsList.append(row);
                appletRows.push(row);
                if (appletsCountLbl)
                    appletsCountLbl.label = String(appletRows.length);
                pageMeta.push({page, navRow: row, pageTitle: clean, title: clean, section: 'Applets'});
            },
            buildSearchIndex: () => {
                searchIndex = [];
                for (const pm of pageMeta) {
                    searchIndex.push({
                        ...pm,
                        sub: pm.section,
                        hay: stripAccents(`${pm.pageTitle} ${pm.section}`),
                        widget: null,
                    });
                    collectWidgets(pm.page, pm);
                }
            },
            selectFirst: () => {
                if (rows[0])
                    list.select_row(rows[0]);
            },
        };

        list.connect('row-activated', (_l, row) => {
            if (row?._isAppletsLauncher) {
                sideStack.set_visible_child_name('applets');
                if (appletRows[0] && !appletsList.get_selected_row())
                    appletsList.select_row(appletRows[0]);
            }
        });

        list.connect('row-selected', (_l, row) => {
            if (!row || row._isAppletsLauncher)
                return;
            appletsList.unselect_all();
            stack.set_visible_child_name(row._name);
            title.title = row._title;
            title.subtitle = row._section;
            split.show_content = true;
        });

        appletsList.connect('row-selected', (_l, row) => {
            if (!row)
                return;
            list.unselect_all();
            stack.set_visible_child_name(row._name);
            title.title = row._title;
            title.subtitle = row._section;
            split.show_content = true;
        });

        try {
            window.set_content(split);
        } catch (e) {
            console.error(`[meny] menu lateral indisponível, usando abas: ${e.message}`);
            shell.addPage = page => window.add(page);
            shell.addAppletPage = page => window.add(page);
            shell.buildSearchIndex = () => {};
            shell.selectFirst = () => {};
        }
        return shell;
    }

    // ---------------- Geral ----------------
    _buildGeral(page, settings) {
        const APPLET_ICONS = {
            logo: 'start-here-symbolic',
            monitor: 'utilities-system-monitor-symbolic',
            taskbar: 'focus-windows-symbolic',
            vpndns: 'network-vpn-symbolic',
            monitores: 'video-display-symbolic',
            pomodoro: 'alarm-symbolic',
            downloads: 'folder-download-symbolic',
            landrop: 'send-to-symbolic',
            flow: 'input-mouse-symbolic',
            gdrive: 'folder-remote-symbolic',
            discos: 'drive-removable-media-symbolic',
            containers: 'application-x-executable-symbolic',
            devports: 'utilities-terminal-symbolic',
            iptv: 'tv-symbolic',
            galaxy: 'starred-symbolic',
            reuniao: 'audio-input-microphone-symbolic',
            agenda: 'x-office-calendar-symbolic',
            clima: 'weather-few-clouds-symbolic',
            rede: 'network-transmit-receive-symbolic',
            whatsapp: 'mail-unread-symbolic',
            notas: 'document-edit-symbolic',
            tarefas: 'checkbox-checked-symbolic',
            clipboard: 'edit-paste-symbolic',
            gemini: 'starred-symbolic',
            casa: 'user-home-symbolic',
            mail: 'mail-unread-symbolic',
            notifications: 'preferences-system-notifications-symbolic',
            wifi: 'network-wireless-symbolic',
            bluetooth: 'bluetooth-active-symbolic',
            sound: 'audio-volume-high-symbolic',
            power: 'battery-good-symbolic',
            media: 'audio-x-generic-symbolic',
            tray: 'view-more-horizontal-symbolic',
            session: 'system-shutdown-symbolic',
        };
        const applets = newGroup(page, 'Ícones da barra',
            'Cada ícone é um applet com menu próprio. Arraste-os com o mouse na barra para reposicionar.');
        for (const [id, title, subtitle] of APPLETS) {
            const row = new Adw.SwitchRow({
                title: escMarkup(title),
                subtitle: escMarkup(subtitle),
            });
            row.add_prefix(new Gtk.Image({
                icon_name: APPLET_ICONS[id] || 'view-grid-symbolic',
                pixel_size: 16,
            }));
            row.active = settings.get_strv('applets').includes(id);
            row.connect('notify::active', () => {
                const set = new Set(settings.get_strv('applets'));
                if (row.active)
                    set.add(id);
                else
                    set.delete(id);
                settings.set_strv('applets', [...set]);
            });
            applets.add(row);
        }

        const embutidas = newGroup(page, 'Recursos do ShellDeck',
            'Tudo vem dentro do ShellDeck, não precisa instalar nada. Desligue o que não quiser usar; os ajustes de cada um ficam nas páginas do menu lateral.');
        embutidas.add(switchRow(settings, 'embed-bms', 'Desfoque (Blur my Shell)',
            'Desfoca menus, diálogos (encerrar sessão) e notificações com cantos arredondados'));
        embutidas.add(switchRow(settings, 'embed-bti', 'Ícones de aplicativos na bandeja',
            'Mostra ícones de apps em segundo plano (Telegram, Discord, Teams…) integrados ao ShellDeck'));
        embutidas.add(switchRow(settings, 'embed-music-pill', 'Music Pill',
            'Player em formato de pílula'));
        embutidas.add(switchRow(settings, 'embed-hot-corners', 'Cantos e Bordas',
            'Ações personalizadas ao encostar ou clicar nos cantos e bordas da tela (inclui abrir o Painel Lateral)'));

        const comp = newGroup(page, 'Comportamento');
        comp.add(switchRow(settings, 'drag-enabled', 'Arrastar e soltar',
            'Segure o botão sobre um ícone e arraste para a esquerda, centro ou direita'));
        comp.add(switchRow(settings, 'hide-quick-settings', 'Ocultar totalmente o menu padrão do GNOME',
            'Esconde completamente o botão padrão do sistema (incluindo ícones nativos de câmera, microfone e localização)'));

        const dynGroup = newGroup(page, 'Applets Dinâmicos (Pílula Central)',
            'Os applets escolhidos abaixo ficam no espaço dinâmico ao lado do Clima, aparecem somente quando há evento ativo e abrem direto no conteúdo (sem barra de título).');
        dynGroup.add(switchRow(settings, 'dynamic-applets-pill', 'Ativar área de applets dinâmicos',
            'Exibe os applets dinâmicos numa pílula destacada entre o Clima e os demais applets'));

        const DYN_CHOICES = [
            ['whatsapp',      'WhatsApp / Mensagens',  'Aparece quando há mensagens novas'],
            ['reuniao',       'Reunião (Mic e Câmera)','Aparece quando microfone ou câmera está ativo'],
            ['downloads',     'Downloads recentes',    'Aparece quando um arquivo novo é baixado'],
            ['media',         'Mídia (Música / Vídeo)','Aparece quando há reprodução ativa'],
            ['monitores',     'Monitores',             'Aparece quando há múltiplos monitores conectados'],
            ['mail',          'E-mail',                'Aparece quando há e-mails não lidos'],
            ['agenda',        'Agenda',                'Aparece quando há compromissos próximos'],
            ['pomodoro',      'Pomodoro',              'Aparece enquanto o temporizador está rodando'],
            ['casa',          'Casa (Home Assistant)', 'Aparece quando há dispositivos ligados ou alertas'],
            ['galaxy',        'Ecossistema Mobile',    'Aparece quando smartphone/Buds/Watch está conectado'],
            ['discos',        'Discos e USB',          'Aparece quando há pendrive ou disco externo'],
        ];
        const dynExp = new Adw.ExpanderRow({
            title: 'Escolher applets dinâmicos',
            subtitle: 'Adicione ou remova quais applets se comportam como dinâmicos',
        });
        const updateDynSub = () => {
            const cnt = settings.get_strv('dynamic-applets').length;
            dynExp.subtitle = cnt === 0
                ? 'Nenhum applet no espaço dinâmico'
                : `${cnt} ${cnt === 1 ? 'applet dinâmico ativo' : 'applets dinâmicos ativos'}`;
        };
        for (const [id, title, sub] of DYN_CHOICES) {
            const row = new Adw.SwitchRow({
                title: escMarkup(title),
                subtitle: escMarkup(sub),
                active: settings.get_strv('dynamic-applets').includes(id),
            });
            row.connect('notify::active', () => {
                const cur = new Set(settings.get_strv('dynamic-applets'));
                if (row.active) {
                    cur.add(id);
                    // Garante que o applet também esteja habilitado na lista geral
                    const activeApps = settings.get_strv('applets');
                    if (!activeApps.includes(id))
                        settings.set_strv('applets', [...activeApps, id]);
                } else {
                    cur.delete(id);
                }
                settings.set_strv('dynamic-applets', [...cur]);
                updateDynSub();
            });
            dynExp.add_row(row);
        }
        updateDynSub();
        dynGroup.add(dynExp);

        const reset = new Adw.ActionRow({
            title: 'Restaurar posições',
            subtitle: 'Volta cada ícone para o lugar padrão',
        });
        const btn = new Gtk.Button({label: 'Restaurar', valign: Gtk.Align.CENTER});
        btn.connect('clicked', () => {
            settings.set_string('layout', '{}');
            const cur = settings.get_strv('applets'); // força recriar os applets
            settings.set_strv('applets', []);
            settings.set_strv('applets', cur);
        });
        reset.add_suffix(btn);
        comp.add(reset);
    }

    // ---------------- Gemini ----------------
    _buildGemini(page, settings) {
        const gShow = newGroup(page, 'Onde mostrar o Gemini',
            'Ative ou desative o ícone do Gemini na barra superior e na Dock (ilha de Stacks) de forma independente.');
        const topRow = new Adw.SwitchRow({
            title: 'Mostrar Gemini na barra superior',
            subtitle: 'Exibe o ícone ✦ na barra do topo para abrir a cápsula logo abaixo dela',
        });
        topRow.active = settings.get_strv('applets').includes('gemini');
        topRow.connect('notify::active', () => {
            const set = new Set(settings.get_strv('applets'));
            if (topRow.active) set.add('gemini');
            else set.delete('gemini');
            settings.set_strv('applets', [...set]);
        });
        const topSig = settings.connect('changed::applets', () => {
            const on = settings.get_strv('applets').includes('gemini');
            if (topRow.active !== on) topRow.active = on;
        });
        page.connect('destroy', () => settings.disconnect(topSig));
        gShow.add(topRow);
        gShow.add(switchRow(settings, 'dock-show-gemini', 'Mostrar Gemini na Dock (ilha de Stacks)',
            'Exibe o ícone ✦ integrado à ilha de Stacks/Utilitários da Dock'));

        const g1 = newGroup(page, 'Assistente Gemini',
            'Cápsula flutuante minimalista conectada via API oficial do Google AI Studio (GNOME Keyring).');
        g1.add(comboRow(settings, 'gemini-mode', 'Modo de conexão', [
            ['auto', 'Automático (API Keyring — recomendado)'],
            ['api', 'Google AI Studio API (chave no GNOME Keyring)'],
            ['cli', 'Gemini CLI (contas Enterprise / Google Cloud)'],
        ], 'Nenhuma chave ou credencial é armazenada em texto puro ou nas configurações'));
        g1.add(comboRow(settings, 'gemini-model', 'Modelo padrão', [
            ['gemini-2.5-flash',       'Gemini 2.5 Flash (mais rápido)'],
            ['gemini-3-flash-preview', 'Gemini 3 Flash (mais recente)'],
        ], 'Também pode ser alternado clicando na estrela ✦ dentro da cápsula'));
        g1.add(comboRow(settings, 'gemini-anim-style', 'Estilo da animação ao abrir', [
            ['pixel',  'Pixel Gemini (arco luminoso curvo na base)'],
            ['huawei', 'Huawei Aurora (ondas concêntricas subindo do ícone)'],
            ['edge',   'Borda 360° (halo animado percorrendo a tela)'],
            ['orb',    'Orbe Estelar (estrela expandindo até a cápsula)'],
        ], 'Também pode ser trocado ao vivo dentro da cápsula ou com botão direito no ícone da Dock'));
        g1.add(switchRow(settings, 'gemini-web-search', 'Busca na Web ao vivo (Google Search)',
            'Permite ao Gemini pesquisar na internet e exibir fontes clicáveis nas respostas'));
        g1.add(switchRow(settings, 'gemini-include-workspace-ctx', 'Incluir contexto do ShellDeck',
            'Envia suas Notas rápidas, Tarefas pendentes e Prazos atuais quando ligado (também alternável no ícone da cápsula)'));

        // Memória Pessoal Fixa ("Sobre mim")
        const gMem = newGroup(page, 'Memória Pessoal ("Sobre mim")',
            'Informações fixas que o Gemini sempre considera em todas as perguntas (salvo localmente com permissão privada 0600). Dica: você também pode digitar "/lembrar <fato>" direto no balão!');
        const memWrap = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL,
            spacing: 8,
            margin_top: 4,
            margin_bottom: 4,
        });
        const memView = new Gtk.TextView({
            wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 10,
            bottom_margin: 10,
            left_margin: 10,
            right_margin: 10,
        });
        memView.buffer.text = readMemory();
        const memScroll = new Gtk.ScrolledWindow({
            min_content_height: 120,
            max_content_height: 220,
            child: memView,
            has_frame: true,
        });
        memWrap.append(memScroll);
        const memBtnRow = new Gtk.Box({spacing: 8, halign: Gtk.Align.END});
        const memStatus = new Gtk.Label({label: '', css_classes: ['dim-label']});
        const saveMemBtn = new Gtk.Button({label: 'Salvar memória'});
        saveMemBtn.add_css_class('suggested-action');
        saveMemBtn.connect('clicked', () => {
            const buf = memView.buffer;
            const txt = buf.get_text(buf.get_start_iter(), buf.get_end_iter(), false);
            if (saveMemory(txt))
                memStatus.label = 'Memória salva com segurança ✓';
            else
                memStatus.label = 'Erro ao salvar memória';
        });
        memBtnRow.append(memStatus);
        memBtnRow.append(saveMemBtn);
        memWrap.append(memBtnRow);
        const memRow = new Adw.PreferencesRow({activatable: false, child: memWrap});
        gMem.add(memRow);

        // Importar histórico do Google Gemini (Google Takeout)
        const gImp = newGroup(page, 'Histórico importado do Google Gemini (Takeout)',
            'Exporte suas conversas em takeout.google.com (Minha Atividade → Aplicativos do Gemini, formato JSON ou HTML) e importe aqui. O ShellDeck indexa tudo localmente (0600) e injeta apenas os trechos relevantes em cada pergunta.');

        const takeoutRow = new Adw.ActionRow({
            title: '1. Exportar suas conversas no Google Takeout',
            subtitle: 'Selecione "Minha atividade" → "Aplicativos do Gemini" (preferência formato JSON)',
        });
        const takeoutBtn = new Gtk.Button({label: 'Abrir Takeout', valign: Gtk.Align.CENTER});
        takeoutBtn.connect('clicked', () => {
            try { Gio.AppInfo.launch_default_for_uri('https://takeout.google.com', null); } catch (_e) {}
        });
        takeoutRow.add_suffix(takeoutBtn);
        gImp.add(takeoutRow);

        const impRow = new Adw.ActionRow({
            title: '2. Importar arquivo exportado',
            subtitle: '',
        });
        const clearImpBtn = new Gtk.Button({
            label: 'Limpar',
            valign: Gtk.Align.CENTER,
        });
        clearImpBtn.add_css_class('destructive-action');
        const syncImpStatus = (extra = '') => {
            const n = getImportedStats().count;
            impRow.subtitle = extra || (n > 0
                ? `${n} conversas indexadas localmente como contexto automático`
                : 'Nenhuma conversa importada ainda (aceita .json, .html, .txt ou .md)');
            clearImpBtn.sensitive = n > 0;
        };
        syncImpStatus();

        const impBtn = new Gtk.Button({label: 'Importar arquivo…', valign: Gtk.Align.CENTER});
        impBtn.add_css_class('suggested-action');
        impBtn.connect('clicked', () => {
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            const f = new Gtk.FileFilter({name: 'Exportações Gemini (JSON, HTML, TXT, MD)'});
            for (const pat of ['*.json', '*.html', '*.htm', '*.txt', '*.md'])
                f.add_pattern(pat);
            filters.append(f);
            const dlg = new Gtk.FileDialog({title: 'Importar histórico do Gemini (Google Takeout)', filters});
            dlg.open(this._window, null, (d, res) => {
                try {
                    const p = d.open_finish(res)?.get_path();
                    if (!p) return;
                    const {added, total} = importTakeoutFile(p);
                    syncImpStatus(`Importado com sucesso! +${added} novas (${total} no total)`);
                } catch (e) {
                    if (!/dismissed|cancel/i.test(e.message ?? ''))
                        syncImpStatus(`Erro na importação: ${e.message}`);
                }
            });
        });
        clearImpBtn.connect('clicked', () => {
            clearImported();
            syncImpStatus('Histórico importado limpo.');
        });
        impRow.add_suffix(impBtn);
        impRow.add_suffix(clearImpBtn);
        gImp.add(impRow);

        const g2 = newGroup(page, 'Conexão segura (2 passos)',
            'Gere sua chave no Google AI Studio e salve no cofre criptografado do sistema (GNOME Keyring).');

        const webRow = new Adw.ActionRow({
            title: '1. Gerar chave no Google AI Studio',
            subtitle: 'Gratuito para uso pessoal no Gemini 2.5 Flash e Pro (aistudio.google.com/apikey)',
        });
        const webBtn = new Gtk.Button({label: 'Abrir AI Studio', valign: Gtk.Align.CENTER});
        webBtn.add_css_class('suggested-action');
        webBtn.connect('clicked', () => {
            try { Gio.AppInfo.launch_default_for_uri('https://aistudio.google.com/apikey', null); } catch (_e) {}
        });
        webRow.add_suffix(webBtn);
        g2.add(webRow);

        const keyRow = new Adw.ActionRow({
            title: '2. Salvar chave no GNOME Keyring',
            subtitle: 'Abre o terminal pronto para colar a chave com segurança via secret-tool',
        });
        const keyBtn = new Gtk.Button({label: 'Salvar no Keyring', valign: Gtk.Align.CENTER});
        keyBtn.connect('clicked', () => {
            const cmd = 'echo "=== Salvar chave Gemini no GNOME Keyring ===" && echo "Cole sua chave do Google AI Studio e pressione Enter:" && secret-tool store --label="ShellDeck Gemini" service shelldeck-gemini account api-key && echo "Salvo com segurança!"; read -p "Enter para fechar..."';
            for (const argv of [
                ['ptyxis', '--', 'bash', '-lc', cmd],
                ['gnome-terminal', '--', 'bash', '-lc', cmd],
                ['kgx', '--', 'bash', '-lc', cmd],
            ]) {
                if (GLib.find_program_in_path(argv[0])) {
                    try { Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE); break; } catch (_e) {}
                }
            }
        });
        keyRow.add_suffix(keyBtn);
        g2.add(keyRow);
    }

    // ---------------- Dock ----------------
    _buildDock(page, settings) {
        const g1 = newGroup(page, 'Dock nativa do ShellDeck',
            'Dock flutuante no padrão gnome-blur com Intellihide, prévia de janelas, ampliação magnética e ilhas separadas.');
        g1.add(switchRow(settings, 'dock-enabled', 'Ativar Dock nativa',
            'Substitui a dock padrão do GNOME (inclusive no Overview e na Visão de Apps)'));
        g1.add(switchRow(settings, 'dock-intellihide', 'Ocultar automaticamente (Intellihide)',
            'Esconde a dock quando alguma janela encostar nela e revela ao encostar na borda inferior'));
        g1.add(spinRow(settings, 'dock-icon-size', 'Tamanho dos ícones (px)',
            'Tamanho dos ícones de aplicativos e botões da dock', 32, 64, 2));
        g1.add(spinRow(settings, 'dock-barrier-threshold', 'Força do efeito ímã na região da dock',
            'Segura levemente o mouse apenas na largura da dock antes de passar para o monitor de baixo (0 = desligado)', 0, 150, 5));

        const gFx = newGroup(page, 'Visual e interações',
            'Animações sutis, prévias ao vivo, modo Ilhas Separadas e comportamento por área de trabalho.');
        gFx.add(switchRow(settings, 'dock-previews', 'Prévia ao vivo das janelas no hover',
            'Mostra miniaturas em tempo real das janelas abertas ao passar o mouse (com clique para focar e botão ×)'));

        const magRow = new Adw.ComboRow({
            title: 'Ampliação magnética dos ícones',
            subtitle: 'Aumenta suavemente os ícones sob o cursor do mouse',
            model: Gtk.StringList.new(['Desligado', 'Sutil (recomendado)', 'Médio']),
        });
        magRow.selected = Math.max(0, Math.min(2, settings.get_int('dock-magnify')));
        magRow.connect('notify::selected', () => settings.set_int('dock-magnify', magRow.selected));
        gFx.add(magRow);

        gFx.add(switchRow(settings, 'dock-bounce', 'Animação elástica (bounce) ao abrir apps',
            'Salto suave no ícone quando um aplicativo é iniciado ou uma nova janela é aberta'));
        gFx.add(switchRow(settings, 'dock-ws-animation', 'Animação na Dock ao mudar de área de trabalho',
            'Efeito direcional e brilho suave na dock durante a troca de workspace'));
        gFx.add(switchRow(settings, 'dock-split-islands', 'Ilha separada para Utilitários e Stacks',
            'Separa Downloads, Pastas, Celular e Lixeira em uma ilha flutuante própria à direita'));
        gFx.add(switchRow(settings, 'dock-split-workspaces', 'Ilha separada para Áreas de Trabalho',
            'Separa as pílulas de áreas de trabalho em uma ilha flutuante própria à esquerda (combinável para 3 ilhas!)'));
        gFx.add(comboRow(settings, 'dock-util-style', 'Estilo da ilha de Utilitários e Stacks', [
            ['squircles', 'Glass Squircles (recomendado)'],
            ['minimal', 'Minimalista Refinado'],
            ['solid', 'Fosco Preenchido (macOS)'],
        ], 'Aparência dos ícones de Gemini, Pastas, Downloads, Celular e Lixeira'));
        gFx.add(comboRow(settings, 'dock-util-layout', 'Compactação da ilha de Utilitários e Stacks', [
            ['deck',       'Baralho Deslizante (desempilha pro lado no hover)'],
            ['grid2x2',    'Pasta 2×2 iOS (4 mini-ícones, desdobra pro lado)'],
            ['fan',        'Leque Flutuante para Cima (largura fixa da dock)'],
            ['contextual', 'Pilha Inteligente (carta ativa na frente + desempilha)'],
            ['expanded',   'Expandido (todos os ícones sempre visíveis)'],
        ], 'Role a roda do mouse sobre a pilha fechada para alternar em 1 clique; arrastar arquivos por cima desempilha na hora'));
        gFx.add(switchRow(settings, 'dock-util-keep-gemini', 'Manter Gemini sempre fora da pilha',
            'Deixa o ícone ✦ fixo ao lado da pilha recolhida; desligue para empilhar o Gemini junto'));
        gFx.add(switchRow(settings, 'dock-util-liquid-glass', 'Acabamento Liquid Glass e micro-divisória',
            'Adiciona reflexo especular sutil na borda superior e divisória fina após o Gemini'));
        gFx.add(switchRow(settings, 'dock-stack-grid', 'Prévia visual em grade (miniaturas) nos Stacks',
            'Exibe grade com miniaturas reais de imagens e cartões por tipo ao clicar em Downloads ou Pastas'));
        gFx.add(switchRow(settings, 'dock-show-badges', 'Badges de notificações não lidas',
            'Exibe o contador discreto de notificações nos ícones dos aplicativos'));
        gFx.add(switchRow(settings, 'dock-per-workspace', 'Apps fixados separados por área de trabalho',
            'Cada área (Pessoal, Estudo, Trabalho) mantém seus próprios apps fixados e janelas abertas'));

        // ── Pastas de Apps / Pastas de Contexto ──
        const gAppFolders = newGroup(page, 'Pastas de Apps (Pastas de Contexto)',
            'Agrupe aplicativos em pastas estilo iOS/iPadOS na Dock. Cada pasta pode ser vinculada a um perfil (Pessoal, Estudo, Trabalho) para trocar Tarefas/Notas e focar/isolar apps sem precisar de 3 áreas de trabalho.');

        const folderToolbarRow = new Adw.ActionRow({
            title: 'Importar favoritos das áreas de trabalho',
            subtitle: 'Transforma os apps fixados de cada área em Pastas de Contexto e opcionalmente simplifica para 1 área',
        });
        const migrateBtn = new Gtk.Button({
            label: 'Importar áreas',
            valign: Gtk.Align.CENTER,
        });
        migrateBtn.add_css_class('suggested-action');
        migrateBtn.connect('clicked', () => {
            const res = migrateWorkspacesToFolders(settings);
            const msg = (res.created > 0 || res.merged > 0)
                ? `Importado: ${res.created} pasta(s) criada(s), ${res.merged} atualizada(s) (${res.totalApps} apps).`
                : 'Nenhum favorito extra por área de trabalho encontrado para importar.';
            if (this._window?.add_toast)
                this._window.add_toast(new Adw.Toast({title: msg, timeout: 4}));
            if (res.created > 0 || res.merged > 0) {
                const alert = new Adw.AlertDialog({
                    heading: 'Simplificar para 1 área de trabalho?',
                    body: 'Suas pastas de contexto foram criadas. Deseja desativar os favoritos por área, ocultar o seletor de áreas da Dock, desativar a Barra de Tarefas por Área no topo e ocultar o botão de Atividades?',
                });
                alert.add_response('keep', 'Manter como está');
                alert.add_response('simplify', 'Sim, simplificar');
                alert.set_response_appearance('simplify', Adw.ResponseAppearance.SUGGESTED);
                alert.connect('response', (_d, resp) => {
                    if (resp === 'simplify') {
                        settings.set_boolean('dock-per-workspace', false);
                        settings.set_boolean('dock-show-workspaces', false);
                        settings.set_boolean('bar-hide-activities', true);
                        const curApplets = settings.get_strv('applets').filter(id => id !== 'taskbar');
                        if (!curApplets.includes('windowpill'))
                            curApplets.push('windowpill');
                        settings.set_strv('applets', curApplets);
                        if (this._window?.add_toast)
                            this._window.add_toast(new Adw.Toast({title: 'Modo 1 área com Pastas de Contexto ativado!', timeout: 3}));
                    }
                });
                alert.present(this._window);
            }
        });
        const newFolderBtn = new Gtk.Button({
            label: '+ Nova pasta',
            valign: Gtk.Align.CENTER,
        });
        newFolderBtn.connect('clicked', () => {
            const cur = readAppFolders(settings);
            const color = FOLDER_COLORS[cur.length % FOLDER_COLORS.length].hex;
            createAppFolder(settings, {
                name: `Pasta ${cur.length + 1}`,
                color,
                profile: '',
                apps: [],
            });
        });
        const tbBox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        tbBox.append(migrateBtn);
        tbBox.append(newFolderBtn);
        folderToolbarRow.add_suffix(tbBox);
        gAppFolders.add(folderToolbarRow);

        const openFolderEditor = folder => {
            const dlg = new Adw.Dialog({
                title: `Editar pasta: ${folder.name}`,
                content_width: 440,
                content_height: 540,
            });
            const tv = new Adw.ToolbarView();
            const hb = new Adw.HeaderBar();
            tv.add_top_bar(hb);

            const scroll = new Gtk.ScrolledWindow({vexpand: true});
            const content = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 14,
                margin_top: 14,
                margin_bottom: 16,
                margin_start: 16,
                margin_end: 16,
            });
            scroll.set_child(content);

            const gInfo = new Adw.PreferencesGroup({title: 'Identidade e contexto'});
            const nameRow = new Adw.EntryRow({title: 'Nome da pasta', text: folder.name});
            gInfo.add(nameRow);

            const colorNames = FOLDER_COLORS.map(c => c.label);
            const colorIdx = Math.max(0, FOLDER_COLORS.findIndex(c => c.hex.toLowerCase() === folder.color.toLowerCase()));
            const colorRow = new Adw.ComboRow({
                title: 'Cor de destaque',
                model: Gtk.StringList.new(colorNames),
                selected: colorIdx,
            });
            gInfo.add(colorRow);

            const profOpts = [{id: '', label: 'Nenhum (pasta comum)'}, ...PROFILES.map(p => ({id: p.id, label: p.label}))];
            const profIdx = Math.max(0, profOpts.findIndex(p => p.id === (folder.profile || '')));
            const profRow = new Adw.ComboRow({
                title: 'Perfil de Tarefas & Notas vinculado',
                subtitle: 'Ativar a pasta muda o perfil ativo na área de trabalho atual',
                model: Gtk.StringList.new(profOpts.map(p => p.label)),
                selected: profIdx,
            });
            gInfo.add(profRow);

            let saveDebounceId = 0;
            let dlgClosed = false;
            const saveMeta = () => {
                if (saveDebounceId) {
                    GLib.source_remove(saveDebounceId);
                    saveDebounceId = 0;
                }
                if (dlgClosed)
                    return;
                const nm = nameRow.get_text().trim() || folder.name;
                const col = FOLDER_COLORS[colorRow.selected]?.hex || folder.color;
                const pr = profOpts[profRow.selected]?.id ?? '';
                updateAppFolder(settings, folder.id, {name: nm, color: col, profile: pr});
            };
            nameRow.connect('changed', () => {
                if (saveDebounceId)
                    GLib.source_remove(saveDebounceId);
                saveDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                    saveDebounceId = 0;
                    saveMeta();
                    return GLib.SOURCE_REMOVE;
                });
            });
            colorRow.connect('notify::selected', saveMeta);
            profRow.connect('notify::selected', saveMeta);
            const flushAndClean = () => {
                if (saveDebounceId) {
                    GLib.source_remove(saveDebounceId);
                    saveDebounceId = 0;
                    if (!dlgClosed)
                        saveMeta();
                }
                dlgClosed = true;
            };
            dlg.connect('closed', flushAndClean);
            dlg.connect('destroy', () => {
                dlgClosed = true;
                if (saveDebounceId) {
                    GLib.source_remove(saveDebounceId);
                    saveDebounceId = 0;
                }
            });
            content.append(gInfo);

            // Apps na pasta
            const gApps = new Adw.PreferencesGroup({
                title: 'Aplicativos na pasta',
                description: 'Adicione ou remova aplicativos deste grupo.',
            });
            const installedApps = Gio.AppInfo.get_all()
                .filter(a => a.should_show() && a.get_id())
                .sort((a, b) => (a.get_name() || '').localeCompare(b.get_name() || ''));

            const addRow = new Adw.ComboRow({
                title: 'Adicionar aplicativo',
                model: Gtk.StringList.new(installedApps.map(a => a.get_name() || a.get_id())),
            });
            const addAppBtn = new Gtk.Button({
                icon_name: 'list-add-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Adicionar à pasta',
            });
            addAppBtn.add_css_class('suggested-action');
            addRow.add_suffix(addAppBtn);
            gApps.add(addRow);

            const appRows = [];
            const rebuildAppsInDlg = () => {
                for (const r of appRows.splice(0))
                    gApps.remove(r);
                const latest = readAppFolders(settings).find(f => f.id === folder.id);
                const ids = latest?.apps ?? [];
                if (!ids.length) {
                    const emptyRow = new Adw.ActionRow({
                        title: 'Nenhum aplicativo ainda',
                        subtitle: 'Escolha um app acima ou arraste um ícone sobre a pasta na Dock',
                    });
                    gApps.add(emptyRow);
                    appRows.push(emptyRow);
                    return;
                }
                for (const appId of ids) {
                    const info = Gio.DesktopAppInfo.new(appId);
                    const row = new Adw.ActionRow({
                        title: info?.get_name() || appId,
                        subtitle: appId,
                    });
                    const rm = new Gtk.Button({
                        icon_name: 'user-trash-symbolic',
                        valign: Gtk.Align.CENTER,
                        tooltip_text: 'Remover da pasta',
                    });
                    rm.add_css_class('flat');
                    rm.connect('clicked', () => {
                        removeAppFromFolder(settings, folder.id, appId);
                        rebuildAppsInDlg();
                    });
                    row.add_suffix(rm);
                    gApps.add(row);
                    appRows.push(row);
                }
            };
            addAppBtn.connect('clicked', () => {
                const chosen = installedApps[addRow.selected];
                if (!chosen) return;
                addAppToFolder(settings, folder.id, chosen.get_id());
                rebuildAppsInDlg();
            });
            rebuildAppsInDlg();
            content.append(gApps);

            tv.set_content(scroll);
            dlg.set_child(tv);
            dlg.present(this._window);
        };

        const appFolderRows = [];
        const rebuildAppFolderList = () => {
            for (const r of appFolderRows.splice(0))
                gAppFolders.remove(r);
            const folders = readAppFolders(settings);
            if (!folders.length) {
                const empty = new Adw.ActionRow({
                    title: 'Nenhuma pasta criada',
                    subtitle: 'Clique em "Importar áreas" ou "+ Nova pasta" acima, ou clique direito em qualquer app na Dock',
                });
                gAppFolders.add(empty);
                appFolderRows.push(empty);
                return;
            }
            folders.forEach((folder, idx) => {
                const profMeta = PROFILES.find(p => p.id === folder.profile);
                const sub = [
                    `${folder.apps.length} app${folder.apps.length === 1 ? '' : 's'}`,
                    profMeta ? `Perfil: ${profMeta.label}` : null,
                ].filter(Boolean).join(' · ');

                const row = new Adw.ActionRow({title: folder.name, subtitle: sub});
                const upBtn = new Gtk.Button({
                    icon_name: 'go-up-symbolic',
                    valign: Gtk.Align.CENTER,
                    sensitive: idx > 0,
                    tooltip_text: 'Mover para esquerda na Dock',
                });
                upBtn.add_css_class('flat');
                upBtn.connect('clicked', () => moveAppFolder(settings, folder.id, -1));

                const dnBtn = new Gtk.Button({
                    icon_name: 'go-down-symbolic',
                    valign: Gtk.Align.CENTER,
                    sensitive: idx < folders.length - 1,
                    tooltip_text: 'Mover para direita na Dock',
                });
                dnBtn.add_css_class('flat');
                dnBtn.connect('clicked', () => moveAppFolder(settings, folder.id, 1));

                const editBtn = new Gtk.Button({
                    icon_name: 'document-edit-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: 'Editar pasta e aplicativos',
                });
                editBtn.add_css_class('flat');
                editBtn.connect('clicked', () => openFolderEditor(folder));

                const delBtn = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: 'Excluir pasta',
                });
                delBtn.add_css_class('flat');
                delBtn.connect('clicked', () => deleteAppFolder(settings, folder.id));

                row.add_suffix(upBtn);
                row.add_suffix(dnBtn);
                row.add_suffix(editBtn);
                row.add_suffix(delBtn);
                gAppFolders.add(row);
                appFolderRows.push(row);
            });
        };
        rebuildAppFolderList();
        const sigAppFoldersId = settings.connect('changed::dock-app-folders', rebuildAppFolderList);
        page.connect('destroy', () => settings.disconnect(sigAppFoldersId));

        const g2 = newGroup(page, 'Applets da Dock',
            'Escolha quais itens extras aparecem integrados na Dock. Role o mouse sobre um app para alternar janelas ou sobre a dock para trocar de área.');
        g2.add(switchRow(settings, 'dock-show-workspaces', 'Seletor rápido de áreas de trabalho',
            'Pílulas minimalistas translúcidas com o perfil (Pessoal / Estudo / Trabalho) na ponta esquerda da dock'));
        g2.add(switchRow(settings, 'dock-show-apps', 'Botão de aplicativos',
            'Abre a grade de aplicativos do GNOME'));
        g2.add(switchRow(settings, 'dock-show-gemini', 'Gemini IA (na ilha de Stacks)',
            'Ícone luminoso do Gemini com animação Pixel / Huawei Aurora / Borda 360° / Orbe'));
        g2.add(switchRow(settings, 'dock-show-downloads', 'Stacks — Downloads',
            'Popover rápido com os arquivos mais recentes da pasta Downloads'));
        g2.add(switchRow(settings, 'dock-show-phone', 'Drop Zone do Celular',
            'Ao lado esquerdo da Lixeira: clique para espelhar ou arraste arquivos para enviar via Taildrop'));
        g2.add(switchRow(settings, 'dock-show-landrop', 'Stack — Transferência LAN (Fedora ↔ Fedora)',
            'Clique para ver PCs detectados e arquivos recebidos, ou arraste arquivos para enviar'));
        g2.add(switchRow(settings, 'dock-show-trash', 'Lixeira Inteligente',
            'Contador ao vivo, esvaziar no clique direito e arrastar arquivos para excluir'));

        // Stacks de pastas personalizados
        const gStacks = newGroup(page, 'Stacks de pastas personalizados',
            'Fixe pastas favoritas (Documentos, Projetos, Imagens…) na dock e personalize o ícone de cada Stack (também disponível no clique direito sobre a Stack).');
        const expandHome = p => {
            if (!p) return '';
            const t = p.trim();
            if (t === '~') return GLib.get_home_dir();
            if (t.startsWith('~/')) return GLib.build_filenamev([GLib.get_home_dir(), t.slice(2)]);
            return t;
        };
        const makeStackIconBtn = (key, altKey = null) => {
            const curIcon = resolveStackIcon(settings, key, altKey);
            const hasCustom = !!getCustomStackIcon(settings, key, altKey);
            const defIcon = defaultStackIcon(key);

            const popBox = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 8,
                margin_top: 6,
                margin_bottom: 6,
                margin_start: 6,
                margin_end: 6,
            });
            const grid = new Gtk.Grid({row_spacing: 4, column_spacing: 4});
            const pop = new Gtk.Popover({child: popBox});

            STACK_ICONS.forEach(([iconName, label], idx) => {
                const b = new Gtk.Button({
                    icon_name: iconName,
                    tooltip_text: label,
                });
                b.add_css_class(iconName === curIcon ? 'suggested-action' : 'flat');
                b.connect('clicked', () => {
                    saveStackIcon(settings, key, iconName === defIcon ? null : iconName, altKey);
                    pop.popdown();
                });
                grid.attach(b, idx % 6, Math.floor(idx / 6), 1, 1);
            });
            popBox.append(grid);

            if (hasCustom) {
                const resetBtn = new Gtk.Button({label: 'Restaurar ícone padrão'});
                resetBtn.add_css_class('flat');
                resetBtn.connect('clicked', () => {
                    saveStackIcon(settings, key, null, altKey);
                    pop.popdown();
                });
                popBox.append(resetBtn);
            }

            const btn = new Gtk.MenuButton({
                icon_name: curIcon,
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Alterar ícone desta Stack',
                popover: pop,
            });
            btn.add_css_class('flat');
            return btn;
        };

        const stackRows = [];
        const addStackRow = new Adw.ActionRow({
            title: 'Adicionar pasta como Stack',
            subtitle: 'Escolha qualquer pasta local para fixar na dock',
        });
        const addStackBtn = new Gtk.Button({label: 'Escolher pasta…', valign: Gtk.Align.CENTER});
        addStackBtn.add_css_class('suggested-action');
        addStackBtn.connect('clicked', () => {
            const dlg = new Gtk.FileDialog({title: 'Escolher pasta para Stack na Dock'});
            dlg.select_folder(this._window, null, (d, res) => {
                try {
                    const p = d.select_folder_finish(res)?.get_path();
                    if (!p) return;
                    const cur = settings.get_strv('dock-custom-stacks');
                    if (!cur.includes(p))
                        settings.set_strv('dock-custom-stacks', [...cur, p]);
                } catch (_e) {}
            });
        });
        addStackRow.add_suffix(addStackBtn);
        gStacks.add(addStackRow);

        const rebuildStackList = () => {
            for (const r of stackRows.splice(0))
                gStacks.remove(r);

            // Stack nativa Downloads (permite personalizar o ícone também!)
            const dlRow = new Adw.ActionRow({
                title: 'Downloads (Stack nativa)',
                subtitle: 'Clique no ícone à direita para escolher outro símbolo na Dock',
            });
            dlRow.add_suffix(makeStackIconBtn(DOWNLOADS_STACK_KEY));
            gStacks.add(dlRow);
            stackRows.push(dlRow);

            const cur = settings.get_strv('dock-custom-stacks');
            for (const path of cur) {
                const full = expandHome(path);
                const name = GLib.path_get_basename(full) || path;
                const row = new Adw.ActionRow({title: name, subtitle: path});
                row.add_suffix(makeStackIconBtn(full, path));
                const rm = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: 'Remover Stack da Dock',
                });
                rm.add_css_class('flat');
                rm.connect('clicked', () => {
                    saveStackIcon(settings, full, null, path);
                    settings.set_strv('dock-custom-stacks',
                        settings.get_strv('dock-custom-stacks').filter(x => x !== path));
                });
                row.add_suffix(rm);
                gStacks.add(row);
                stackRows.push(row);
            }
        };
        rebuildStackList();
        const sigStacksId = settings.connect('changed::dock-custom-stacks', rebuildStackList);
        const sigIconsId = settings.connect('changed::dock-stack-icons', rebuildStackList);
        page.connect('destroy', () => {
            settings.disconnect(sigStacksId);
            settings.disconnect(sigIconsId);
        });
    }

    // ---------------- Painel Lateral ----------------
    _buildSidePanel(page, settings) {
        const g1 = newGroup(page, 'Painel Lateral (estilo Deepin)',
            'Gaveta translúcida na borda direita com atalho Super+Shift+S, cantos quentes e opção de fixar.');
        g1.add(switchRow(settings, 'side-panel-enabled', 'Ativar Painel Lateral',
            'Exibe o botão na barra superior e ativa o atalho Super+Shift+S'));
        g1.add(switchRow(settings, 'side-panel-hot-edge', 'Abrir ao encostar no canto inferior direito',
            'Encostar o mouse no canto inferior direito dispara um efeito visual e abre o painel'));
        g1.add(switchRow(settings, 'side-panel-pinned', 'Manter fixado na tela',
            'Mantém o painel aberto ao lado enquanto você trabalha (ideal para 34" ultrawide)'));

        const SIDE_WIDGETS = [
            ['controle',   'Acesso rápido',              'Não Perturbe, Luz Noturna, Tema Escuro e Cafeína'],
            ['monitores',  'Monitor externo (DDC/CI)',   'Presets Noite/Trabalho/Dia, Brilho, Contraste e HDMI/DP'],
            ['energia',    'Perfil de energia',          'Economia, Equilibrado e Desempenho'],
            ['ultrawide',  'Ultrawide 21:9',             'Atalhos rápidos para 3 Colunas, Foco Central, Pilha e 70%'],
            ['clima',      'Clima',                      'Temperatura atual, sensação, umidade, vento e previsão de 3 dias'],
            ['agenda',     'Agenda',                     'Próximos compromissos e atalho para o Calendário'],
            ['media',      'Som e mídia',                'Controle de volume e botões Anterior / Play-Pause / Próxima'],
            ['bluetooth',  'Bluetooth',                  'Liga/desliga rápido do Bluetooth'],
            ['pomodoro',   'Pomodoro',                   'Cronômetro de foco 5/15/25/50 min direto no painel'],
            ['tarefas',    'Tarefas (To-Do)',            'Lista sincronizada com o applet de Tarefas'],
            ['notas',      'Notas rápidas',              'Bloco de notas sincronizado com o applet de Notas'],
            ['clipboard',  'Área de transferência',      'Últimos itens copiados prontos para reutilizar em 1 clique'],
            ['downloads',  'Downloads recentes',         'Últimos arquivos da pasta Downloads em 1 clique'],
            ['casa',       'Casa (Home Assistant)',      'Cartões interativos das luzes, tomadas e sensores'],
            ['landrop',    'Transferência LAN',          'Enviar e receber arquivos/pastas na rede local'],
            ['reuniao',    'Reunião (Mic e Câmera)',     'Silenciar microfone em 1 clique e acesso rápido à reunião'],
            ['mail',       'E-mail',                     'Atalho rápido para o menu de e-mails'],
            ['whatsapp',   'WhatsApp',                   'Atalho rápido para o WhatsApp'],
            ['monitor',    'Monitor do sistema',         'Gráfico ao vivo de CPU, RAM e temperatura'],
            ['rede',       'Internet ao vivo',           'Gráfico ao vivo de velocidade de download e upload'],
            ['vpndns',     'VPN e DNS',                  'Conexões VPN ativas e servidores DNS em uso'],
            ['discos',     'Discos',                     'Barras coloridas de uso de disco e unidades montadas'],
            ['containers', 'Containers (Podman/Docker)', 'Lista estilizada dos containers em execução'],
            ['avisos',     'Notificações',               'Central de avisos com botão Limpar todas'],
            ['session',    'Sessão',                     'Bloquear, Suspender, Reiniciar e Desligar em 1 clique'],
            ['timetracker','Tempo / Projetos',           'Cronômetro por projeto/matéria com total do dia'],
            ['flashcards', 'Flashcards (Estudo)',        'Revisão rápida com perguntas e respostas por perfil'],
            ['focussounds','Sons de Foco',               'Chuva suave, ruído marrom, branco e oceano nativos'],
            ['deadlines',  'Prazos e Provas',            'Contagem regressiva visual de entregas e provas'],
            ['gitdev',     'Resumo Git / Dev',           'Branch atual, arquivos modificados e último commit'],
            ['supabase',   'Supabase (Projetos)',        'Status seguro dos projetos via GNOME Keyring (sem expor tokens)'],
            ['shortcuts',  'Atalhos por Perfil',         'Links e pastas separados por Pessoal, Estudo e Trabalho'],
            ['health',     'Pausa 20-20-20 & Água',      'Contador de água e lembrete de descanso visual'],
            ['snippets',   'Snippets / Comandos',        'Biblioteca de comandos rápidos em 1 clique'],
            ['galaxyhub',  'Ecossistema Hub (Baterias)', 'Anéis de bateria do Notebook, Smartphone, Buds e Watch + Modo Foco'],
            ['galaxys26',  'Smartphone (Pixel / Galaxy)','Modo Desktop/DeX, Webcam 4K, Notas, Apps em Janela e Fotos Recentes'],
            ['galaxybuds', 'Fones (Pixel / Galaxy Buds)','Bateria L/R/Estojo, Auto-Switch, ANC, Transparência e Equalizador'],
            ['galaxywatch','Smartwatch (Saúde)',         'Passos, BPM, Sono, Energia, Bateria e Bloqueio por Proximidade'],
        ];

        const g2 = newGroup(page, 'Applets do Painel Lateral',
            'Ative ou remova qualquer módulo redesenhado para o Painel Lateral. As abas se ajustam automaticamente.');
        for (const [id, title, subtitle] of SIDE_WIDGETS) {
            const row = new Adw.SwitchRow({title, subtitle});
            row.active = settings.get_strv('side-panel-widgets').includes(id);
            row.connect('notify::active', () => {
                const set = new Set(settings.get_strv('side-panel-widgets'));
                if (row.active) set.add(id);
                else set.delete(id);
                settings.set_strv('side-panel-widgets', [...set]);
            });
            g2.add(row);
        }
    }

    // ---------------- Widgets do Desktop ----------------
    _buildDesktopWidgets(page, settings) {
        const g1 = newGroup(page, 'Widgets no Desktop',
            'Fixe qualquer applet diretamente na área de trabalho (compatível com Adw-DING). Você também pode arrastar qualquer cartão do Painel Lateral direto para o Desktop!');
        g1.add(switchRow(settings, 'desktop-widgets-enabled', 'Mostrar widgets no Desktop',
            'Exibe os widgets translúcidos (gnome-blur) acima dos ícones do desktop e abaixo das janelas abertas'));

        const clearRow = new Adw.ActionRow({
            title: 'Limpar todos os widgets do Desktop',
            subtitle: 'Remove todos os cartões fixados na área de trabalho',
        });
        const clearBtn = new Gtk.Button({label: 'Limpar', valign: Gtk.Align.CENTER});
        clearBtn.add_css_class('destructive-action');
        clearBtn.connect('clicked', () => settings.set_string('desktop-widgets', '[]'));
        clearRow.add_suffix(clearBtn);
        g1.add(clearRow);

        const DESK_WIDGETS = [
            ['clima',      'Clima',                      'Temperatura atual, sensação, umidade, vento e previsão'],
            ['agenda',     'Agenda',                     'Próximos compromissos do dia'],
            ['monitor',    'Monitor do sistema',         'Gráfico ao vivo de CPU, RAM e temperatura'],
            ['rede',       'Internet ao vivo',           'Gráfico ao vivo de download e upload'],
            ['discos',     'Discos',                     'Barras coloridas de uso de disco'],
            ['tarefas',    'Tarefas (To-Do)',            'Lista de tarefas sincronizada'],
            ['notas',      'Notas rápidas',              'Bloco de notas sincronizado'],
            ['pomodoro',   'Pomodoro',                   'Cronômetro de foco 5/15/25/50 min'],
            ['media',      'Som e mídia',                'Controle de volume e reprodução'],
            ['mail',       'E-mail',                     'E-mails recentes direto no desktop'],
            ['downloads',  'Downloads recentes',         'Últimos arquivos baixados em 1 clique'],
            ['casa',       'Casa (Home Assistant)',      'Controles de luzes, tomadas e sensores'],
            ['controle',   'Acesso rápido',              'Não Perturbe, Luz Noturna, Tema Escuro e Cafeína'],
            ['energia',    'Perfil de energia',          'Economia, Equilibrado e Desempenho'],
            ['monitores',  'Monitor externo (DDC/CI)',   'Brilho, Contraste e HDMI/DP'],
            ['ultrawide',  'Ultrawide 21:9',             'Atalhos de layout 3 Colunas, Foco Central e Pilha'],
            ['bluetooth',  'Bluetooth',                  'Liga/desliga rápido do Bluetooth'],
            ['clipboard',  'Área de transferência',      'Últimos itens copiados'],
            ['landrop',    'Transferência LAN',          'Enviar e receber arquivos/pastas na rede local'],
            ['reuniao',    'Reunião (Mic e Câmera)',     'Atalhos de reunião'],
            ['whatsapp',   'WhatsApp',                   'Atalho rápido para o WhatsApp'],
            ['vpndns',     'VPN e DNS',                  'Conexões VPN e DNS ativos'],
            ['containers', 'Containers (Podman/Docker)', 'Containers em execução'],
            ['avisos',     'Notificações',               'Central de avisos'],
            ['session',    'Sessão',                     'Bloquear, Suspender, Reiniciar e Desligar'],
            ['timetracker','Tempo / Projetos',           'Cronômetro por projeto/matéria com total do dia'],
            ['flashcards', 'Flashcards (Estudo)',        'Revisão rápida com perguntas e respostas'],
            ['focussounds','Sons de Foco',               'Chuva suave, ruído marrom, branco e oceano'],
            ['deadlines',  'Prazos e Provas',            'Contagem regressiva visual de entregas e provas'],
            ['gitdev',     'Resumo Git / Dev',           'Branch atual, arquivos modificados e último commit'],
            ['supabase',   'Supabase (Projetos)',        'Status dos projetos via GNOME Keyring (seguro)'],
            ['shortcuts',  'Atalhos por Perfil',         'Links e pastas por Pessoal, Estudo e Trabalho'],
            ['health',     'Pausa 20-20-20 & Água',      'Contador de água e lembrete 20-20-20'],
            ['snippets',   'Snippets / Comandos',        'Comandos e trechos rápidos em 1 clique'],
            ['galaxyhub',  'Ecossistema Hub (Baterias)', 'Baterias unificadas do Notebook, Smartphone, Buds e Watch'],
            ['galaxys26',  'Smartphone (Pixel / Galaxy)','Modo Desktop/DeX, Webcam 4K, Notas, Continuidade e Fotos arrastáveis'],
            ['galaxybuds', 'Fones (Pixel / Galaxy Buds)','ANC, Transparência, Adaptativo, EQ e Puxar pro PC'],
            ['galaxywatch','Smartwatch (Saúde)',         'Passos, BPM, Sono, Energia e Proximidade BLE'],
        ];

        const readList = () => {
            try {
                const a = JSON.parse(settings.get_string('desktop-widgets') || '[]');
                return Array.isArray(a) ? a : [];
            } catch (_e) {
                return [];
            }
        };

        const g2 = newGroup(page, 'Applets no Desktop',
            'Ative para fixar no Desktop ou arraste direto do Painel Lateral para escolher a posição.');
        const rows = [];
        for (const [id, title, subtitle] of DESK_WIDGETS) {
            const row = new Adw.SwitchRow({title, subtitle});
            row.active = readList().some(it => it.id === id);
            row.connect('notify::active', () => {
                const list = readList();
                const exists = list.some(it => it.id === id);
                if (row.active && !exists) {
                    const idx = list.length;
                    list.push({
                        id,
                        x: 80 + (idx % 3) * 360,
                        y: 70 + Math.floor(idx / 3) * 210,
                        compact: false,
                    });
                    settings.set_string('desktop-widgets', JSON.stringify(list));
                } else if (!row.active && exists) {
                    settings.set_string('desktop-widgets', JSON.stringify(list.filter(it => it.id !== id)));
                }
            });
            rows.push([id, row]);
            g2.add(row);
        }
        const sigDwId = settings.connect('changed::desktop-widgets', () => {
            const cur = new Set(readList().map(it => it.id));
            for (const [id, row] of rows) {
                if (row.active !== cur.has(id))
                    row.active = cur.has(id);
            }
        });
        page.connect('destroy', () => settings.disconnect(sigDwId));
    }

    // ---------------- Galaxy: Helpers Bluetooth ----------------
    _listPairedBluetooth() {
        return new Promise(resolve => {
            try {
                const p = Gio.Subprocess.new(['bluetoothctl', 'devices'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
                p.communicate_utf8_async(null, null, (proc, res) => {
                    try {
                        const [, out] = proc.communicate_utf8_finish(res);
                        const list = [];
                        for (const line of (out ?? '').split('\n')) {
                            const m = line.match(/^Device\s+([0-9A-Fa-f:]{17})\s+(.+)$/);
                            if (m) list.push({mac: m[1].toUpperCase(), name: m[2].trim()});
                        }
                        resolve(list);
                    } catch (_e) {
                        resolve([]);
                    }
                });
            } catch (_e) {
                resolve([]);
            }
        });
    }

    _addBluetoothPickerGroup(page, settings, key, groupTitle, groupDesc, preferRe) {
        const g = newGroup(page, groupTitle, groupDesc);
        const macRow = new Adw.EntryRow({title: 'Endereço MAC Bluetooth (vazio = detecção automática)'});
        macRow.text = settings.get_string(key);
        let macTimer = 0;
        macRow.connect('changed', () => {
            if (macTimer) GLib.source_remove(macTimer);
            macTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                macTimer = 0;
                settings.set_string(key, macRow.text.trim().toUpperCase());
                return GLib.SOURCE_REMOVE;
            });
        });
        page.connect('destroy', () => {
            if (macTimer) {
                GLib.source_remove(macTimer);
                macTimer = 0;
            }
        });
        g.add(macRow);

        const devRows = [];
        const scanRow = new Adw.ActionRow({
            title: 'Dispositivos Bluetooth pareados',
            subtitle: 'Clique em um dispositivo abaixo para vinculá-lo imediatamente',
        });
        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Atualizar lista Bluetooth',
        });
        refreshBtn.add_css_class('flat');
        const loadDevices = async () => {
            for (const r of devRows.splice(0))
                g.remove(r);
            const list = await this._listPairedBluetooth();
            const cur = settings.get_string(key).trim().toUpperCase();
            list.sort((a, b) => Number(preferRe.test(b.name)) - Number(preferRe.test(a.name)));
            if (!list.length) {
                const empty = new Adw.ActionRow({
                    title: 'Nenhum dispositivo Bluetooth pareado encontrado',
                    subtitle: 'Pareie seu dispositivo nas Configurações do GNOME e clique em atualizar',
                });
                g.add(empty);
                devRows.push(empty);
                return;
            }
            for (const d of list) {
                const active = cur === d.mac;
                const row = new Adw.ActionRow({title: d.name, subtitle: d.mac});
                const btn = new Gtk.Button({
                    label: active ? 'Vinculado ✓' : 'Selecionar',
                    valign: Gtk.Align.CENTER,
                });
                if (active) btn.add_css_class('suggested-action');
                btn.connect('clicked', () => {
                    const next = active ? '' : d.mac;
                    settings.set_string(key, next);
                    macRow.text = next;
                    loadDevices();
                });
                row.add_suffix(btn);
                g.add(row);
                devRows.push(row);
            }
        };
        refreshBtn.connect('clicked', loadDevices);
        scanRow.add_suffix(refreshBtn);
        g.add(scanRow);
        loadDevices();
    }

    // ---------------- Ecossistema 1/4: Hub ----------------
    _buildGalaxyHub(page, settings) {
        const g1 = newGroup(page, 'Ecossistema Mobile (Google Pixel & Samsung Galaxy)',
            'Central unificada que detecta automaticamente Google Pixel (9 Pro XL, Pixel Buds Pro 2, Pixel Watch), Samsung Galaxy ou Android — baterias em tempo real, automações de foco e widgets.');

        const barRow = new Adw.SwitchRow({
            title: 'Mostrar applet Ecossistema na barra superior',
            subtitle: 'Ícone com nível de bateria e acesso em abas ao Hub, Smartphone, Buds e Watch',
        });
        barRow.active = settings.get_strv('applets').includes('galaxy');
        barRow.connect('notify::active', () => {
            const cur = settings.get_strv('applets');
            const next = barRow.active
                ? (cur.includes('galaxy') ? cur : [...cur, 'galaxy'])
                : cur.filter(a => a !== 'galaxy');
            settings.set_strv('applets', next);
        });
        g1.add(barRow);

        g1.add(switchRow(settings, 'galaxy-focus-sync', 'Modo Foco & Reunião sincronizado',
            'Iniciar Pomodoro ou ligar a câmera em reuniões ativa Não Perturbe no Smartphone + Watch e ANC nos Buds automaticamente'));

        const guideRow = new Adw.ActionRow({
            title: 'Guia automático na 1ª conexão',
            subtitle: 'Ao plugar o Smartphone (USB/BT/ADB) ou parear os Buds / Watch pela primeira vez, um passo a passo aparece automaticamente',
        });
        const resetGuideBtn = new Gtk.Button({label: 'Reexibir guias', valign: Gtk.Align.CENTER});
        resetGuideBtn.connect('clicked', () => {
            settings.set_strv('galaxy-onboarded', []);
            resetGuideBtn.label = 'Pronto ✓';
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                resetGuideBtn.label = 'Reexibir guias';
                return GLib.SOURCE_REMOVE;
            });
        });
        guideRow.add_suffix(resetGuideBtn);
        g1.add(guideRow);

        // GSConnect / KDE Connect (Experiência Galaxy Book em tempo real)
        const gsInstalled = GLib.file_test(
            GLib.build_filenamev([GLib.get_home_dir(), '.local/share/gnome-shell/extensions/gsconnect@andyholmes.github.io']),
            GLib.FileTest.IS_DIR
        ) || GLib.file_test('/usr/share/gnome-shell/extensions/gsconnect@andyholmes.github.io', GLib.FileTest.IS_DIR);

        const gGs = newGroup(page, 'Integração GSConnect / KDE Connect (Tempo Real)',
            'Instale o KDE Connect na Play Store do seu celular (Pixel / Galaxy / Android) e pareie com o GSConnect no Fedora para liberar Notificações, Chamadas, Códigos 2FA, SFTP sem fio, Quick Share e Área de Transferência.');
        gGs.add(new Adw.ActionRow({
            title: gsInstalled ? 'GSConnect detectado no sistema' : 'GSConnect não encontrado',
            subtitle: gsInstalled
                ? 'Ative a extensão GSConnect e pareie o KDE Connect do smartphone para integração instantânea'
                : 'Instale a extensão GSConnect (ou KDE Connect) para recursos em tempo real via Wi-Fi',
        }));
        gGs.add(switchRow(settings, 'galaxy-gsconnect-enabled', 'Usar ponte GSConnect / KDE Connect',
            'Conecta automaticamente ao seu smartphone via D-Bus para notificações, chamadas, SFTP e Quick Share'));

        const gsDevRow = new Adw.EntryRow({title: 'ID ou nome no GSConnect (opcional, vazio = automático)'});
        gsDevRow.text = settings.get_string('galaxy-gsconnect-device-id');
        gsDevRow.connect('changed', () => settings.set_string('galaxy-gsconnect-device-id', gsDevRow.text.trim()));
        gGs.add(gsDevRow);

        gGs.add(switchRow(settings, 'galaxy-call-popup', 'Cartão flutuante para chamadas recebidas',
            'Exibe card em vidro quando o celular tocar, com botão Silenciar e pausa automática de mídia'));
        gGs.add(switchRow(settings, 'galaxy-otp-autocopy', 'Auto-OTP (copiar códigos 2FA automaticamente)',
            'Detecta códigos de verificação (SMS/WhatsApp) recebidos no celular e deixa prontos no Ctrl+V'));
        gGs.add(switchRow(settings, 'galaxy-clipboard-autosync', 'Área de Transferência Universal automática',
            'Envia automaticamente textos copiados no PC para o celular via GSConnect (senhas, chaves e tokens são filtrados)'));

        const gHa = newGroup(page, 'Integração via Home Assistant Companion',
            'Instale o app Home Assistant no Smartphone (Pixel / Galaxy) e no Smartwatch (Pixel Watch / Galaxy Watch) para receber baterias, passos, BPM, sono, DND e "Encontrar celular" sem cabo USB.');
        const haStatus = new Adw.ActionRow({
            title: loadConfig() ? 'Home Assistant conectado' : 'Home Assistant ainda não configurado',
            subtitle: loadConfig()
                ? 'As entidades do Smartphone e do Smartwatch são detectadas automaticamente'
                : 'Configure a URL e token na aba Applets → Casa para ativar telemetria sem fio',
        });
        gHa.add(haStatus);

        gHa.add(switchRow(settings, 'galaxy-ha-auto', 'Detecção automática de sensores',
            'Encontra automaticamente bateria, passos, BPM, sono e alarmes do Smartphone e Watch no Home Assistant'));

        const phonePref = new Adw.EntryRow({title: 'Prefixo do Smartphone no HA (opcional, vazio = auto)'});
        phonePref.text = settings.get_string('galaxy-ha-phone-prefix');
        phonePref.connect('changed', () => settings.set_string('galaxy-ha-phone-prefix', phonePref.text.trim()));
        gHa.add(phonePref);

        const phoneNotify = new Adw.EntryRow({title: 'Serviço notify do Smartphone (ex.: mobile_app_pixel_9_pro_xl)'});
        phoneNotify.text = settings.get_string('galaxy-ha-notify-service');
        phoneNotify.connect('changed', () => settings.set_string('galaxy-ha-notify-service', phoneNotify.text.trim()));
        gHa.add(phoneNotify);

        const watchPref = new Adw.EntryRow({title: 'Prefixo do Watch no HA (opcional, vazio = auto)'});
        watchPref.text = settings.get_string('galaxy-ha-watch-prefix');
        watchPref.connect('changed', () => settings.set_string('galaxy-ha-watch-prefix', watchPref.text.trim()));
        gHa.add(watchPref);

        const watchNotify = new Adw.EntryRow({title: 'Serviço notify do Watch (opcional, vazio = auto)'});
        watchNotify.text = settings.get_string('galaxy-ha-watch-notify-service');
        watchNotify.connect('changed', () => settings.set_string('galaxy-ha-watch-notify-service', watchNotify.text.trim()));
        gHa.add(watchNotify);
    }

    // ---------------- Ecossistema 2/4: Smartphone ----------------
    _buildGalaxyS26(page, settings) {
        const g1 = newGroup(page, 'Modo Desktop / DeX & Display Virtual (scrcpy)',
            'Abre uma área de trabalho independente do Smartphone (Pixel / Galaxy — inclusive 21:9 ultrawide) ou apps individuais em janela nativa.');
        g1.add(comboRow(settings, 'galaxy-s26-dex-preset', 'Resolução do Modo Desktop / DeX',
            DEX_PRESETS.map(([id, label]) => [id, label]),
            'Tamanho da janela virtual aberta ao clicar em Modo Desktop / DeX'));
        g1.add(switchRow(settings, 'galaxy-s26-screen-off', 'Manter tela física do celular desligada (-S)',
            'Economiza bateria e evita burn-in enquanto usa Modo Desktop ou apps no monitor'));

        const serialRow = new Adw.EntryRow({title: 'Serial ou IP:porta ADB preferido (vazio = automático)'});
        serialRow.text = settings.get_string('galaxy-s26-serial');
        serialRow.connect('changed', () => settings.set_string('galaxy-s26-serial', serialRow.text.trim()));
        g1.add(serialRow);

        // Pareamento e conexão manual ADB por Wi-Fi (migrado do antigo applet Celular)
        const VALID_ADB_ADDR = /^[a-zA-Z0-9._-]+:\d{2,5}$/;
        const VALID_ADB_CODE = /^\d{6}$/;
        const pairAddrRow = new Adw.EntryRow({title: 'Parear sem cabo (Android 11+): IP:porta'});
        const pairCodeRow = new Adw.EntryRow({title: 'Código de pareamento (6 dígitos)'});
        const pairBtn = new Gtk.Button({label: 'Parear', valign: Gtk.Align.CENTER});
        pairBtn.add_css_class('suggested-action');
        const pairStatusRow = new Adw.ActionRow({
            title: 'Conexão manual ADB por Wi-Fi',
            subtitle: 'Use "Depuração sem fio" no Android para parear com código ou conectar por IP:porta.',
        });
        pairBtn.connect('clicked', () => {
            const addr = pairAddrRow.text.trim();
            const code = pairCodeRow.text.trim();
            if (!VALID_ADB_ADDR.test(addr) || !VALID_ADB_CODE.test(code)) {
                pairStatusRow.subtitle = 'Informe IP:porta válido e código de 6 dígitos.';
                return;
            }
            const adb = GLib.find_program_in_path('adb');
            if (!adb) {
                pairStatusRow.subtitle = 'adb não encontrado (instale android-tools).';
                return;
            }
            pairBtn.sensitive = false;
            pairStatusRow.subtitle = `Pareando com ${addr}…`;
            try {
                const p = Gio.Subprocess.new([adb, 'pair', addr, code],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                p.communicate_utf8_async(null, null, (proc, res) => {
                    pairBtn.sensitive = true;
                    try {
                        const [, out, err] = proc.communicate_utf8_finish(res);
                        const msg = `${out || ''} ${err || ''}`.trim() || (proc.get_successful() ? 'Pareado!' : 'Falha ao parear');
                        pairStatusRow.subtitle = msg.slice(0, 140);
                    } catch (e) {
                        pairStatusRow.subtitle = `Erro: ${e.message}`;
                    }
                });
            } catch (e) {
                pairBtn.sensitive = true;
                pairStatusRow.subtitle = `Erro: ${e.message}`;
            }
        });
        const connBtn = new Gtk.Button({label: 'Conectar IP', valign: Gtk.Align.CENTER});
        connBtn.connect('clicked', () => {
            const addr = (serialRow.text.trim() || pairAddrRow.text.trim());
            if (!VALID_ADB_ADDR.test(addr)) {
                pairStatusRow.subtitle = 'Informe IP:porta no campo Serial/IP acima.';
                return;
            }
            const adb = GLib.find_program_in_path('adb');
            if (!adb) {
                pairStatusRow.subtitle = 'adb não encontrado (instale android-tools).';
                return;
            }
            connBtn.sensitive = false;
            pairStatusRow.subtitle = `Conectando a ${addr}…`;
            try {
                const p = Gio.Subprocess.new([adb, 'connect', addr],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                p.communicate_utf8_async(null, null, (proc, res) => {
                    connBtn.sensitive = true;
                    try {
                        const [, out, err] = proc.communicate_utf8_finish(res);
                        const msg = `${out || ''} ${err || ''}`.trim() || (proc.get_successful() ? 'Conectado!' : 'Falha ao conectar');
                        pairStatusRow.subtitle = msg.slice(0, 140);
                    } catch (e) {
                        pairStatusRow.subtitle = `Erro: ${e.message}`;
                    }
                });
            } catch (e) {
                connBtn.sensitive = true;
                pairStatusRow.subtitle = `Erro: ${e.message}`;
            }
        });
        pairCodeRow.add_suffix(pairBtn);
        pairStatusRow.add_suffix(connBtn);
        g1.add(pairAddrRow);
        g1.add(pairCodeRow);
        g1.add(pairStatusRow);

        const gCam = newGroup(page, 'Webcam 4K Pro (Pixel / Galaxy no Teams, Meet e OBS)',
            'Usa as câmeras do celular como webcam virtual do Linux (ou UVC nativo no Pixel via USB-C) — também acessível direto dentro do applet Reunião.');
        gCam.add(comboRow(settings, 'galaxy-s26-cam-facing', 'Lente padrão', CAM_FACINGS));
        gCam.add(comboRow(settings, 'galaxy-s26-cam-size', 'Resolução da câmera', CAM_SIZES));

        const devRow = new Adw.EntryRow({title: 'Dispositivo virtual v4l2loopback'});
        devRow.text = settings.get_string('galaxy-s26-v4l2-dev');
        devRow.connect('changed', () => settings.set_string('galaxy-s26-v4l2-dev', devRow.text.trim() || '/dev/video10'));
        gCam.add(devRow);

        const v4lExists = GLib.file_test(settings.get_string('galaxy-s26-v4l2-dev') || '/dev/video10', GLib.FileTest.EXISTS);
        const v4lRow = new Adw.ActionRow({
            title: v4lExists ? 'Dispositivo virtual pronto' : 'Ativar webcam virtual (v4l2loopback)',
            subtitle: v4lExists
                ? 'Já detectado — o smartphone aparecerá automaticamente como câmera no Teams/Meet'
                : 'Copie o comando único para criar a webcam virtual no Fedora (sem ele abre em modo prévia)',
        });
        const copyV4lBtn = new Gtk.Button({label: 'Copiar comando', valign: Gtk.Align.CENTER});
        copyV4lBtn.connect('clicked', () => {
            this._window?.get_clipboard()?.set(V4L2_SETUP_CMD);
            copyV4lBtn.label = 'Copiado ✓';
            GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                copyV4lBtn.label = 'Copiar comando';
                return GLib.SOURCE_REMOVE;
            });
        });
        v4lRow.add_suffix(copyV4lBtn);
        gCam.add(v4lRow);

        const gGal = newGroup(page, 'Galeria Sincronizada (Fotos & Prints)',
            'Sincroniza automaticamente fotos da câmera e capturas de tela do celular para a pasta de Fotos do computador (Loupe / Arquivos / Quick Look).');
        gGal.add(switchRow(settings, 'galaxy-gallery-autosync', 'Sincronização automática da Galeria (ADB)',
            'Puxa automaticamente fotos e prints novos assim que o celular entra no Wi-Fi ou USB, preservando EXIF e datas'));
        gGal.add(spinRow(settings, 'galaxy-gallery-interval-min', 'Intervalo da sincronização (minutos)',
            'Com que frequência verificar novas fotos enquanto o celular estiver conectado', 1, 60, 1));
        gGal.add(switchRow(settings, 'galaxy-gallery-organize-date', 'Organizar em subpastas Ano/Mês',
            'Salva as fotos sincronizadas em subpastas (ex.: 2026/12) dentro da pasta da Galeria'));

        const galRow = new Adw.ActionRow({
            title: 'Pasta local de Fotos/Prints do celular',
            subtitle: settings.get_string('galaxy-s26-gallery-dir') || '~/Imagens/Galaxy S26',
        });
        const pickGalBtn = new Gtk.Button({label: 'Escolher pasta…', valign: Gtk.Align.CENTER});
        pickGalBtn.connect('clicked', () => {
            const dlg = new Gtk.FileDialog({title: 'Escolher pasta da Galeria Mobile'});
            dlg.select_folder(this._window, null, (d, res) => {
                try {
                    const p = d.select_folder_finish(res)?.get_path();
                    if (!p) return;
                    settings.set_string('galaxy-s26-gallery-dir', p);
                    galRow.subtitle = p;
                } catch (_e) {}
            });
        });
        const pinStackBtn = new Gtk.Button({label: 'Fixar na Dock', valign: Gtk.Align.CENTER});
        pinStackBtn.add_css_class('suggested-action');
        pinStackBtn.connect('clicked', () => {
            const p = settings.get_string('galaxy-s26-gallery-dir') || '~/Imagens/Galaxy S26';
            const full = p.startsWith('~/') ? GLib.build_filenamev([GLib.get_home_dir(), p.slice(2)]) : p;
            try { GLib.mkdir_with_parents(full, 0o755); } catch (_e) {}
            const cur = settings.get_strv('dock-custom-stacks');
            if (!cur.includes(full) && !cur.includes(p))
                settings.set_strv('dock-custom-stacks', [...cur, full]);
            pinStackBtn.label = 'Na Dock ✓';
        });
        galRow.add_suffix(pickGalBtn);
        galRow.add_suffix(pinStackBtn);
        gGal.add(galRow);

        const stUrlRow = new Adw.EntryRow({title: 'URL local do Syncthing (opcional, somente localhost)'});
        stUrlRow.text = settings.get_string('galaxy-gallery-syncthing-url');
        stUrlRow.connect('changed', () => {
            const val = stUrlRow.text.trim();
            if (!val || isLocalSyncthingUrl(val))
                settings.set_string('galaxy-gallery-syncthing-url', val);
        });
        gGal.add(stUrlRow);

        const gQs = newGroup(page, 'Quick Share Bidirecional (Celular ↔ PC)',
            'Receba arquivos do celular via GSConnect ou Taildrop com cartão flutuante, e envie arquivos do PC em 1 clique.');
        gQs.add(switchRow(settings, 'galaxy-quickshare-popup', 'Pop-up flutuante ao receber arquivo',
            'Mostra prévia e botões Abrir, Copiar, Prateleira e Pasta quando o celular enviar um arquivo'));
        gQs.add(switchRow(settings, 'galaxy-quickshare-taildrop', 'Receber automaticamente via Taildrop',
            'Salva arquivos enviados pelo app Tailscale do celular em ~/Downloads/Galaxy Drop automaticamente'));

        const gMc = newGroup(page, 'Multi Control & Instant Hotspot 5G',
            'Use mouse e teclado do notebook direto na tela do smartphone e conecte ao Roteador 5G em 1 clique quando ficar sem Wi-Fi.');
        gMc.add(comboRow(settings, 'galaxy-multicontrol-mode', 'Modo do Multi Control', MULTICONTROL_MODES));
        gMc.add(comboRow(settings, 'galaxy-multicontrol-edge', 'Gatilho na borda da tela', MULTICONTROL_EDGES,
            'Encostar o ponteiro na borda escolhida por 0,5 s ativa ou foca o Multi Control'));
        const hsRow = new Adw.EntryRow({title: 'Nome da rede Wi-Fi (SSID) do Hotspot do celular'});
        hsRow.text = settings.get_string('galaxy-hotspot-ssid');
        hsRow.connect('changed', () => settings.set_string('galaxy-hotspot-ssid', hsRow.text.trim()));
        gMc.add(hsRow);
        gMc.add(switchRow(settings, 'galaxy-hotspot-auto-prompt', 'Oferecer Instant Hotspot quando ficar sem internet',
            'Mostra atalho para ligar e conectar ao Roteador 5G do celular se o Wi-Fi cair'));

        const gApps = newGroup(page, 'Apps do Smartphone em Janela Nativa',
            'Atalhos exibidos no cartão do Smartphone para abrir cada app em uma janela independente.');
        const appRows = [];
        const addEntry = new Adw.EntryRow({title: 'Adicionar app (formato: pacote.android|Nome)'});
        const addBtn = new Gtk.Button({label: 'Adicionar', valign: Gtk.Align.CENTER});
        addBtn.add_css_class('suggested-action');
        const rebuildApps = () => {
            for (const r of appRows.splice(0))
                gApps.remove(r);
            for (const app of parsePinnedApps(settings.get_strv('galaxy-s26-pinned-apps'))) {
                const row = new Adw.ActionRow({title: app.label, subtitle: app.pkg});
                const rm = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER});
                rm.add_css_class('flat');
                rm.connect('clicked', () => {
                    const next = settings.get_strv('galaxy-s26-pinned-apps').filter(x => !x.startsWith(`${app.pkg}|`) && x !== app.pkg);
                    settings.set_strv('galaxy-s26-pinned-apps', next);
                });
                row.add_suffix(rm);
                gApps.add(row);
                appRows.push(row);
            }
        };
        addBtn.connect('clicked', () => {
            const val = addEntry.text.trim();
            if (!val) return;
            const cur = settings.get_strv('galaxy-s26-pinned-apps');
            if (!cur.includes(val))
                settings.set_strv('galaxy-s26-pinned-apps', [...cur, val]);
            addEntry.text = '';
        });
        addEntry.add_suffix(addBtn);
        gApps.add(addEntry);
        rebuildApps();
        const sigApps = settings.connect('changed::galaxy-s26-pinned-apps', rebuildApps);
        page.connect('destroy', () => settings.disconnect(sigApps));
    }

    // ---------------- Ecossistema 3/4: Fones (Pixel Buds / Galaxy Buds) ----------------
    _buildGalaxyBuds(page, settings) {
        this._addBluetoothPickerGroup(
            page,
            settings,
            'galaxy-buds-mac',
            'Dispositivo Fones (Pixel Buds / Galaxy Buds)',
            'Selecione seus Pixel Buds Pro 2 ou Galaxy Buds pareados para habilitar Auto-Switch ("Puxar pro PC"), pop-up instantâneo e controles acústicos.',
            /pixel\s*buds|galaxy\s*buds|buds/i
        );

        const g1 = newGroup(page, 'Pop-up & Automação',
            'Experiência fluida no desktop Linux para Pixel Buds e Galaxy Buds.');
        g1.add(switchRow(settings, 'galaxy-buds-popup', 'Pop-up flutuante ao conectar os Buds',
            'Mostra cartão translúcido com baterias (Esq / Dir / Estojo) e botões de ANC ao abrir/conectar'));
        g1.add(switchRow(settings, 'galaxy-buds-auto-anc', 'Ativar ANC automaticamente em Foco e Reunião',
            'Liga Cancelamento de Ruído ao iniciar Pomodoro ou câmera de reunião e restaura ao terminar'));
        g1.add(switchRow(settings, 'galaxy-buds-autoswitch', 'Auto-Switch inteligente (PC ↔ Celular)',
            'Conecta os Buds ao PC quando você dá play em mídia local e pausa a mídia do PC quando o celular toca chamada'));

        const g2 = newGroup(page, 'Controle Acústico & Equalizador',
            'Pixel Buds Pro 2 usam pbpctrl/hpctl (protocolo Maestro); Galaxy Buds usam RFCOMM nativo.');
        g2.add(comboRow(settings, 'galaxy-buds-anc-mode', 'Modo acústico padrão',
            BUDS_ANC_MODES.map(([id, , desc]) => [id, desc])));
        g2.add(spinRow(settings, 'galaxy-buds-ambient-level', 'Intensidade do Som Ambiente',
            'Nível de amplificação externa no modo Ambiente (1 suave → 4 máximo)', 1, 4, 1));
        g2.add(switchRow(settings, 'galaxy-buds-voice-detect', 'Detecção de Voz',
            'Reduz o volume e ativa Som Ambiente automaticamente quando você fala'));
        g2.add(comboRow(settings, 'galaxy-buds-eq', 'Equalizador', BUDS_EQ_PRESETS));
        g2.add(switchRow(settings, 'galaxy-buds-gaming', 'Modo Jogo (baixa latência)',
            'Minimiza o atraso de áudio em vídeos, chamadas e jogos'));
        g2.add(switchRow(settings, 'galaxy-buds-lock-touch', 'Travar controles de toque nos fones',
            'Evita pausar ou trocar de música ao ajeitar os fones no ouvido'));
    }

    // ---------------- Ecossistema 4/4: Smartwatch (Pixel Watch / Galaxy Watch) ----------------
    _buildGalaxyWatch(page, settings) {
        this._addBluetoothPickerGroup(
            page,
            settings,
            'galaxy-watch-mac',
            'Dispositivo Smartwatch (Pixel Watch / Galaxy Watch)',
            'Vincule o Bluetooth do Pixel Watch ou Galaxy Watch para monitorar bateria BLE e habilitar o Bloqueio Inteligente por Proximidade.',
            /pixel\s*watch|galaxy\s*watch|watch/i
        );

        const g1 = newGroup(page, 'Saúde, Bem-Estar & Rotina',
            'Sincroniza Passos, Frequência Cardíaca (BPM), Sono, Energia e Próximo Alarme via Home Assistant Companion no Watch.');
        g1.add(spinRow(settings, 'galaxy-watch-step-goal', 'Meta diária de passos',
            'Usada na barra de progresso do applet e do widget do Smartwatch', 1000, 30000, 500));
        g1.add(switchRow(settings, 'galaxy-watch-sync-dnd', 'Sincronizar Não Perturbe com o Watch',
            'Silencia o relógio automaticamente quando você entra em Pomodoro ou Reunião no computador'));

        const g2 = newGroup(page, 'Bloqueio Inteligente por Proximidade (BLE)',
            'Bloqueia a tela automaticamente se você se afastar do computador usando o Smartwatch (só arma depois de detectar o relógio por perto).');
        g2.add(switchRow(settings, 'galaxy-watch-proximity-lock', 'Ativar bloqueio automático por afastamento',
            'Exibe um aviso de 5 segundos antes de travar a tela quando o Watch sai do alcance'));
        g2.add(spinRow(settings, 'galaxy-watch-rssi-threshold', 'Sensibilidade de distância (RSSI em dBm)',
            'Valores maiores (ex.: -70) bloqueiam mais perto; valores menores (ex.: -85) permitem ir mais longe', -95, -50, 2));
        g2.add(spinRow(settings, 'galaxy-watch-away-seconds', 'Tempo fora de alcance antes de bloquear (segundos)',
            'Evita bloqueios acidentais se você apenas levantar por alguns segundos', 8, 120, 2));
    }

    // ---------------- Temas: estilo dos menus ----------------
    _buildEstilo(page, settings) {
        const estilo = newGroup(page, 'Estilo visual',
            'Vale para todos os menus do ShellDeck, o calendário, a Casa, os diálogos (encerrar sessão), as notificações e o histórico de cópias.');
        estilo.add(comboRow(settings, 'visual-style', 'Estilo visual dos menus', [
            ['padrao', 'Padrão do GNOME'], ['discreto', 'Discreto (sem azul)'],
            ['vidro', 'Vidro (translúcido)'], ['compacto', 'Compacto (denso)'],
            ['claro', 'Claro (menus claros)'], ['whitesur', 'WhiteSur (estilo macOS)'],
            ['gnome-blur', 'GNOME com blur (fundo desfocado)']]));
        estilo.add(switchRow(settings, 'menu-animation', 'Animação ao abrir os menus',
            'Os menus deslizam e aparecem suavemente'));
        estilo.add(switchRow(settings, 'liquid-glass-sheen', 'Brilho especular Liquid Glass',
            'Adiciona reflexo fino nas bordas do vidro e iluminação sutil acompanhando o cursor em menus, Dock, Drop Shelf e overlays'));
        estilo.add(switchRow(settings, 'liquid-glass-accent-sync', 'Wallpaper Accent Sync (cor viva no Liquid Glass)',
            'Extrai automaticamente a cor de acento do papel de parede atual e aplica um reflexo suave no Liquid Glass e nas Ilhas da Topbar'));

        newGroup(page, 'Desfoque',
            'O estilo "GNOME com blur" usa o Blur my Shell, que faz parte do ShellDeck (liga e desliga em Geral → Recursos do ShellDeck). As demais opções do desfoque ' +
            '(barra, visão geral, janelas…) ficam em "Desfoque (Blur my Shell)".');
    }

    // ---------------- Barra ----------------
    _buildBarra(page, settings) {
        const fundo = newGroup(page, 'Fundo da barra',
            'Transparência e cor (une o Panel Color Matcher e o Transparent Top Bar).');
        fundo.add(comboRow(settings, 'bar-mode', 'Fundo', [['padrao', 'Padrão do GNOME'],
            ['transparente', 'Transparente'], ['cor', 'Cor do papel de parede / janela'],
            ['ilhas', 'Ilhas Flutuantes (morph ao maximizar)']]));
        fundo.add(switchRow(settings, 'bar-color-transparent-free', 'No modo "cor": transparente quando nenhuma janela encosta',
            'Livre = totalmente transparente; janela encostada = a barra pega a cor dela'));
        fundo.add(spinRow(settings, 'bar-opacity', 'Opacidade do fundo transparente (%)',
            '0 = totalmente transparente (vale quando nenhuma janela encosta)', 0, 100, 5));
        fundo.add(switchRow(settings, 'bar-solid-near-windows', 'Fundo sólido quando uma janela encosta na barra',
            'No modo transparente, volta ao normal com janela maximizada'));
        fundo.add(comboRow(settings, 'bar-text', 'Cor do texto e dos ícones',
            [['auto', 'Automático'], ['claro', 'Claro'], ['escuro', 'Escuro']]));
        fundo.add(switchRow(settings, 'bar-shadow', 'Sombra no texto e nos ícones'));
        fundo.add(switchRow(settings, 'bar-hide-activities', 'Ocultar botão de Áreas de Trabalho (Atividades)',
            'Remove o indicador de áreas de trabalho no canto superior esquerdo para liberar espaço na barra'));
        fundo.add(switchRow(settings, 'bar-autohide', 'Auto-Hide Zen (ocultar com janela maximizada)',
            'Recolhe suavemente a barra superior quando uma janela encosta e reaparece ao encostar o mouse no topo'));
        fundo.add(switchRow(settings, 'clock-now-enabled', 'Relógio "Now" Contextual',
            'Exibe um aviso ultra discreto ao lado do relógio quando há reunião em até 15 min ou bateria ≤ 20%'));
        fundo.add(switchRow(settings, 'bar-scroll-workspaces', 'Scroll na área livre da barra troca área de trabalho',
            'Role o mouse sobre o espaço vazio da barra superior para alternar entre áreas de trabalho'));

        const esp = newGroup(page, 'Espaço entre os itens');
        esp.add(switchRow(settings, 'spacing-enabled', 'Controlar o espaço entre os itens',
            'Define o respiro lateral de cada botão da barra'));
        const px = spinRow(settings, 'spacing-px', 'Espaço lateral de cada item (px)',
            'Mexer aqui liga o controle automaticamente', 0, 30, 1);
        px.connect('notify::value', () => {
            if (!settings.get_boolean('spacing-enabled'))
                settings.set_boolean('spacing-enabled', true);
        });
        esp.add(px);
        esp.add(switchRow(settings, 'spacing-all-items', 'Aplicar a todos os itens da barra',
            'Desligado: só os applets do ShellDeck'));
    }

    // ---------------- Bandeja ----------------
    _buildBandeja(page, settings) {
        const comp = newGroup(page, 'Comportamento do grupo');
        comp.add(spinRow(settings, 'tray-auto-collapse', 'Recolher sozinha após (segundos)', '0 = nunca', 0, 300, 5));

        this._trayGroup = newGroup(page, 'Itens da barra',
            'Itens ligados são escondidos atrás do botão ‹ ›. Arraste um item para fora do grupo para deixá-lo sempre visível.');
        this._fillTray(settings);
        const sigTrayId = settings.connect('changed::tray-known', () => this._fillTray(settings));
        page.connect('destroy', () => settings.disconnect(sigTrayId));

        this._appsGroup = newGroup(page, 'Apps da bandeja',
            'Fixe apps FORA do grupo e escolha o ícone de cada um.');
        this._fillApps(settings);
    }

    // ---------------- Agenda ----------------
    _buildAgenda(page, settings) {
        const g = newGroup(page, 'Calendário');
        g.add(switchRow(settings, 'calendar-tweaks', 'Calendário com agenda ao lado',
            'Sem relógios mundiais nem clima; inclui o campo de evento rápido'));
        g.add(switchRow(settings, 'notifications-in-bell', 'Notificações no sino',
            'Move a lista de notificações do calendário para o applet do sino'));

        const av = newGroup(page, 'Avisos de compromisso',
            'O ícone da Agenda fica na barra enquanto houver compromissos nos próximos 7 dias. ' +
            'No aviso urgente ele fica vermelho e pulsa até você clicar em "Ciente".');
        av.add(spinRow(settings, 'agenda-urgente', 'Aviso urgente (minutos antes)',
            'Pulsa até o "Ciente". 0 desliga o aviso urgente', 0, 240));
        const extra = new Adw.EntryRow({title: 'Outros avisos, em minutos antes (ex.: 60, 1440)',
            text: settings.get_strv('agenda-avisos').join(', '), show_apply_button: true});
        extra.connect('apply', () => {
            const nums = extra.text.split(/[,;\s]+/).map(x => parseInt(x, 10)).filter(n => n > 0);
            settings.set_strv('agenda-avisos', [...new Set(nums)].map(String));
        });
        av.add(extra);
        av.add(switchRow(settings, 'agenda-notificar', 'Também enviar notificação',
            'Uma notificação estilizada em cada aviso'));
    }

    // ---------------- Clima ----------------
    _buildClima(page, settings) {
        const g = newGroup(page, 'Cidade e Bairro',
            'Quando a localização automática está ligada, o ShellDeck faz apenas 1 consulta leve ao conectar na rede (sem GPS contínuo, zero impacto na bateria).');
        g.add(switchRow(settings, 'weather-auto-location', 'Detectar cidade e bairro automaticamente',
            'Atualiza cidade e bairro ao trocar de rede Wi-Fi ou ao clicar em atualizar'));
        const nb = settings.get_string('weather-neighborhood');
        const city = settings.get_string('weather-name') || 'Nenhuma';
        const current = new Adw.ActionRow({title: 'Local atual',
            subtitle: nb ? `${nb}, ${city}` : city});
        g.add(current);
        const entry = new Adw.EntryRow({title: 'Buscar cidade (ex.: São Paulo)'});
        entry.set_show_apply_button(true);
        g.add(entry);
        const results = new Adw.PreferencesGroup({title: 'Resultados'});
        page.add(results);
        let rows = [];
        entry.connect('apply', async () => {
            rows.forEach(r => results.remove(r));
            rows = [];
            try {
                const r = await getJson('https://geocoding-api.open-meteo.com/v1/search?count=6&language=pt&name=' +
                    encodeURIComponent(entry.text.trim()));
                for (const c of r.results ?? []) {
                    const label = [c.name, c.admin1, c.country].filter(Boolean).join(', ');
                    const row = new Adw.ActionRow({title: label, subtitle: `${c.latitude.toFixed(2)}, ${c.longitude.toFixed(2)}`,
                        activatable: true});
                    row.connect('activated', () => {
                        settings.set_boolean('weather-auto-location', false);
                        settings.set_string('weather-neighborhood', '');
                        settings.set_string('weather-name', c.name);
                        settings.set_double('weather-lat', c.latitude);
                        settings.set_double('weather-lon', c.longitude);
                        current.subtitle = label;
                    });
                    results.add(row);
                    rows.push(row);
                }
                if (!rows.length) {
                    const row = new Adw.ActionRow({title: 'Nada encontrado'});
                    results.add(row);
                    rows.push(row);
                }
            } catch (e) {
                const row = new Adw.ActionRow({title: `Falhou: ${e.message}`});
                results.add(row);
                rows.push(row);
            }
        });
        const net = newGroup(page, 'Rede');
        net.add(switchRow(settings, 'net-show-speed', 'Velocidade de rede na barra', 'Mostra ↓ e ↑ ao lado do ícone do applet Rede'));
    }

    // ---------------- Casa (Home Assistant) ----------------
    _buildCasa(page, settings) {
        const client = new HaClient();
        const oauthScript = this.dir.get_child('lib').get_child('casa').get_child('ha_oauth.py').get_path();
        const curCfg = loadConfig();
        const con = newGroup(page, 'Conexão com o Home Assistant / Nabu Casa',
            'Cole o link da sua conta Nabu Casa (ex.: https://xxxx.ui.nabu.casa) ou endereço local e clique em "Entrar no navegador". ' +
            'O ShellDeck autentica automaticamente (OAuth2 com renovação automática) e puxa todos os seus dispositivos.');
        const url = new Adw.EntryRow({
            title: 'Link Nabu Casa ou endereço local (ex.: https://xxxx.ui.nabu.casa)',
            text: loadUrl(),
        });
        const status = new Adw.ActionRow({
            title: 'Estado',
            subtitle: curCfg
                ? (curCfg.auth_type === 'oauth' ? 'Conectado via Nabu Casa / OAuth' : 'Configurado via token manual')
                : 'Não conectado',
        });

        // Botões principais de ação em linha própria (sem espremer o texto)
        const actRow = new Adw.PreferencesRow({activatable: false, selectable: false});
        const actBox = new Gtk.Box({
            spacing: 8,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
            hexpand: true,
        });
        const oauthBtn = new Gtk.Button({label: 'Entrar no navegador (Nabu Casa / HA)', hexpand: true});
        oauthBtn.add_css_class('suggested-action');
        const autoImportBtn = new Gtk.Button({label: 'Puxar todos os dispositivos'});
        const save = new Gtk.Button({label: 'Salvar token manual'});
        actBox.append(oauthBtn);
        actBox.append(autoImportBtn);
        actBox.append(save);
        actRow.set_child(actBox);

        const tokenExp = new Adw.ExpanderRow({
            title: 'Token de longa duração (opcional / avançado)',
            subtitle: 'Use apenas se preferir não entrar pelo navegador',
        });
        const token = new Adw.PasswordEntryRow({title: 'Token de acesso'});
        if (curCfg && curCfg.auth_type !== 'oauth')
            token.text = curCfg.token;
        tokenExp.add_row(token);

        con.add(url);
        con.add(status);
        con.add(actRow);
        con.add(tokenExp);

        const look = newGroup(page, 'Aparência', 'A Casa usa o estilo visual escolhido em Geral → Estilo visual dos menus.');
        look.add(spinRow(settings, 'casa-columns', 'Cartões por linha', '', 2, 4));

        const sel = newGroup(page, 'Seus cartões', 'Renomeie e reordene. A ordem vale dentro de cada seção.');
        const find = newGroup(page, 'Dispositivos do Home Assistant', 'Ligue os que quer ver no menu, separados por tipo.');
        const filter = new Adw.EntryRow({title: 'Filtrar por nome ou id'});
        find.add(filter);
        let typeGroups = [];
        let allRows = [];
        const names = () => { try { return JSON.parse(settings.get_string('casa-names')); } catch (_e) { return {}; } };
        const setCards = list => settings.set_strv('casa-cards', list);
        let selRows = [];
        const buildSelected = ents => {
            selRows.forEach(r => sel.remove(r));
            selRows = [];
            const byId = new Map(ents.map(e => [e.id, e]));
            const cards = settings.get_strv('casa-cards');
            cards.forEach((id, i) => {
                const row = new Adw.EntryRow({title: id, text: names()[id] ?? byId.get(id)?.name ?? ''});
                row.set_show_apply_button(true);
                row.connect('apply', () => {
                    const n = names();
                    const t = row.text.trim();
                    if (t && t !== byId.get(id)?.name)
                        n[id] = t;
                    else
                        delete n[id];
                    settings.set_string('casa-names', JSON.stringify(n));
                });
                const mk = (icon, delta) => {
                    const b = new Gtk.Button({icon_name: icon, valign: Gtk.Align.CENTER, css_classes: ['flat']});
                    b.connect('clicked', () => {
                        const list = settings.get_strv('casa-cards');
                        const j = i + delta;
                        if (j < 0 || j >= list.length)
                            return;
                        [list[i], list[j]] = [list[j], list[i]];
                        setCards(list);
                        buildSelected(ents);
                    });
                    return b;
                };
                row.add_suffix(mk('go-up-symbolic', -1));
                row.add_suffix(mk('go-down-symbolic', 1));
                sel.add(row);
                selRows.push(row);
            });
        };

        const DOMAINS = ['light', 'switch', 'fan', 'input_boolean', 'climate', 'vacuum', 'media_player', 'camera',
            'lock', 'cover', 'scene', 'script', 'button', 'binary_sensor', 'sensor'];
        const AUTO_DOMAINS = new Set(['light', 'switch', 'fan', 'climate', 'vacuum', 'media_player', 'camera', 'lock', 'cover', 'scene']);
        let lastLoadedEnts = [];
        let lastDeviceMap = {};
        let lastGroups = [];

        const autoImportAll = (groups = lastGroups) => {
            // Importa 1 ÚNICO cartão principal por aparelho físico (ex.: 1 cartão para o Aspirador,
            // com todas as configurações dele acessíveis dentro do botão do aparelho)
            const list = (groups ?? [])
                .filter(g => AUTO_DOMAINS.has(g.primary.domain) && !g.primary.unavailable)
                .map(g => g.primary.id);
            if (list.length) {
                setCards(list);
                buildSelected(lastLoadedEnts);
                for (const row of allRows) {
                    if (row._isPrimarySwitch)
                        row._isPrimarySwitch.active = list.includes(row._entityId);
                }
                status.subtitle = `Conectado · ${list.length} aparelhos unificados importados!`;
            }
        };

        autoImportBtn.connect('clicked', async () => {
            if (!lastGroups.length)
                await load(true);
            else
                autoImportAll(lastGroups);
        });

        let oauthProc = null;
        oauthBtn.connect('clicked', () => {
            if (oauthProc) {
                try { oauthProc.force_exit(); } catch (_e) {}
                oauthProc = null;
                oauthBtn.label = 'Entrar no navegador (Nabu Casa / HA)';
                status.subtitle = 'Login cancelado.';
                return;
            }
            const rawUrl = url.text.trim();
            if (!rawUrl) {
                status.subtitle = 'Cole primeiro o link Nabu Casa (ex.: https://xxxx.ui.nabu.casa)';
                url.grab_focus();
                return;
            }
            oauthBtn.label = 'Cancelar login…';
            status.subtitle = 'Abrindo navegador para autorizar sua conta Home Assistant / Nabu Casa…';
            try {
                const proc = Gio.Subprocess.new(
                    ['python3', oauthScript, rawUrl],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                oauthProc = proc;
                proc.communicate_utf8_async(null, null, (p, res) => {
                    if (oauthProc === p)
                        oauthProc = null;
                    oauthBtn.label = 'Entrar no navegador (Nabu Casa / HA)';
                    try {
                        const [, out, err] = p.communicate_utf8_finish(res);
                        if (p.get_successful()) {
                            try {
                                const parsed = JSON.parse(out || '{}');
                                if (parsed.url)
                                    url.text = parsed.url;
                            } catch (_e) {}
                            status.subtitle = 'Autorizado! Buscando todos os seus dispositivos…';
                            load(settings.get_strv('casa-cards').length === 0);
                        } else {
                            status.subtitle = escMarkup(`Falhou: ${(err || 'Autorização cancelada').trim()}`);
                        }
                    } catch (e) {
                        status.subtitle = escMarkup(`Falhou: ${e.message}`);
                    }
                });
            } catch (e) {
                oauthProc = null;
                oauthBtn.label = 'Entrar no navegador (Nabu Casa / HA)';
                status.subtitle = escMarkup(`Falhou: ${e.message}`);
            }
        });
        this._window?.connect('close-request', () => {
            if (oauthProc) {
                try { oauthProc.force_exit(); } catch (_e) {}
                oauthProc = null;
            }
            return false;
        });

        const load = async (autoImport = false) => {
            let ents;
            try {
                ents = await client.states();
            } catch (e) {
                status.subtitle = escMarkup(`Falhou: ${e.message}`);
                return;
            }
            lastLoadedEnts = ents;
            const relevant = ents.filter(e => DOMAINS.includes(e.domain));
            lastDeviceMap = await client.deviceInfo(relevant.map(e => e.id));
            lastGroups = groupEntitiesByDevice(relevant, lastDeviceMap);

            status.subtitle = `Conectado · ${lastGroups.length} aparelhos (${relevant.length} entidades)`;
            typeGroups.forEach(g => page.remove(g));
            typeGroups = [];
            allRows = [];

            const TITLES = {light: 'Luzes', switch: 'Tomadas e interruptores', fan: 'Ventiladores e purificadores',
                input_boolean: 'Interruptores virtuais', climate: 'Ar-condicionado e clima', vacuum: 'Aspiradores',
                media_player: 'Mídia', camera: 'Câmeras', lock: 'Fechaduras', cover: 'Cortinas e portões',
                scene: 'Cenas', script: 'Scripts', button: 'Botões', binary_sensor: 'Sensores binários (portas, fumaça…)',
                sensor: 'Sensores'};
            const groupOf = new Map();
            const groupFor = domain => {
                if (!groupOf.has(domain)) {
                    const g = new Adw.PreferencesGroup({title: TITLES[domain] ?? domain});
                    page.add(g);
                    groupOf.set(domain, g);
                    typeGroups.push(g);
                }
                return groupOf.get(domain);
            };

            const isSubHidden = id => (settings.get_strv('casa-hidden-subentities') ?? []).includes(id);
            const setSubHidden = (id, hide) => {
                const cur = settings.get_strv('casa-hidden-subentities') ?? [];
                const next = hide ? (cur.includes(id) ? cur : [...cur, id]) : cur.filter(x => x !== id);
                settings.set_strv('casa-hidden-subentities', next);
            };

            for (const dev of lastGroups) {
                const e = dev.primary;
                const grp = groupFor(e.domain);

                if (dev.extras.length > 0) {
                    // Aparelho com múltiplas configurações: 1 único ExpanderRow com toggle do cartão principal
                    // + toggles individuais para exibir/ocultar cada sub-configuração dentro do aparelho!
                    const exp = new Adw.ExpanderRow({
                        title: escMarkup(dev.deviceName),
                        subtitle: escMarkup(`${e.id} · ${dev.extras.length} configurações internas`),
                    });
                    const sw = new Gtk.Switch({
                        valign: Gtk.Align.CENTER,
                        active: settings.get_strv('casa-cards').includes(e.id),
                    });
                    sw.connect('notify::active', () => {
                        const list = settings.get_strv('casa-cards').filter(x => x !== e.id);
                        if (sw.active)
                            list.push(e.id);
                        setCards(list);
                        buildSelected(ents);
                    });
                    exp.add_suffix(sw);

                    for (const sub of dev.extras) {
                        const subRow = new Adw.SwitchRow({
                            title: escMarkup(shortSubName(sub.name, dev.deviceName)),
                            subtitle: escMarkup(`Mostrar nas configurações de ${dev.deviceName} (${sub.id})`),
                            active: !isSubHidden(sub.id),
                        });
                        subRow.connect('notify::active', () => setSubHidden(sub.id, !subRow.active));
                        exp.add_row(subRow);
                    }

                    exp._entityId = e.id;
                    exp._isPrimarySwitch = sw;
                    exp._hay = `${dev.deviceName} ${e.name} ${e.id} ${dev.extras.map(x => x.name).join(' ')}`.toLowerCase();
                    exp._group = grp;
                    grp.add(exp);
                    allRows.push(exp);
                } else {
                    const row = new Adw.SwitchRow({title: escMarkup(e.name), subtitle: escMarkup(e.id)});
                    row.active = settings.get_strv('casa-cards').includes(e.id);
                    row.connect('notify::active', () => {
                        const list = settings.get_strv('casa-cards').filter(x => x !== e.id);
                        if (row.active)
                            list.push(e.id);
                        setCards(list);
                        buildSelected(ents);
                    });
                    row._entityId = e.id;
                    row._isPrimarySwitch = row;
                    row._hay = `${e.name} ${e.id}`.toLowerCase();
                    row._group = grp;
                    grp.add(row);
                    allRows.push(row);
                }
            }
            if (autoImport)
                autoImportAll(lastGroups);
            else
                buildSelected(ents);
        };
        filter.connect('changed', () => {
            const q = filter.text.trim().toLowerCase();
            allRows.forEach(r => (r.visible = !q || r._hay.includes(q)));
            typeGroups.forEach(g => (g.visible = allRows.some(r => r._group === g && r.visible)));
        });
        save.connect('clicked', () => {
            try {
                saveConfig(url.text, token.text);
            } catch (e) {
                status.subtitle = `Não foi possível salvar: ${e.message}`;
                return;
            }
            status.subtitle = 'Testando…';
            load();
        });
        if (loadConfig())
            load();
        else
            buildSelected([]);
    }

    // ---------------- Sincronização (notas e área de transferência) ----------------
    _buildSync(page, settings) {
        const folderPicker = (title, cb) => {
            const dlg = new Gtk.FileDialog({title});
            dlg.select_folder(this._window, null, (d, res) => {
                try {
                    cb(d.select_folder_finish(res).get_path());
                } catch (_e) { /* cancelado */ }
            });
        };

        const notas = newGroup(page, 'Notas',
            'O Google Keep não tem acesso para aplicativos pessoais, então a sincronização é por uma pasta: ' +
            'o ShellDeck mantém lá o arquivo meny-notas.txt. Aponte para uma pasta do Google Drive (Contas Online com "Arquivos" ' +
            'ligado, ou Insync/rclone), do Syncthing ou do Nextcloud, e as notas acompanham você entre os computadores. ' +
            'Vence a versão mais recente; a perdida vira um arquivo "notas.conflito-…" ao lado.');
        const nrow = new Adw.ActionRow({title: 'Pasta de sincronização das notas',
            subtitle: settings.get_string('notes-sync-dir') || 'Nenhuma (as notas ficam só neste computador)'});
        const nbtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        nbtn.connect('clicked', () => folderPicker('Pasta para as notas', path => {
            settings.set_string('notes-sync-dir', path);
            nrow.subtitle = path;
        }));
        const nclr = new Gtk.Button({icon_name: 'edit-clear-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'],
            tooltip_text: 'Parar de sincronizar'});
        nclr.connect('clicked', () => {
            settings.set_string('notes-sync-dir', '');
            nrow.subtitle = 'Nenhuma (as notas ficam só neste computador)';
        });
        nrow.add_suffix(nclr);
        nrow.add_suffix(nbtn);
        notas.add(nrow);

        const clip = newGroup(page, 'Área de transferência',
            'Sincroniza automaticamente com celulares Android, PCs Windows e Linux pareados no GSConnect / KDE Connect. ' +
            'Itens marcados como senha por gerenciadores são ignorados automaticamente.');
        const gs = this._gsconnectClipboard();
        const grow = new Adw.SwitchRow({title: 'Sincronizar via KDE Connect / GSConnect',
            subtitle: gs ? 'Envia e recebe a área de transferência em todos os dispositivos pareados' :
                'Precisa da extensão GSConnect e do app KDE Connect no celular/Windows; não encontrei o GSConnect aqui'});
        grow.sensitive = !!gs;
        if (gs) {
            grow.active = gs.get();
            grow.connect('notify::active', () => gs.set(grow.active));
        }
        clip.add(grow);
        clip.add(spinRow(settings, 'clipboard-max-items', 'Tamanho do histórico (itens não fixados)',
            'Itens fixados nunca são removidos automaticamente', 10, 200, 5));
        clip.add(switchRow(settings, 'clipboard-smart-actions-enabled', 'Ações rápidas inteligentes por item',
            'Formatar/minificar JSON, converter HEX ↔ RGB, limpar rastreadores de URL, enviar para Drop Shelf e resumir com Gemini'));
    }

    // liga/desliga enviar e receber a área de transferência em todos os celulares pareados do GSConnect
    _gsconnectClipboard() {
        try {
            const dir = GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions',
                'gsconnect@andyholmes.github.io', 'schemas']);
            if (!GLib.file_test(dir, GLib.FileTest.IS_DIR))
                return null;
            const src = Gio.SettingsSchemaSource.new_from_directory(dir, Gio.SettingsSchemaSource.get_default(), false);
            const main = new Gio.Settings({settings_schema: src.lookup('org.gnome.Shell.Extensions.GSConnect', false),
                path: '/org/gnome/shell/extensions/gsconnect/'});
            const plugin = src.lookup('org.gnome.Shell.Extensions.GSConnect.Plugin.Clipboard', false);
            if (!plugin)
                return null;
            const devices = () => main.get_strv('devices').map(id => new Gio.Settings({settings_schema: plugin,
                path: `/org/gnome/shell/extensions/gsconnect/device/${id}/plugin/clipboard/`}));
            return {
                get: () => devices().some(d => d.get_boolean('send-content') && d.get_boolean('receive-content')),
                set: on => devices().forEach(d => {
                    d.set_boolean('send-content', on);
                    d.set_boolean('receive-content', on);
                }),
            };
        } catch (e) {
            console.error(`[meny] GSConnect: ${e.message}`);
            return null;
        }
    }

    // ---------------- E-mail ----------------
    _buildEmail(page, settings) {
        const g = newGroup(page, 'Lista de e-mails', 'Usa as contas de Configurações → Contas Online.');
        g.add(spinRow(settings, 'mail-max-messages', 'Mensagens por seção',
            'Quantidade de não lidos exibidos (lidos mostram metade)', 3, 50));
        g.add(spinRow(settings, 'mail-refresh-minutes', 'Atualizar a cada (minutos)', '', 1, 60));
        g.add(switchRow(settings, 'mail-preview', 'Prévia do texto',
            'Mostra a primeira linha do corpo de cada mensagem'));

        const acoes = newGroup(page, 'Ações e avisos');
        acoes.add(switchRow(settings, 'mail-mark-read', 'Marcar como lida ao clicar',
            'Ao abrir uma mensagem pelo menu, marca-a como lida na caixa de entrada'));
        acoes.add(switchRow(settings, 'mail-notify', 'Notificar e-mails novos',
            'Mostra um aviso quando chegar mensagem não lida'));
        const vip = new Adw.EntryRow({
            title: 'Remetentes VIP (separados por vírgula)',
            text: settings.get_strv('mail-vip').join(', '),
            show_apply_button: true,
        });
        vip.connect('apply', () => settings.set_strv('mail-vip',
            vip.text.split(',').map(v => v.trim()).filter(Boolean)));
        acoes.add(vip);

        const contas = newGroup(page, 'Contas', 'Desligue uma conta para ignorá-la.');
        this._addAccountRows(contas, settings);
    }

    // ---------------- Bloqueio & Login ----------------
    _buildLogin(page, settings) {
        const lockG = newGroup(page, 'Tela de Bloqueio da Sessão (Super + L)',
            'Substitui a tela de bloqueio padrão do GNOME pela tela ShellDeck estilo iOS / HyperOS: papel de parede nítido com ' +
            'relógio profundidade, widgets sutis e cartão central de vidro líquido ao teclar/clicar (com fallback automático).');
        lockG.add(switchRow(settings, 'desktop-clock-lockscreen', 'Ativar Tela de Bloqueio ShellDeck (Super + L)',
            'Usa o motor oficial de autenticação do GNOME (PAM / senha / biometria) com fallback seguro'));
        lockG.add(comboRow(settings, 'lockscreen-style', 'Estilo da Tela de Bloqueio', [
            ['glass-card',     'iOS / HyperOS — Cartão de Vidro Líquido (v1 + widgets)'],
            ['hyperos-float',  'iOS / HyperOS — Flutuante Limpo (sem caixa + widgets)'],
            ['whitesur-depth', 'WhiteSur Clássico + Relógio Profundidade (original, sem widgets)'],
        ], 'A troca vale imediatamente no próximo Super + L'));
        lockG.add(switchRow(settings, 'lockscreen-show-weather', 'Clima compacto',
            'Temperatura e bairro a partir do cache local (zero uso de rede bloqueado)'));
        lockG.add(switchRow(settings, 'lockscreen-show-media', 'Card de mídia (Now Playing)',
            'Capa, título e controles de reprodução quando houver música ou vídeo ativo'));
        lockG.add(switchRow(settings, 'lockscreen-show-notifications', 'Contagem discreta de notificações',
            'Exibe apenas o total de avisos sem vazar texto privado'));
        lockG.add(switchRow(settings, 'lockscreen-show-batteries', 'Baterias (Notebook + Ecossistema)',
            'Mostra carga do notebook e dos aparelhos conectados (Pixel / Galaxy)'));
        lockG.add(switchRow(settings, 'lockscreen-show-power', 'Botões de energia no cartão de senha',
            'Suspender, Reiniciar e Desligar (com confirmação em 2 cliques)'));

        const gdm = newGroup(page, 'Tela de Login Inicial (GDM) — Estilo e Papel de parede',
            'Aplica na tela de login inicial ao ligar o computador o mesmo estilo escolhido para a Tela de Bloqueio ' +
            '(faz backup automático do tema original do sistema).');
        gdm.add(comboRow(settings, 'gdm-theme-style', 'Estilo visual do GDM', [
            ['depth-seamless', 'Seamless Desktop — Relógio com Profundidade + Avatar e Senha'],
            ['glass-card',     'iOS / HyperOS — Cartão de Vidro Líquido (v1)'],
            ['hyperos-float',  'iOS / HyperOS — Flutuante Limpo (sem caixa)'],
            ['whitesur',       'WhiteSur Clássico (original)'],
        ]));
        const logoG = newGroup(page, 'Logo');
        const aplicar = newGroup(page, 'Aplicar',
            'Pede a senha de administrador. Ao restaurar, volta o tema, o papel de parede e o logo originais.');
        const pick = (title, cb) => {
            const dlg = new Gtk.FileDialog({title});
            const filter = new Gtk.FileFilter();
            filter.set_name('Imagens');
            filter.add_mime_type('image/*');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            dlg.set_filters(filters);
            dlg.open(this._window, null, (d, res) => {
                try {
                    cb(d.open_finish(res).get_path());
                } catch (_e) { /* cancelado */ }
            });
        };
        const wallRow = new Adw.ActionRow({title: 'Papel de parede da tela de login',
            subtitle: settings.get_string('gdm-wallpaper') || 'Usa o papel de parede padrão (ou o atual do Desktop)'});
        const useCurrBtn = new Gtk.Button({label: 'Usar atual', valign: Gtk.Align.CENTER,
            tooltip_text: 'Copiar o papel de parede atual do Desktop'});
        useCurrBtn.connect('clicked', () => {
            try {
                const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
                const raw = bg.get_string('picture-uri-dark') || bg.get_string('picture-uri') || '';
                const f = raw.startsWith('file://') ? Gio.File.new_for_uri(raw) : Gio.File.new_for_path(raw);
                const p = f.get_path();
                if (p && GLib.file_test(p, GLib.FileTest.IS_REGULAR)) {
                    settings.set_string('gdm-wallpaper', p);
                    wallRow.subtitle = p;
                }
            } catch (_e) {}
        });
        const wallBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        wallBtn.connect('clicked', () => pick('Papel de parede', path => {
            settings.set_string('gdm-wallpaper', path);
            wallRow.subtitle = path;
        }));
        const wallClear = new Gtk.Button({icon_name: 'edit-clear-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'],
            tooltip_text: 'Usar o do tema'});
        wallClear.connect('clicked', () => {
            settings.set_string('gdm-wallpaper', '');
            wallRow.subtitle = 'Usa o papel de parede padrão (ou o atual do Desktop)';
        });
        wallRow.add_suffix(wallClear);
        wallRow.add_suffix(useCurrBtn);
        wallRow.add_suffix(wallBtn);
        gdm.add(wallRow);
        gdm.add(spinRow(settings, 'gdm-blur', 'Blur do papel de parede (0 = nítido, 12–22 = vidro suave)',
            'Aplica desfoque apenas na imagem de fundo (no Seamless Desktop o relógio continua 100% nítido)', 0, 40));

        const gdmPillsG = newGroup(page, 'Pílulas & Comportamento do GDM (Privacidade)',
            'Escolha o que aparece na tela de login inicial — alterações são sincronizadas automaticamente com o GDM.');
        gdmPillsG.add(switchRow(settings, 'gdm-show-weather', 'Pílula de Clima',
            'Temperatura e condição a partir do cache local'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-mail', 'E-mails não lidos (somente contagem)',
            'Mostra apenas o número de não lidos, sem assunto nem remetente'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-agenda', 'Horário do próximo compromisso',
            'Mostra somente a hora (HH:MM), sem título privado'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-battery', 'Bateria do notebook',
            'Carga em tempo real via UPower'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-galaxy', 'Baterias Mobile (celular e Buds)',
            'Último nível conhecido pelo Ecossistema Mobile'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-updates', 'Atualizações pendentes do Fedora',
            'Exibe contagem discreta quando houver pacotes disponíveis'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-network', 'Status de Rede / Wi-Fi',
            'Ícone discreto de conectado/offline sem expor nome da rede'));
        gdmPillsG.add(switchRow(settings, 'gdm-show-greeting', 'Saudação contextual',
            'Exibe "Bom dia", "Boa tarde" ou "Boa noite" acima da data'));
        gdmPillsG.add(switchRow(settings, 'gdm-idle-clean', 'Modo Descanso (Idle Clean)',
            'Oculta pílulas e campo de senha após 25 s sem atividade; qualquer tecla restaura e já digita'));

        logoG.add(comboRow(settings, 'gdm-logo-mode', 'Logo da tela de login', [
            ['padrao', 'Logo padrão do Fedora'], ['simbolo', 'Símbolo do Fedora (branco, só o ícone)'],
            ['arquivo', 'Imagem minha…']]));
        const logoRow = new Adw.ActionRow({title: 'Imagem do logo',
            subtitle: settings.get_string('gdm-logo-file') || 'Nenhuma (usada com "Imagem minha")'});
        const logoBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        logoBtn.connect('clicked', () => pick('Logo', path => {
            settings.set_string('gdm-logo-file', path);
            settings.set_string('gdm-logo-mode', 'arquivo');
            logoRow.subtitle = path;
        }));
        logoRow.add_suffix(logoBtn);
        logoG.add(logoRow);

        const actions = new Adw.ActionRow({
            title: 'Aplicar na tela de login',
            subtitle: GLib.find_program_in_path('glib-compile-resources')
                ? 'Compila e instala o tema no GDM (pede senha de administrador)'
                : 'Dependência faltando: instale glib2-devel (sudo dnf install glib2-devel)',
        });
        const inst = new Gtk.Button({label: 'Aplicar', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        const rest = new Gtk.Button({label: 'Restaurar original', valign: Gtk.Align.CENTER});

        const runGdm = (script, args = [], busyText = 'Aplicando…') => {
            inst.sensitive = false;
            rest.sensitive = false;
            actions.subtitle = busyText;
            try {
                const file = GLib.build_filenamev([this.path, 'tema', script]);
                const proc = Gio.Subprocess.new(
                    ['pkexec', 'bash', file, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                proc.communicate_utf8_async(null, null, (p, res) => {
                    inst.sensitive = true;
                    rest.sensitive = true;
                    try {
                        const [, out, err] = p.communicate_utf8_finish(res);
                        if (p.get_successful()) {
                            actions.subtitle = script.includes('desinstalar')
                                ? 'Tema original do GDM restaurado com sucesso.'
                                : 'Tema aplicado no GDM com sucesso! Faça logout para visualizar.';
                        } else {
                            const msg = ((err || out || '').trim().split('\n').pop() || 'Falha ao executar o instalador');
                            actions.subtitle = escMarkup(`Erro: ${msg}`);
                        }
                    } catch (e) {
                        actions.subtitle = escMarkup(`Erro: ${e.message}`);
                    }
                });
            } catch (e) {
                inst.sensitive = true;
                rest.sensitive = true;
                actions.subtitle = escMarkup(`Erro: ${e.message}`);
                console.error(`[meny] tema de login: ${e.message}`);
            }
        };

        inst.connect('clicked', () => {
            const rawStyle = settings.get_string('gdm-theme-style') || 'depth-seamless';
            const styleArg = rawStyle === 'hyperos' ? 'glass-card' : rawStyle;
            const args = ['--estilo', styleArg];
            const wall = settings.get_string('gdm-wallpaper');
            if (wall)
                args.push('--wallpaper', wall);
            args.push('--blur', `${settings.get_int('gdm-blur')}`);
            const mode = settings.get_string('gdm-logo-mode');
            const logo = settings.get_string('gdm-logo-file');
            if (mode === 'arquivo' && logo)
                args.push('--logo', logo);
            else if (mode === 'simbolo')
                args.push('--logo-simbolo');
            else
                args.push('--logo-padrao');
            runGdm('instalar-tema-gdm.sh', args, 'Aplicando tema no GDM…');
        });
        rest.connect('clicked', () => runGdm('desinstalar-tema-gdm.sh', [], 'Restaurando tema original…'));
        actions.add_suffix(rest);
        actions.add_suffix(inst);
        aplicar.add(actions);
    }

    // ---------------- Notificações (centralizado em Temas) ----------------
    _buildNotificacoes(page, settings) {
        const commG = newGroup(page, 'Central de Notificações (Padrão GNOME Shell)',
            'Todas as notificações aparecem no centro, logo abaixo do relógio, com visual limpo sem degradês, ' +
            'ações reais de cada app, resposta rápida inline, detector de código 2FA e pilha inteligente.');
        commG.add(switchRow(settings, 'comm-notif-enabled', 'Ativar central unificada no topo centro',
            'Exibe notificações no padrão GNOME Shell abaixo do relógio com ações reais e pilha inteligente'));
        commG.add(switchRow(settings, 'comm-notif-replace-native', 'Substituir banner padrão do GNOME',
            'Evita popup duplicado (todas as notificações continuam salvas no histórico do sino)'));
        commG.add(switchRow(settings, 'notif-stack-enabled', 'Empilhamento inteligente (Stacking)',
            'Quando chegam várias notificações juntas, empilha com opção de expandir e limpar tudo'));
        commG.add(switchRow(settings, 'notif-otp-detect', 'Detectar códigos 2FA / OTP automaticamente',
            'Identifica códigos de verificação em mensagens/e-mails e oferece botão Copiar em 1 clique'));
        commG.add(switchRow(settings, 'notif-show-progress', 'Barra de tempo discreta na base (2px)',
            'Mostra o tempo restante na borda inferior do cartão e pausa automaticamente ao passar o mouse'));
        commG.add(spinRow(settings, 'comm-notif-duration', 'Duração na tela (segundos)',
            'Passar o mouse pausa o tempo automaticamente e revela o texto completo', 2, 20));

        const triggerPreview = (target) => {
            settings.set_string('comm-notif-preview', `${target}|gnome|${Date.now()}`);
        };
        const mkBtn = (label, target, primary = false) => {
            const b = new Gtk.Button({label, css_classes: primary ? ['suggested-action'] : []});
            b.connect('clicked', () => triggerPreview(target));
            return b;
        };

        const testMsgRow = new Adw.ActionRow({
            title: escMarkup('Testar ações reais'),
            subtitle: escMarkup('Quick Reply, 2FA/OTP e E-mail (Marcar lida / Arquivar)'),
        });
        const msgBox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        msgBox.append(mkBtn('WhatsApp', 'whatsapp', true));
        msgBox.append(mkBtn('Código 2FA', 'otp'));
        msgBox.append(mkBtn('E-mail', 'mail'));
        testMsgRow.add_suffix(msgBox);
        commG.add(testMsgRow);

        const testSysRow = new Adw.ActionRow({
            title: escMarkup('Testar contexto & pilha'),
            subtitle: escMarkup('Reunião Meet, IA/Dev e empilhamento com 3 notificações'),
        });
        const sysBox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        sysBox.append(mkBtn('Reunião', 'meeting'));
        sysBox.append(mkBtn('IA / Dev', 'ai'));
        sysBox.append(mkBtn('Pilha (3)', 'stack'));
        testSysRow.add_suffix(sysBox);
        commG.add(testSysRow);

        const smartG = newGroup(page, 'Privacidade & Apps Silenciados',
            'Controle o que aparece na tela e gerencie aplicativos silenciados pelo botão do cartão.');
        smartG.add(switchRow(settings, 'smart-notifications-privacy', 'Modo Privacidade em mensagens e e-mails',
            'Oculta o conteúdo de WhatsApp, Telegram, Discord e E-mail até você passar o mouse'));

        const mutedRow = new Adw.ActionRow({
            title: escMarkup('Aplicativos silenciados permanentemente'),
        });
        const clearMutedBtn = new Gtk.Button({label: 'Reativar todos', valign: Gtk.Align.CENTER});
        const refreshMuted = () => {
            const list = settings.get_strv('notif-muted-apps');
            mutedRow.subtitle = escMarkup(list.length ? list.join(', ') : 'Nenhum aplicativo silenciado');
            clearMutedBtn.sensitive = list.length > 0;
        };
        clearMutedBtn.connect('clicked', () => settings.set_strv('notif-muted-apps', []));
        settings.connect('changed::notif-muted-apps', refreshMuted);
        refreshMuted();
        mutedRow.add_suffix(clearMutedBtn);
        smartG.add(mutedRow);

        const integG = newGroup(page, 'Sino, Dock & Tela de Bloqueio',
            'Onde mais as notificações aparecem no ShellDeck.');
        integG.add(switchRow(settings, 'notifications-in-bell', 'Mover notificações do calendário para o sino',
            'Centraliza a lista de notificações no applet do sino na barra superior'));
        integG.add(switchRow(settings, 'dock-show-badges', 'Badges de notificações não lidas na Dock',
            'Exibe o contador discreto nos ícones dos aplicativos na dock'));
        integG.add(switchRow(settings, 'lockscreen-show-notifications', 'Contagem discreta na Tela de Bloqueio',
            'Mostra apenas o total de avisos pendentes na tela de bloqueio sem vazar o conteúdo'));

        const usbG = newGroup(page, 'Progresso Real de Cópia USB',
            'Substitui True USB Write Progress: monitora gravação e leitura reais direto no kernel (incluindo o cache pendente) com notificação no tema gnome-blur.');
        usbG.add(switchRow(settings, 'true-usb-progress-enabled', 'Notificação de progresso real para dispositivos USB',
            'Exibe velocidade real (MB/s), progresso do esvaziamento de cache e botão Ejetar ao copiar de/para pendrives e HDs externos'));
        usbG.add(switchRow(settings, 'true-usb-progress-notify-done', 'Avisar quando for seguro remover o USB',
            'Mantém o aviso de conclusão na tela com atalho de ejeção em 1 clique após sincronizar o cache'));
    }

    // ---------------- Sistema ----------------
    _buildSistema(page, settings) {
        const caf = newGroup(page, 'Tela');
        caf.add(switchRow(settings, 'caffeine-always', 'Tela sempre ligada (Caffeine)',
            'Impede que a tela apague ou bloqueie por inatividade, enquanto o ShellDeck estiver ativo'));

        const sentG = newGroup(page, 'Sentinela Silencioso de Saúde',
            'Monitora RAM, temperatura, disco e bateria em segundo plano e só alerta quando algum limite é ultrapassado.');
        sentG.add(switchRow(settings, 'health-sentinel-enabled', 'Ativar Sentinela de Saúde',
            'Fica invisível no uso normal; exibe aviso sóbrio apenas em picos reais (cooldown de 10 min)'));
        sentG.add(spinRow(settings, 'health-sentinel-ram-pct', 'Limite de RAM (%)',
            'Alerta quando o uso de memória atingir este percentual', 70, 98, 2));
        sentG.add(spinRow(settings, 'health-sentinel-temp-c', 'Limite de temperatura (°C)',
            'Alerta quando a CPU/GPU ultrapassar esta temperatura', 65, 100, 1));
        sentG.add(spinRow(settings, 'health-sentinel-disk-pct', 'Limite de disco (%)',
            'Alerta quando o armazenamento em /home atingir este percentual', 75, 98, 2));

        const sess = newGroup(page, 'Sessão & Janelas (estilo macOS)',
            'Salva automaticamente os apps, áreas de trabalho e posições das janelas para reabrir ao deslogar ou reiniciar.');
        sess.add(switchRow(settings, 'skip-overview-on-startup', 'Ir direto para a Área de Trabalho ao entrar',
            'Pula a Visão Geral no login com uma entrada fluida e elegante direto para o desktop'));
        sess.add(switchRow(settings, 'unlock-cinematic-enabled', 'Transição cinemática ao desbloquear (Depth Zoom)',
            'Zoom-out suave no papel de parede com entrada escalonada da barra, Dock, relógio e widgets'));
        sess.add(switchRow(settings, 'whats-new-enabled', 'Mostrar janela de novidades após atualizar o ShellDeck',
            'Exibe automaticamente tudo que foi adicionado ou corrigido sempre que este computador receber uma nova versão'));
        sess.add(switchRow(settings, 'session-restore-enabled', 'Reabrir janelas ao iniciar sessão',
            'Também disponível no menu de Sessão (canto superior direito) junto com Salvar e Restaurar agora'));
        const sessFile = GLib.build_filenamev([GLib.get_user_config_dir(), 'shelldeck', 'session-windows.json']);
        let savedSummary = 'Nenhuma sessão salva ainda';
        try {
            if (GLib.file_test(sessFile, GLib.FileTest.IS_REGULAR)) {
                const [ok, bytes] = GLib.file_get_contents(sessFile);
                if (ok) {
                    const parsed = JSON.parse(new TextDecoder().decode(bytes));
                    const cnt = Array.isArray(parsed?.windows) ? parsed.windows.length : 0;
                    savedSummary = cnt > 0
                        ? `${cnt} ${cnt === 1 ? 'janela salva' : 'janelas salvas'} pronta(s) para restaurar no próximo login`
                        : 'Nenhuma janela salva ainda';
                }
            }
        } catch (_e) {}
        sess.add(new Adw.ActionRow({
            title: escMarkup('Estado salvo atual'),
            subtitle: escMarkup(savedSummary),
        }));

        const upd = newGroup(page, 'Atualizações do sistema', 'Mostradas no menu do logo.');
        upd.add(switchRow(settings, 'update-auto', 'Verificar automaticamente',
            'O logo pulsa quando há atualização disponível'));
        upd.add(spinRow(settings, 'update-interval-hours', 'Intervalo da verificação (horas)', '', 1, 72));
        upd.add(switchRow(settings, 'update-notify', 'Avisar quando houver atualização nova'));

        const logo = newGroup(page, 'Menu do logo');
        const title = new Adw.EntryRow({
            title: 'Nome mostrado no menu (vazio = automático)',
            text: settings.get_string('logo-title'),
            show_apply_button: true,
        });
        title.connect('apply', () => settings.set_string('logo-title', title.text.trim()));
        logo.add(title);
        logo.add(spinRow(settings, 'logo-icon-size', 'Tamanho do logo na barra (px)', '', 14, 40));

        const tb = newGroup(page, 'Barra de tarefas (áreas de trabalho)',
            'Vale quando o applet "Barra de tarefas por área de trabalho" está ligado. ' +
            'Nome e ícone de cada área ficam em Overview & Workspaces.');
        tb.add(comboRow(settings, 'taskbar-style', 'Como separar as áreas de trabalho', [
            ['capsulas', 'Cápsulas numeradas'], ['separador', 'Linha fina entre os grupos'], ['pontos', 'Pontos']]));

        const mon = newGroup(page, 'Monitor do sistema');
        mon.add(switchRow(settings, 'monitor-show-temp', 'Temperatura na barra',
            'Mostra a temperatura da CPU ao lado do percentual'));
        mon.add(spinRow(settings, 'monitor-temp-alert', 'Alerta de temperatura (°C)',
            'Avisa quando a CPU passar disso (0 = desligado)', 0, 120));

        const svc = newGroup(page, 'Containers e serviços',
            'Serviços systemd extras para controlar no applet (separe por vírgula; use "user:" antes de serviços do usuário, ex.: postgresql, user:syncthing).');
        const svcRow = new Adw.EntryRow({
            title: 'Serviços systemd favoritos',
            text: settings.get_strv('containers-services').join(', '),
            show_apply_button: true,
        });
        svcRow.connect('apply', () => {
            const list = svcRow.text.split(',').map(s => s.trim()).filter(Boolean);
            settings.set_strv('containers-services', list);
        });
        svc.add(svcRow);
    }

    // ---------------- páginas dos recursos que vêm dentro do Meny ----------------
    // Music Pill e Blur my Shell trazem as próprias telas de ajuste. Cada uma vira UMA página
    // (as várias abas originais são reunidas, separadas por título) e entra no menu junto com as demais.
    async _loadEmbedded(window) {
        const out = {};
        for (const [dir, label, icon, root] of [
            ['hotCornersEngine', 'Cantos e Bordas', 'view-fullscreen-symbolic', 'lib'],
            ['music-pill', 'Music Pill', 'multimedia-player-symbolic', 'vendor'],
            ['blur-my-shell', 'Desfoque (Blur my Shell)', 'applications-graphics-symbolic', 'vendor'],
        ]) {
            const pages = [];
            // intercepta só `window.add` desta janela (sem trocar o objeto, para
            // que os diálogos das extensões continuem recebendo a janela real)
            window.add = page => pages.push(page);
            try {
                const meta = loadMetadata(this.dir, {root, dir});
                const mod = await import(`${meta.dir.get_uri()}/prefs.js`);
                await new mod.default(meta).fillPreferencesWindow(window);
            } catch (e) {
                console.error(`[meny] preferências de ${label}: ${e.message}\n${e.stack}`);
                const page = new Adw.PreferencesPage({title: label, icon_name: 'dialog-warning-symbolic'});
                newGroup(page, `${label} indisponível`, e.message);
                pages.push(page);
            } finally {
                delete window.add;
            }
            out[dir] = mergePages(pages, label, icon);
        }
        return out;
    }

    // ---- Bandeja nativa: leitura/gravação da configuração dos apps ----
    _btiSettings() {
        if (this._bti !== undefined)
            return this._bti;
        this._bti = null;
        const embedded = GLib.build_filenamev([this.path, 'lib', 'trayEngine', 'schemas']);
        if (GLib.file_test(embedded, GLib.FileTest.IS_DIR)) {
            try {
                const source = Gio.SettingsSchemaSource.new_from_directory(
                    embedded, Gio.SettingsSchemaSource.get_default(), false);
                const schema = source.lookup('org.gnome.shell.extensions.bettertrayicons', false);
                if (schema) {
                    this._bti = new Gio.Settings({settings_schema: schema});
                    return this._bti;
                }
            } catch (e) {
                console.error(`[meny] bandeja nativa: ${e.message}`);
            }
        }
        return this._bti;
    }

    _btiConfigs() {
        try {
            return JSON.parse(this._btiSettings().get_string('app-configs'));
        } catch (_e) {
            return {};
        }
    }

    _btiSetIcon(appId, icon) {
        const bti = this._btiSettings();
        const map = this._btiConfigs();
        map[appId] = map[appId] ?? {};
        if (icon)
            map[appId].custom_icon = icon;
        else
            delete map[appId].custom_icon;
        bti.set_string('app-configs', JSON.stringify(map));
    }

    _fillApps(settings) {
        const group = this._appsGroup;
        const bti = this._btiSettings();
        if (!bti) {
            group.add(new Adw.ActionRow({
                title: 'Bandeja nativa indisponível',
                subtitle: 'Ative "Ícones de aplicativos na bandeja" em Visão geral → Recursos do ShellDeck.',
            }));
            return;
        }

        const configs = this._btiConfigs();
        const apps = Object.entries(configs)
            .filter(([, c]) => !c.is_background_proxy)
            .sort((a, b) => (b[1].priority ?? 0) - (a[1].priority ?? 0));
        if (!apps.length) {
            group.add(new Adw.ActionRow({title: 'Nenhum app da bandeja detectado ainda'}));
            return;
        }

        for (const [appId, conf] of apps) {
            const expander = new Adw.ExpanderRow({
                title: conf.title || appId,
                subtitle: conf.custom_icon ? `Ícone: ${conf.custom_icon}` : appId,
            });

            const pinRow = new Adw.SwitchRow({
                title: 'Fora do agrupamento',
                subtitle: 'Fica sempre visível na barra, mesmo com o grupo recolhido',
            });
            pinRow.active = settings.get_strv('tray-pinned').includes(appId);
            pinRow.connect('notify::active', () => {
                const set = new Set(settings.get_strv('tray-pinned'));
                if (pinRow.active)
                    set.add(appId);
                else
                    set.delete(appId);
                settings.set_strv('tray-pinned', [...set]);
            });
            expander.add_row(pinRow);

            const iconRow = new Adw.EntryRow({
                title: 'Ícone (nome ou caminho do arquivo)',
                text: conf.custom_icon ?? '',
                show_apply_button: true,
            });
            iconRow.connect('apply', () => {
                this._btiSetIcon(appId, iconRow.text.trim());
                expander.subtitle = iconRow.text.trim() ? `Ícone: ${iconRow.text.trim()}` : appId;
            });

            const browse = new Gtk.Button({
                icon_name: 'document-open-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Escolher imagem…',
            });
            browse.add_css_class('flat');
            browse.connect('clicked', () => this._chooseIcon(iconRow, expander, appId));
            iconRow.add_suffix(browse);

            const reset = new Gtk.Button({
                icon_name: 'edit-undo-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Voltar ao ícone original do app',
            });
            reset.add_css_class('flat');
            reset.connect('clicked', () => {
                iconRow.text = '';
                this._btiSetIcon(appId, '');
                expander.subtitle = appId;
            });
            iconRow.add_suffix(reset);
            expander.add_row(iconRow);

            group.add(expander);
        }
    }

    _chooseIcon(iconRow, expander, appId) {
        const filter = new Gtk.FileFilter();
        filter.set_name('Imagens');
        filter.add_mime_type('image/png');
        filter.add_mime_type('image/svg+xml');
        filter.add_mime_type('image/jpeg');
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
        filters.append(filter);

        const dialog = new Gtk.FileDialog({title: 'Escolher ícone', filters});
        dialog.open(this._window, null, (d, res) => {
            try {
                const file = d.open_finish(res);
                const path = file.get_path();
                iconRow.text = path;
                this._btiSetIcon(appId, path);
                expander.subtitle = `Ícone: ${path}`;
            } catch (_e) {
                // cancelado
            }
        });
    }

    _fillTray(settings) {
        const group = this._trayGroup;
        for (const row of this._trayRows ?? [])
            group.remove(row);
        this._trayRows = [];
        const excluded = new Set(settings.get_strv('tray-excluded'));
        for (const entry of settings.get_strv('tray-known')) {
            const [role, ...rest] = entry.split('|');
            const row = new Adw.SwitchRow({title: rest.join('|') || role, subtitle: role});
            row.active = !excluded.has(role);
            row.connect('notify::active', () => {
                const set = new Set(settings.get_strv('tray-excluded'));
                if (row.active)
                    set.delete(role);
                else
                    set.add(role);
                settings.set_strv('tray-excluded', [...set]);
            });
            group.add(row);
            this._trayRows.push(row);
        }
    }

    async _addAccountRows(group, settings) {
        try {
            const {default: Goa} = await import('gi://Goa?version=1.0');
            Gio._promisify(Goa.Client, 'new', 'new_finish');
            const client = await Goa.Client.new(null);
            for (const obj of client.get_accounts()) {
                const account = obj.get_account();
                if (!obj.get_mail() || account.mail_disabled)
                    continue;
                const row = new Adw.SwitchRow({
                    title: account.presentation_identity || account.identity,
                    subtitle: account.provider_name,
                });
                row.active = !settings.get_strv('mail-disabled-accounts').includes(account.id);
                row.connect('notify::active', () => {
                    const set = new Set(settings.get_strv('mail-disabled-accounts'));
                    if (row.active)
                        set.delete(account.id);
                    else
                        set.add(account.id);
                    settings.set_strv('mail-disabled-accounts', [...set]);
                });
                group.add(row);
            }
        } catch (e) {
            console.error(`[meny] prefs/contas: ${e}`);
        }
    }

    // ── Experiência & UI Avançada ───────────────────────────────────────────
    _buildLiveHud(page, settings) {
        const gPill = newGroup(page, 'Ilha Dinâmica no Topo ("Live Pill")',
            'Pílula central em vidro fosco que só aparece quando algo está acontecendo ao vivo (mídia, Pomodoro, downloads, reuniões ou Ecossistema Mobile).');
        gPill.add(switchRow(settings, 'live-pill-enabled', 'Ativar Ilha Dinâmica',
            'Passe o mouse para controles rápidos de mídia ou clique para pausar/abrir o applet'));
        gPill.add(switchRow(settings, 'live-pill-progress-enabled', 'Barra de Progresso Viva (Pixel Sync & Tarefas)',
            'Exibe o progresso ao vivo de sincronização de fotos do Pixel e tarefas em andamento na Live Pill'));
        gPill.add(switchRow(settings, 'ai-radar-enabled', 'Radar de Agentes IA & Builds',
            'Mostra pulso discreto quando Claude, Antigravity ou builds estão rodando em segundo plano e avisa ao concluir'));

        const gHud = newGroup(page, 'HUD / OSD Redesenhado',
            'Substitui o quadrado cinza padrão do GNOME por uma pílula translúcida no monitor principal para volume, brilho e teclado.');
        gHud.add(switchRow(settings, 'hud-osd-enabled', 'Ativar HUD minimalista (gnome-blur)',
            'Exibe barra suave e destaca o nome dos Pixel Buds / Galaxy Buds quando conectados'));
        gHud.add(comboRow(settings, 'hud-osd-position', 'Posição do HUD', [
            ['top', 'Topo central (recomendado)'],
            ['bottom', 'Base central (acima da Dock)'],
            ['right', 'Lateral direita'],
        ]));

        const gAudioDeck = newGroup(page, 'Audio Deck — Mixer por App, VU Meter & Microfone',
            'Medidor VU de estúdio ao vivo no menu de Som, ganho até 150% por aplicativo, roteamento de saída por app e atalho global de microfone.');
        gAudioDeck.add(switchRow(settings, 'audio-vu-meter-enabled', 'Medidor VU ao vivo no menu de Som',
            'Mostra 16 barras reativas em tempo real enquanto o menu de Som está aberto (zero CPU fechado)'));
        gAudioDeck.add(switchRow(settings, 'audio-app-boost-enabled', 'Permitir Boost de volume até 150% por app',
            'Permite amplificar aplicativos com áudio baixo diretamente no mixer'));
        gAudioDeck.add(switchRow(settings, 'audio-live-badge-enabled', 'Pílula flutuante "Mic ao vivo" (Privacidade)',
            'Mostra um badge translúcido clicável no canto superior direito sempre que um app estiver usando o microfone'));
        gAudioDeck.add(shortcutRow(settings, 'audio-mic-mute-shortcut', 'Atalho global: Silenciar / Ativar microfone', '', [
            ['<Super><Shift>m', 'Super + Shift + M (padrão)'],
            ['<Super><Alt>m', 'Super + Alt + M'],
        ]));
        gAudioDeck.add(shortcutRow(settings, 'audio-deck-shortcut', 'Atalho global: Abrir Audio Deck (Som)', '', [
            ['<Super><Alt>a', 'Super + Alt + A (padrão)'],
            ['<Super><Shift>a', 'Super + Shift + A'],
        ]));

        const gRules = newGroup(page, 'ShellDeck Rules — Automações Contextuais',
            'Regras leves "SE → ENTÃO" orientadas a eventos que adaptam mídia, Não Perturbe, foco, layout ultrawide e energia automaticamente.');
        gRules.add(switchRow(settings, 'rules-engine-enabled', 'Ativar motor de automações contextuais'));
        const rMeet = switchRow(settings, 'rules-meeting-auto', 'Modo Reunião automático (Meet, Zoom, Teams, Jitsi)',
            'Pausa música/vídeo e ativa Não Perturbe ao entrar em reunião, restaurando ao encerrar');
        const rFocus = switchRow(settings, 'rules-focus-app-enabled', 'Focus Cinema automático por aplicativo',
            'Ativa o Focus Cinema ao focar apps de produtividade (VS Code, Cursor, Antigravity, Obsidian, Zed)');
        const rUw = switchRow(settings, 'rules-ultrawide-enabled', 'Modo Ultrawide automático (21:9+)',
            'Alterna Snap Zones para 3 Colunas ao conectar monitor ultrawide e restaura ao desconectar');
        const rBat = switchRow(settings, 'rules-low-battery-enabled', 'Economia inteligente de bateria',
            'Ativa o perfil power-saver ao atingir o limiar descarregando e restaura ao plugar o carregador');
        const rBatPct = spinRow(settings, 'rules-low-battery-pct', 'Limiar de bateria baixa (%)',
            'Porcentagem abaixo da qual o modo Economia é ativado automaticamente', 5, 50, 5);
        for (const r of [rMeet, rFocus, rUw, rBat, rBatPct])
            gRules.add(r);
        {
            const syncRuleRows = () => {
                const on = settings.get_boolean('rules-engine-enabled');
                const batOn = on && settings.get_boolean('rules-low-battery-enabled');
                for (const r of [rMeet, rFocus, rUw, rBat])
                    r.sensitive = on;
                rBatPct.sensitive = batOn;
            };
            syncRuleRows();
            const sig1 = settings.connect('changed::rules-engine-enabled', syncRuleRows);
            const sig2 = settings.connect('changed::rules-low-battery-enabled', syncRuleRows);
            rMeet.connect('destroy', () => {
                try { settings.disconnect(sig1); } catch (_e) {}
                try { settings.disconnect(sig2); } catch (_e) {}
            });
        }

        const gEdgeGlow = newGroup(page, 'Ambient Glow — Borda Reativa da Tela (Edge Lighting)',
            'Iluminação periférica suave nas 4 bordas do monitor principal para notificações, Gemini IA e automações (0% CPU quando inativo).');
        gEdgeGlow.add(switchRow(settings, 'edge-glow-enabled', 'Ativar Ambient Edge Glow'));
        const egStyle = comboRow(settings, 'edge-glow-style', 'Estilo da onda luminosa', [
            ['rainbow', 'Aurora multicolorida (estilo Apple Intelligence)'],
            ['accent',  'Cor de destaque limpa (ciano / alerta coral)'],
        ]);
        const egNotif = switchRow(settings, 'edge-glow-on-notify', 'Pulsar ao receber notificações',
            'Respeita o modo Não Perturbe (exceto alertas críticos)');
        const egAi = switchRow(settings, 'edge-glow-on-ai', 'Pulsar Aurora ao abrir o Gemini IA');
        const egInt = spinRow(settings, 'edge-glow-intensity', 'Intensidade e alcance do brilho (%)',
            'Controla a largura e opacidade da onda nas bordas da tela', 20, 100, 5);
        for (const r of [egStyle, egNotif, egAi, egInt])
            gEdgeGlow.add(r);
        {
            const syncEg = () => {
                const on = settings.get_boolean('edge-glow-enabled');
                for (const r of [egStyle, egNotif, egAi, egInt])
                    r.sensitive = on;
            };
            syncEg();
            const sigEg = settings.connect('changed::edge-glow-enabled', syncEg);
            egStyle.connect('destroy', () => {
                try { settings.disconnect(sigEg); } catch (_e) {}
            });
        }
    }

    _buildSmartPrint(page, settings) {
        const gCap = newGroup(page, 'Captura Inteligente nativa (Print + OCR + Fixar + Gemini)',
            'Incorporada ao ShellDeck com estilo gnome-blur: selecione qualquer área da tela para copiar, extrair texto (OCR), fixar na tela ou enviar ao Gemini Vision.');
        gCap.add(switchRow(settings, 'smart-print-enabled', 'Ativar Captura Inteligente',
            'Desativa automaticamente a necessidade de extensões separadas de atalho do Print'));

        const keyRow = new Adw.EntryRow({
            title: 'Tecla global de ativação (padrão: Print)',
            text: settings.get_string('smart-print-key') || 'Print',
            show_apply_button: true,
        });
        keyRow.connect('apply', () => {
            const v = keyRow.text.trim() || 'Print';
            settings.set_string('smart-print-key', v);
        });
        gCap.add(keyRow);

        const hasTess = !!GLib.find_program_in_path('tesseract');
        gCap.add(comboRow(settings, 'smart-print-ocr-engine', 'Motor de OCR (extração de texto)', [
            ['auto', 'Automático (Tesseract local ou Gemini Vision)'],
            ['gemini', 'Gemini Vision (alta precisão via Keyring)'],
            ['tesseract', 'Tesseract offline (local)'],
        ], hasTess
            ? 'Tesseract local detectado (offline instantâneo disponível)'
            : 'Tesseract não instalado — modo Automático usa Gemini Vision sem precisar instalar nada'));

        const dirRow = new Adw.ActionRow({
            title: 'Pasta padrão ao salvar capturas',
            subtitle: settings.get_string('smart-print-save-dir') || '~/Imagens/Capturas de tela',
        });
        const pickDir = new Gtk.Button({label: 'Escolher pasta…', valign: Gtk.Align.CENTER});
        pickDir.connect('clicked', () => {
            const dlg = new Gtk.FileDialog({title: 'Escolher pasta de capturas'});
            dlg.select_folder(this._window, null, (d, res) => {
                try {
                    const p = d.select_folder_finish(res)?.get_path();
                    if (!p) return;
                    settings.set_string('smart-print-save-dir', p);
                    dirRow.subtitle = p;
                } catch (_e) {}
            });
        });
        dirRow.add_suffix(pickDir);
        gCap.add(dirRow);
    }

    // ── Launcher Spotlight (Super) + Gerenciador de Snippets ────────────────
    _buildLauncher(page, settings) {
        const gPal = newGroup(page, 'Launcher Spotlight & Command Palette (Super / Super + K)',
            'Incorpora nativamente o Super Launcher em Control Center Glass: busca de apps por uso, janelas abertas, calculadora, moedas, unidades, fusos horários, ;snippets, :emojis, Notas/Tarefas e "? pergunta" direto no Gemini.');
        gPal.add(switchRow(settings, 'palette-enabled', 'Ativar Launcher Spotlight & Command Palette',
            'Use ";" para snippets, ":" para emojis, ">" para ações rápidas ou "?" para perguntar ao Gemini'));
        gPal.add(switchRow(settings, 'palette-super-key', 'Abrir ao pressionar a tecla Super (padrão Spotlight)',
            'Intercepta a tecla Super (substitui a extensão Super Launcher) — pressione Super novamente para fechar'));
        gPal.add(switchRow(settings, 'palette-system-search', 'Integrar Google (Maps, Agenda, Contatos, Drive, Gmail) e Arquivos',
            'Busca inteligente em Google Agenda, Maps, Contatos, Drive, Gmail, Keep, Tradutor, YouTube, GitHub e arquivos locais'));
        gPal.add(switchRow(settings, 'palette-preview-panel', 'Painel lateral de visualização ao vivo',
            'Exibe prévia em tempo real à direita (janelas, apps, arquivos, cores, cópias, agenda e painel "Agora") em tamanho fixo'));
        gPal.add(shortcutRow(settings, 'palette-shortcut', 'Atalho secundário do Launcher',
            'Atalho adicional para abrir o Launcher Spotlight', [
                ['<Super>k', 'Super + K (padrão)'],
                ['<Alt>space', 'Alt + Espaço'],
                ['<Control>space', 'Ctrl + Espaço'],
            ]));
        gPal.add(spinRow(settings, 'palette-max-results', 'Máximo de resultados visíveis',
            'Quantidade de itens listados simultaneamente na busca', 5, 15, 1));

        // Gerenciador visual de Snippets (;) salvos em ~/.local/share/meny/snippets.json
        const gSnip = newGroup(page, 'Snippets & Textos Rápidos (digite ";" no Launcher)',
            'Crie abreviações que expandem automaticamente {data}, {hora}, {iso} e {clipboard} ao selecionar no Launcher.');
        const snipsDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);
        const snipsPath = GLib.build_filenamev([snipsDir, 'snippets.json']);
        let snipsCorrupt = false;
        const loadSnips = () => {
            snipsCorrupt = false;
            try {
                if (!GLib.file_test(snipsPath, GLib.FileTest.IS_REGULAR)) return [];
                const [ok, bytes] = GLib.file_get_contents(snipsPath);
                if (!ok) return [];
                const parsed = JSON.parse(new TextDecoder().decode(bytes));
                if (!Array.isArray(parsed)) {
                    snipsCorrupt = true;
                    return [];
                }
                return parsed
                    .filter(s => s && typeof s === 'object')
                    .map(s => ({
                        label: String(s.label ?? ''),
                        text: String(s.text ?? ''),
                    }))
                    .filter(s => s.label || s.text);
            } catch (_e) {
                snipsCorrupt = true;
                return [];
            }
        };
        const saveSnips = arr => {
            try {
                GLib.mkdir_with_parents(snipsDir, 0o700);
                const f = Gio.File.new_for_path(snipsPath);
                if (snipsCorrupt && GLib.file_test(snipsPath, GLib.FileTest.IS_REGULAR)) {
                    try {
                        const bak = Gio.File.new_for_path(`${snipsPath}.bak`);
                        f.copy(bak, Gio.FileCopyFlags.OVERWRITE, null, null);
                    } catch (_e) {}
                    snipsCorrupt = false;
                }
                const stream = f.replace(null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                stream.write_bytes(new GLib.Bytes(new TextEncoder().encode(JSON.stringify(arr, null, 2))), null);
                stream.close(null);
            } catch (e) {
                console.error(`[meny] snippets save: ${e.message}`);
            }
        };

        const lblEntry = new Adw.EntryRow({title: escMarkup('Nome ou gatilho (ex.: ;email ou ;pix)')});
        const txtEntry = new Adw.EntryRow({title: escMarkup('Texto do snippet (aceita {data}, {hora}, {iso}, {clipboard})')});
        const addBtn = new Gtk.Button({label: 'Adicionar', valign: Gtk.Align.CENTER});
        addBtn.add_css_class('suggested-action');
        txtEntry.add_suffix(addBtn);
        gSnip.add(lblEntry);
        gSnip.add(txtEntry);

        const snipRows = [];
        const rebuildSnips = () => {
            for (const r of snipRows.splice(0))
                gSnip.remove(r);
            const list = loadSnips();
            if (!list.length) {
                const empty = new Adw.ActionRow({
                    title: escMarkup('Nenhum snippet personalizado ainda'),
                    subtitle: escMarkup('Os snippets padrão (;data, ;hora, ;iso, ;ok, ;reuniao) já vêm prontos no Launcher'),
                });
                gSnip.add(empty);
                snipRows.push(empty);
                return;
            }
            list.forEach(s => {
                const r = new Adw.ActionRow({
                    title: escMarkup(s.label || '(sem nome)'),
                    subtitle: escMarkup(s.text.slice(0, 80)),
                });
                const rm = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER});
                rm.add_css_class('flat');
                rm.connect('clicked', () => {
                    const cur = loadSnips();
                    const pos = cur.findIndex(item => item.label === s.label && item.text === s.text);
                    if (pos >= 0) {
                        cur.splice(pos, 1);
                        saveSnips(cur);
                    }
                    rebuildSnips();
                });
                r.add_suffix(rm);
                gSnip.add(r);
                snipRows.push(r);
            });
        };
        addBtn.connect('clicked', () => {
            const label = lblEntry.text.trim();
            const text = txtEntry.text.trim();
            if (!label || !text) return;
            const cur = loadSnips();
            cur.push({label, text});
            saveSnips(cur);
            lblEntry.text = '';
            txtEntry.text = '';
            rebuildSnips();
        });
        rebuildSnips();
    }

    // ── Janelas & Foco (Alt+Tab, Scratchpad, Pin/PiP, Focus Dim, Snap, Sessão) ──
    _buildWindowsFocus(page, settings) {
        const gSw = newGroup(page, 'Alt+Tab Moderno em Vidro com Prévia ao Vivo',
            'Substitui o Alt+Tab padrão por cartões Control Center Glass com miniaturas ao vivo, filtro (/), fechar (W), minimizar (M) e fixar no topo (T).');
        gSw.add(switchRow(settings, 'alt-tab-enabled', 'Ativar Alt+Tab em vidro ao vivo'));
        gSw.add(switchRow(settings, 'alt-tab-all-workspaces', 'Mostrar janelas de todas as áreas de trabalho',
            'Exibe um selo colorido indicando em qual área cada janela está'));
        gSw.add(switchRow(settings, 'window-deck-hot-corner', 'Deck de Janelas no canto inferior esquerdo (estilo iOS/Android)',
            'Encostar o cursor no canto inferior esquerdo abre um carrossel em vidro fosco com as janelas abertas, scroll horizontal e clique do meio para fechar'));

        const gScr = newGroup(page, 'App Scratchpad / Gaveta Quake-Style',
            'Pressione o atalho em qualquer área de trabalho para deslizar seu aplicativo escolhido por cima da tela; pressione novamente para recolher e voltar o foco.');
        gScr.add(switchRow(settings, 'scratchpad-enabled', 'Ativar gaveta Scratchpad'));

        // Seletor visual com todos os aplicativos instalados no sistema
        const installedApps = [];
        const seenIds = new Set();
        try {
            for (const info of Gio.AppInfo.get_all()) {
                if (!info?.should_show?.()) continue;
                const id = info.get_id?.();
                const name = info.get_name?.();
                if (!id || !name || seenIds.has(id)) continue;
                seenIds.add(id);
                installedApps.push([id, `${name}  (${id.replace(/\.desktop$/, '')})`]);
            }
            installedApps.sort((a, b) => a[1].localeCompare(b[1]));
        } catch (_e) {}

        const curApp = (settings.get_string('scratchpad-app') || 'org.gnome.Ptyxis.desktop').trim();
        if (curApp && !seenIds.has(curApp))
            installedApps.unshift([curApp, curApp]);

        const appEntry = new Adw.EntryRow({
            title: escMarkup('ID .desktop personalizado (opcional)'),
            text: curApp,
            show_apply_button: true,
        });

        if (installedApps.length) {
            const appCombo = new Adw.ComboRow({
                title: escMarkup('Aplicativo da gaveta'),
                subtitle: escMarkup('Escolha qualquer app instalado (Terminal, Obsidian, WhatsApp, Calculadora…)'),
                model: Gtk.StringList.new(installedApps.map(a => a[1])),
            });
            const selIdx = installedApps.findIndex(a => a[0] === curApp);
            appCombo.selected = selIdx >= 0 ? selIdx : 0;
            let syncingApp = false;
            appCombo.connect('notify::selected', () => {
                if (syncingApp) return;
                const chosen = installedApps[appCombo.selected]?.[0];
                if (!chosen) return;
                syncingApp = true;
                settings.set_string('scratchpad-app', chosen);
                appEntry.text = chosen;
                syncingApp = false;
            });
            appEntry.connect('apply', () => {
                const v = appEntry.text.trim() || 'org.gnome.Ptyxis.desktop';
                settings.set_string('scratchpad-app', v);
                const idx = installedApps.findIndex(a => a[0] === v);
                if (idx >= 0) {
                    syncingApp = true;
                    appCombo.selected = idx;
                    syncingApp = false;
                }
            });
            gScr.add(appCombo);
        } else {
            appEntry.connect('apply', () => settings.set_string('scratchpad-app', appEntry.text.trim() || 'org.gnome.Ptyxis.desktop'));
        }
        gScr.add(appEntry);

        gScr.add(shortcutRow(settings, 'scratchpad-shortcut', 'Atalho do Scratchpad',
            'No teclado ABNT2, "<Super>grave" é Super + tecla de aspas/crase acima do Tab', [
                ['<Super>grave', 'Super + ` / \' (tecla acima do Tab · padrão)'],
                ['<Super>F12', 'Super + F12'],
                ['<Alt>grave', 'Alt + ` / \''],
                ['<Super><Shift>t', 'Super + Shift + T'],
                ['<Control><Alt>space', 'Ctrl + Alt + Espaço'],
            ]));
        gScr.add(comboRow(settings, 'scratchpad-position', 'Posição da gaveta', [
            ['top', 'Topo central (estilo Quake)'],
            ['center', 'Centro da tela'],
            ['right', 'Lateral direita'],
        ]));
        gScr.add(spinRow(settings, 'scratchpad-width-pct', 'Largura da gaveta (%)', '', 35, 95, 2));
        gScr.add(spinRow(settings, 'scratchpad-height-pct', 'Altura da gaveta (%)', '', 35, 90, 2));

        const gPin = newGroup(page, 'Sempre no Topo & Recortar PiP ao Vivo',
            'Fixe qualquer janela sempre acima das outras com borda ciano ou recorte uma região de janela em uma mini janela PiP ao vivo.');
        gPin.add(switchRow(settings, 'window-pin-enabled', 'Ativar Sempre no Topo e PiP de Região'));
        gPin.add(shortcutRow(settings, 'window-pin-shortcut', 'Atalho: Fixar / Desfixar janela no topo', '', [
            ['<Super><Control>t', 'Super + Ctrl + T (padrão)'],
            ['<Alt>F11', 'Alt + F11'],
            ['<Super><Alt>p', 'Super + Alt + P'],
        ]));
        gPin.add(shortcutRow(settings, 'region-pip-shortcut', 'Atalho: Recortar região em PiP ao vivo', '', [
            ['<Super><Control>p', 'Super + Ctrl + P (padrão)'],
            ['<Super><Shift>p', 'Super + Shift + P'],
        ]));

        const gDim = newGroup(page, 'Focus Cinema ("HazeOver" + Borda Luminosa)',
            'Escurece e dessatura suavemente janelas em segundo plano, aplica véu em monitores secundários e destaca a janela ativa com uma borda luminosa adaptativa.');
        gDim.add(switchRow(settings, 'ws-dim-inactive', 'Ativar Focus Cinema agora'));
        gDim.add(shortcutRow(settings, 'ws-dim-shortcut', 'Atalho para ligar/desligar Focus Cinema', '', [
            ['<Super><Alt>d', 'Super + Alt + D (padrão)'],
            ['<Super><Shift>f', 'Super + Shift + F'],
        ]));
        gDim.add(spinRow(settings, 'ws-dim-opacity', 'Intensidade do escurecimento (%)',
            'Valores entre 16% e 32% criam ótimo contraste em ultrawide', 5, 55, 2));
        gDim.add(spinRow(settings, 'ws-dim-desaturate', 'Dessaturação das janelas inativas (%)',
            'Reduz a cor das janelas de fundo (0% = desligado · 35% = cinema suave · 100% = preto e branco)', 0, 100, 5));
        gDim.add(switchRow(settings, 'ws-dim-other-monitors', 'Aplicar véu escuro nos outros monitores',
            'Escurece automaticamente o monitor secundário sem janela focada (ignora tela cheia)'));
        gDim.add(switchRow(settings, 'ws-dim-auto-focus', 'Ativar automaticamente no Modo Foco / Pomodoro',
            'Liga o Focus Cinema ao entrar em Pomodoro ou Foco e restaura ao encerrar'));
        gDim.add(comboRow(settings, 'focus-glow-mode', 'Borda luminosa na janela ativa', [
            ['focus-only', 'Apenas com Focus Cinema / Pomodoro ativo (padrão)'],
            ['always',     'Sempre ativa na janela em foco'],
            ['off',        'Desligada'],
        ]));
        const glowColorModeRow = comboRow(settings, 'focus-glow-color-mode', 'Cor da borda luminosa', [
            ['accent', 'Cor de destaque do GNOME (automática)'],
            ['app',    'Adaptativa por aplicativo (cada app ganha sua aura)'],
            ['custom', 'Cor personalizada'],
        ]);
        gDim.add(glowColorModeRow);
        let glowColorRow = null;
        {
            const colorRow = new Adw.ActionRow({
                title: 'Cor personalizada da borda',
                subtitle: 'Usada quando "Cor da borda luminosa" estiver em Cor personalizada',
            });
            const parseIntoBtn = btn => {
                const c = new Gdk.RGBA();
                if (!c.parse(settings.get_string('focus-glow-custom-color') || '#62a0ea'))
                    c.parse('#62a0ea');
                btn.set_rgba(c);
            };
            const colorBtn = new Gtk.ColorDialogButton({
                dialog: new Gtk.ColorDialog({with_alpha: false}),
                valign: Gtk.Align.CENTER,
            });
            parseIntoBtn(colorBtn);
            colorBtn.connect('notify::rgba', () => {
                const c = colorBtn.get_rgba();
                const toHex = v => Math.max(0, Math.min(255, Math.round(v * 255)))
                    .toString(16).padStart(2, '0');
                const hex = `#${toHex(c.red)}${toHex(c.green)}${toHex(c.blue)}`;
                if (settings.get_string('focus-glow-custom-color') !== hex)
                    settings.set_string('focus-glow-custom-color', hex);
            });
            const customColorSigId = settings.connect('changed::focus-glow-custom-color', () => {
                parseIntoBtn(colorBtn);
            });
            colorRow.connect('destroy', () => {
                try { settings.disconnect(customColorSigId); } catch (_e) {}
            });
            colorRow.add_suffix(colorBtn);
            gDim.add(colorRow);
            glowColorRow = colorRow;
        }
        const glowWidthRow = spinRow(settings, 'focus-glow-width', 'Espessura da borda luminosa (px)',
            'Espessura do contorno luminoso ao redor da janela focada', 1, 5, 1);
        const glowIntensityRow = spinRow(settings, 'focus-glow-intensity', 'Intensidade do brilho externo (%)',
            'Controla o alcance e a luminosidade da aura ao redor da janela', 15, 100, 5);
        gDim.add(glowWidthRow);
        gDim.add(glowIntensityRow);
        {
            const syncGlowRows = () => {
                const on = settings.get_string('focus-glow-mode') !== 'off';
                const custom = on && settings.get_string('focus-glow-color-mode') === 'custom';
                glowColorModeRow.sensitive = on;
                glowWidthRow.sensitive = on;
                glowIntensityRow.sensitive = on;
                if (glowColorRow)
                    glowColorRow.sensitive = custom;
            };
            syncGlowRows();
            const sigMode = settings.connect('changed::focus-glow-mode', syncGlowRows);
            const sigColorMode = settings.connect('changed::focus-glow-color-mode', syncGlowRows);
            glowColorModeRow.connect('destroy', () => {
                try { settings.disconnect(sigMode); } catch (_e) {}
                try { settings.disconnect(sigColorMode); } catch (_e) {}
            });
        }

        const gMotion = newGroup(page, 'Transições Cinemáticas de Janelas',
            'Substitui a abertura e restauração padrão por curvas modernas (elástica, deslize ou zoom) e sincroniza o minimizar/restaurar com o ícone na Dock.');
        gMotion.add(switchRow(settings, 'window-motion-enabled', 'Ativar transições cinemáticas de janelas',
            'Respeita automaticamente a opção "Reduzir animações" de Acessibilidade do GNOME'));
        const motionStyleRow = comboRow(settings, 'window-motion-style', 'Estilo da animação ao abrir', [
            ['spring', 'Elástico / Spring Pop (padrão)'],
            ['glide',  'Deslize Suave / Glide Glass'],
            ['zoom',   'Zoom Cinemático'],
        ]);
        const motionDurRow = spinRow(settings, 'window-motion-duration', 'Duração da transição (ms)',
            'Valores entre 220 ms e 300 ms entregam ótima fluidez sem parecer lento', 120, 500, 20);
        const motionDockRow = switchRow(settings, 'window-motion-dock-target', 'Minimizar e restaurar apontando para a Dock',
            'Alinha o destino da animação exatamente no ícone do aplicativo na Dock do ShellDeck');
        gMotion.add(motionStyleRow);
        gMotion.add(motionDurRow);
        gMotion.add(motionDockRow);
        {
            const syncMotionRows = () => {
                const on = settings.get_boolean('window-motion-enabled');
                motionStyleRow.sensitive = on;
                motionDurRow.sensitive = on;
            };
            syncMotionRows();
            const sigMotion = settings.connect('changed::window-motion-enabled', syncMotionRows);
            motionStyleRow.connect('destroy', () => {
                try { settings.disconnect(sigMotion); } catch (_e) {}
            });
        }

        const gSnap = newGroup(page, 'Snap Zones Visuais (Widescreen & 16:9)',
            'Segure Shift ao arrastar uma janela para ver zonas translúcidas (Tab alterna o layout em tempo real).');
        gSnap.add(switchRow(settings, 'snap-zones-enabled', 'Ativar Snap Zones ao segurar Shift'));
        gSnap.add(comboRow(settings, 'snap-zones-layout', 'Layout padrão', [
            ['auto', 'Automático (3 Colunas em 21:9 · 50/50 em 16:9)'],
            ['3cols', '3 Colunas (33% | 34% | 33%)'],
            ['focus', 'Foco Central (25% | 50% | 25%)'],
            ['60-40', 'Principal 60 / 40'],
            ['50-50', 'Metades 50 / 50'],
            ['grid2x2', 'Grade 2×2'],
        ]));

        const gSess = newGroup(page, 'Sessão & Janelas ao Reiniciar (estilo macOS)',
            'Reabre automaticamente suas janelas nos respectivos workspaces e monitores ao fazer login novamente.');
        gSess.add(switchRow(settings, 'session-restore-enabled', 'Reabrir janelas ao deslogar ou reiniciar',
            'Você também pode salvar ou restaurar manualmente no menu de Sessão da barra superior'));

        const gShare = newGroup(page, 'Modo Compartilhamento de Tela Automático',
            'Detecta apresentações/gravações (Meet, Zoom, OBS, Screencast) e protege sua privacidade automaticamente.');
        gShare.add(switchRow(settings, 'screenshare-privacy-enabled', 'Ativar privacidade automática ao compartilhar tela',
            'Liga a máscara de notificações e oculta badges de WhatsApp/E-mail enquanto compartilha, restaurando ao terminar'));

        const gStash = newGroup(page, 'Edge Stash — Abas Laterais para Janelas',
            'Guarde janelas auxiliares (WhatsApp, Notas, Calculadora) na borda da tela como abas translúcidas; clique para trazer de volta.');
        gStash.add(switchRow(settings, 'edge-stash-enabled', 'Ativar Edge Stash',
            'Botão esquerdo na aba restaura a janela; botão direito remove da borda'));
        gStash.add(comboRow(settings, 'edge-stash-side', 'Borda da tela', [
            ['right', 'Borda direita (padrão)'],
            ['left',  'Borda esquerda'],
        ]));
        gStash.add(shortcutRow(settings, 'edge-stash-shortcut', 'Atalho para guardar/restaurar janela focada', '', [
            ['<Super><Shift>e', 'Super + Shift + E (padrão)'],
            ['<Super><Alt>e',   'Super + Alt + E'],
        ]));
    }

    // ── Cursor, Keycaster, Menu Radial & Drop Shelf ─────────────────────────
    _buildCursorRadialShelf(page, settings) {
        const gCur = newGroup(page, 'Achar Cursor & Modo Apresentação (Keycaster)',
            'Halo luminoso ao redor do ponteiro para monitores ultrawide/duplos e pílula de atalhos + anel de cliques para apresentações e gravações.');
        gCur.add(switchRow(settings, 'find-cursor-enabled', 'Ativar Achar Cursor (halo luminoso)'));
        gCur.add(switchRow(settings, 'find-cursor-shake', 'Acionar ao sacudir o mouse rapidamente'));
        gCur.add(switchRow(settings, 'find-cursor-ctrl', 'Acionar com duplo toque rápido na tecla Ctrl'));
        gCur.add(switchRow(settings, 'keycaster-enabled', 'Modo Apresentação (Keycaster)',
            'Mostra atalhos pressionados em pílula de vidro (nunca exibe texto livre nem senhas)'));
        gCur.add(switchRow(settings, 'keycaster-clicks', 'Destacar cliques do mouse no Modo Apresentação',
            'Pulsa um anel ciano (clique esquerdo) ou âmbar (botão direito)'));

        const gSpot = newGroup(page, 'Holofote de Tela & Laser de Apresentação',
            'Destaque qualquer ponto da tela em reuniões e demonstrações sem bloquear cliques ou rolagem (0% CPU quando desligado).');
        gSpot.add(shortcutRow(settings, 'spotlight-shortcut', 'Atalho: Ligar / Desligar Holofote de Tela', '', [
            ['<Super><Alt>h', 'Super + Alt + H (padrão)'],
            ['<Super><Shift>h', 'Super + Shift + H'],
        ]));
        gSpot.add(spinRow(settings, 'spotlight-radius', 'Raio do holofote (px)',
            'Tamanho do círculo iluminado ao redor do cursor', 80, 360, 10));
        gSpot.add(spinRow(settings, 'spotlight-dim-opacity', 'Escurecimento externo do holofote (%)',
            'Intensidade do véu escuro fora do círculo de foco', 35, 85, 5));
        gSpot.add(shortcutRow(settings, 'laser-shortcut', 'Atalho: Ligar / Desligar Ponteiro Laser', '', [
            ['<Super><Shift>l', 'Super + Shift + L (padrão)'],
            ['<Super><Alt>l', 'Super + Alt + L'],
        ]));
        gSpot.add(comboRow(settings, 'laser-color', 'Cor do Ponteiro Laser', [
            ['coral',   'Coral Laser (padrão)'],
            ['cyan',    'Ciano Elétrico'],
            ['emerald', 'Esmeralda'],
            ['amber',   'Âmbar Solar'],
            ['violet',  'Violeta'],
        ]));

        const gRad = newGroup(page, 'Menu Radial Translúcido sob o Cursor',
            'Anel circular com 8 ações rápidas ao redor do ponteiro — ideal para mapear no botão de polegar do Logitech MX Master 3 (Solaar / LogiOps).');
        gRad.add(switchRow(settings, 'radial-menu-enabled', 'Ativar Menu Radial sob o Cursor',
            'Gemini · Print+OCR · Modo Foco · Buds · Modo Desktop · Drop Shelf · Resumo · Próx. Área'));
        gRad.add(shortcutRow(settings, 'radial-menu-shortcut', 'Atalho do Menu Radial', '', [
            ['<Super><Shift>r', 'Super + Shift + R (padrão)'],
            ['<Alt>r', 'Alt + R'],
        ]));

        const gShelf = newGroup(page, 'Prateleira Flutuante de Arquivos (Drop Shelf)',
            'Bandeja temporária estilo Yoink/Dropover para segurar arquivos entre janelas e áreas de trabalho, compactar em ZIP ou enviar ao celular.');
        gShelf.add(switchRow(settings, 'drop-shelf-enabled', 'Ativar Prateleira Flutuante'));
        gShelf.add(switchRow(settings, 'drop-shelf-edge', 'Abrir ao arrastar arquivos para a borda esquerda',
            'Revela automaticamente a prateleira quando você arrasta um arquivo de qualquer app'));
        gShelf.add(shortcutRow(settings, 'drop-shelf-shortcut', 'Atalho da Prateleira Flutuante', '', [
            ['<Super><Shift>d', 'Super + Shift + D (padrão)'],
            ['<Super><Alt>s', 'Super + Alt + S'],
        ]));
    }

    _buildClockBrief(page, settings) {
        const gClk = newGroup(page, 'Relógio Profundidade (iOS / Xiaomi) & Editorial',
            'Integrado ao desktop abaixo das janelas normais (arraste para mover e dê duplo clique para restaurar). ' +
            'As opções da Tela de Bloqueio (Super+L) ficam na seção Temas → Bloqueio & Login.');
        gClk.add(switchRow(settings, 'desktop-clock-enabled', 'Mostrar Relógio no Desktop'));
        gClk.add(comboRow(settings, 'desktop-clock-style', 'Estilo visual no Desktop', [
            ['depth', 'Profundidade iOS / Xiaomi (recomendado)'],
            ['editorial', 'Editorial (tipografia fina minimalista)'],
            ['bauhaus', 'Bauhaus (relógio analógico geométrico)'],
            ['glass', 'Cápsula Vidro Fosco (gnome-blur)'],
            ['focus', 'Foco (mostra tarefas pendentes e próximo prazo)'],
        ]));
        gClk.add(switchRow(settings, 'desktop-clock-depth-enabled', 'Recorte de primeiro plano (Efeito de Profundidade)',
            'Coloca árvores, montanhas, pessoas e objetos do papel de parede parcialmente na frente do relógio'));
        gClk.add(comboRow(settings, 'desktop-clock-depth-engine', 'Motor de recorte automático', [
            ['auto', 'Automático (IA Gemini + recorte local)'],
            ['gemini', 'Gemini 2.5 Flash (semântico + bordas)'],
            ['local', 'Local offline (rápido, sem internet)'],
        ]));
        gClk.add(spinRow(settings, 'desktop-clock-depth-stretch', 'Altura dos dígitos no modo Profundidade (%)',
            '165% a 195% cria o visual alto estilo iOS / Xiaomi', 100, 240, 5));

        const maskRow = new Adw.ActionRow({
            title: 'Recorte PNG manual (opcional)',
            subtitle: settings.get_string('desktop-clock-depth-custom-mask')
                ? GLib.path_get_basename(settings.get_string('desktop-clock-depth-custom-mask'))
                : 'Automático (gerado a partir do papel de parede atual)',
        });
        const pickMask = new Gtk.Button({label: 'Escolher PNG…', valign: Gtk.Align.CENTER});
        pickMask.connect('clicked', () => {
            const filter = new Gtk.FileFilter();
            filter.set_name('PNG transparente');
            filter.add_mime_type('image/png');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dlg = new Gtk.FileDialog({title: 'Escolher recorte PNG transparente', filters});
            dlg.open(this._window, null, (d, res) => {
                try {
                    const p = d.open_finish(res)?.get_path();
                    if (!p) return;
                    settings.set_string('desktop-clock-depth-custom-mask', p);
                    maskRow.subtitle = GLib.path_get_basename(p);
                } catch (_e) {}
            });
        });
        const clrMask = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Voltar ao recorte automático',
        });
        clrMask.add_css_class('flat');
        clrMask.connect('clicked', () => {
            settings.set_string('desktop-clock-depth-custom-mask', '');
            maskRow.subtitle = 'Automático (gerado a partir do papel de parede atual)';
        });
        maskRow.add_suffix(pickMask);
        maskRow.add_suffix(clrMask);
        gClk.add(maskRow);

        gClk.add(comboRow(settings, 'desktop-clock-position', 'Posição (estilos Editorial / Bauhaus / Glass / Foco)', [
            ['top-center', 'Topo central'],
            ['top-left', 'Canto superior esquerdo'],
            ['top-right', 'Canto superior direito'],
            ['center', 'Centro superior'],
        ]));
        gClk.add(switchRow(settings, 'desktop-clock-dim-windows', 'Esmaecer quando houver janelas abertas',
            'Reduz suavemente a opacidade para manter o foco sem distrações'));

        const gBrief = newGroup(page, 'Cartão "Resumo do Dia" (Morning Brief)',
            'Saudação editorial no primeiro uso do dia com Clima, Tarefas, Prazos e Baterias do ecossistema mobile.');
        gBrief.add(switchRow(settings, 'morning-brief-enabled', 'Exibir automaticamente no primeiro uso diário',
            'Também pode ser aberto a qualquer momento pelo Super+K ou Menu Radial'));

        const nameRow = new Adw.EntryRow({
            title: 'Seu nome na saudação',
            text: settings.get_string('morning-brief-name') || 'Bruno',
            show_apply_button: true,
        });
        nameRow.connect('apply', () => settings.set_string('morning-brief-name', nameRow.text.trim()));
        gBrief.add(nameRow);

        const resetRow = new Adw.ActionRow({
            title: 'Exibir novamente no próximo desbloqueio/login',
            subtitle: settings.get_string('morning-brief-last-date')
                ? `Última exibição automática: ${settings.get_string('morning-brief-last-date')}`
                : 'Pronto para exibir hoje',
        });
        const resetBtn = new Gtk.Button({label: 'Resetar hoje', valign: Gtk.Align.CENTER});
        resetBtn.connect('clicked', () => {
            settings.set_string('morning-brief-last-date', '');
            resetRow.subtitle = 'Pronto para exibir no próximo login ou desbloqueio';
        });
        resetRow.add_suffix(resetBtn);
        gBrief.add(resetRow);
    }

    _buildWorkspaceEnv(page, settings) {
        const gOv = newGroup(page, 'Visão Geral (Overview) & Miniaturas',
            'Substitui nativamente a extensão GNOME 4x/5x UI Improvements com suporte às miniaturas arredondadas e wallpapers por área de trabalho.');

        // Botões segmentados 100%–500% para tamanho das miniaturas
        const scaleRow = new Adw.ActionRow({
            title: 'Tamanho das miniaturas das áreas de trabalho',
            subtitle: '100% é o padrão do GNOME · 200% dobra o tamanho para visualização confortável',
        });
        const scaleBox = new Gtk.Box({
            halign: Gtk.Align.END,
            valign: Gtk.Align.CENTER,
            css_classes: ['linked'],
        });
        const scaleOpts = ['100%', '200%', '300%', '400%', '500%'];
        const curScale = settings.get_string('overview-thumb-scale') || '200%';
        const scaleBtns = new Map();
        let groupBtn = null;
        for (const opt of scaleOpts) {
            const btn = new Gtk.ToggleButton({
                label: opt,
                active: curScale === opt,
                group: groupBtn,
            });
            if (!groupBtn) groupBtn = btn;
            btn.connect('toggled', b => {
                if (b.active && settings.get_string('overview-thumb-scale') !== opt)
                    settings.set_string('overview-thumb-scale', opt);
            });
            scaleBox.append(btn);
            scaleBtns.set(opt, btn);
        }
        const scaleSig = settings.connect('changed::overview-thumb-scale', () => {
            const v = settings.get_string('overview-thumb-scale');
            const target = scaleBtns.get(v);
            if (target && !target.active)
                target.active = true;
        });
        scaleRow.connect('destroy', () => {
            try { settings.disconnect(scaleSig); } catch (_e) {}
        });
        scaleRow.add_suffix(scaleBox);
        gOv.add(scaleRow);

        gOv.add(switchRow(settings, 'overview-hide-search', 'Ocultar barra de pesquisa no Overview',
            'Esconde o campo de busca ao abrir o Overview e o exibe automaticamente ao digitar'));
        gOv.add(switchRow(settings, 'overview-thumb-bg', 'Papel de parede nas miniaturas',
            'Mostra o papel de parede de cada área de trabalho em vez do fundo cinza padrão'));
        gOv.add(switchRow(settings, 'overview-always-show-thumbs', 'Sempre mostrar miniaturas das áreas de trabalho',
            'Mantém a barra de miniaturas visível mesmo quando houver apenas uma área de trabalho'));
        gOv.add(switchRow(settings, 'overview-firefox-pip', 'Mostrar Picture-in-Picture do Firefox no Overview',
            'Exibe janelas flutuantes de vídeo (PiP) do Firefox na visão geral e nas miniaturas'));
        gOv.add(switchRow(settings, 'appgrid-add-to-desktop', 'Opção "Enviar para o Desktop" no botão direito',
            'Substitui Add to Desktop: cria atalho .desktop confiável na Área de Trabalho pelo menu de contexto do app'));
        gOv.add(switchRow(settings, 'fuzzy-search-enabled', 'Pesquisa fuzzy em todos os campos de busca',
            'Substitui GNOME Fuzzy App Search: tolera erros de digitação e siglas no Overview, App Grid, Launcher e campos de busca'));
        gOv.add(switchRow(settings, 'no-window-is-ready-enabled', 'Desativar notificação "Janela pronta" e focar janela',
            'Substitui No Window Is Ready: remove o aviso de janela pronta e exibe imediatamente a janela aberta'));

        const gAg = newGroup(page, 'App Grid & Adaptação Ultrawide',
            'Incorpora ordem alfabética automática, ocultar apps, editar arquivos .desktop, desinstalador fácil, pílulas nas áreas de trabalho, filtros de categoria e painéis laterais glass exclusivos para Ultrawide.');
        gAg.add(switchRow(settings, 'appgrid-alphabetical', 'Ordenar grade de aplicativos em ordem alfabética',
            'Substitui Alphabetical App Grid automaticamente (A–Z)'));
        gAg.add(switchRow(settings, 'appgrid-show-favorites', 'Manter aplicativos favoritos na grade de apps',
            'Mantém apps fixados na Dock visíveis também no App Grid e dentro das pastas (substitui Keep Pinned Apps in AppGrid)'));
        gAg.add(switchRow(settings, 'appgrid-folders-first', 'Manter pastas de aplicativos primeiro',
            'Exibe pastas antes dos ícones soltos na ordenação alfabética'));
        gAg.add(switchRow(settings, 'appgrid-edit-desktop', 'Opção "Editar arquivo .desktop" no botão direito',
            'Substitui Edit Desktop Files; copia automaticamente arquivos do sistema para ~/.local/share/applications'));
        gAg.add(switchRow(settings, 'appgrid-easy-uninstaller', 'Opção "Desinstalar…" no botão direito dos aplicativos',
            'Substitui Shell Easy Uninstaller: abre janela de senha e animação de progresso para remover RPM, Flatpak, Snap ou APT'));
        gAg.add(switchRow(settings, 'appgrid-ws-pills', 'Pílulas de nome e ícone nas miniaturas de áreas de trabalho',
            'Exibe o nome/ícone simbólico de cada área e botão "+" para criar novas áreas'));
        gAg.add(switchRow(settings, 'appgrid-categories', 'Barra de filtros por categoria no App Grid',
            'Todos, Recentes, Favoritos, Internet, Dev, Mídia e Sistema'));
        gAg.add(switchRow(settings, 'appgrid-ultrawide-panels', 'Painéis laterais glass em monitores Ultrawide',
            'Ativado automaticamente apenas em telas largas (≥ 2560 px e 21:9); desativado em notebooks'));

        // Gerenciador de aplicativos ocultos (substitui app-hider)
        const gHidden = newGroup(page, 'Aplicativos ocultos do App Grid',
            'Clique com o botão direito em qualquer app no App Grid → "Ocultar do App Grid". Reexiba individualmente abaixo.');
        let hiddenItemRows = [];
        const renderHiddenApps = () => {
            for (const r of hiddenItemRows)
                gHidden.remove(r);
            hiddenItemRows = [];
            const list = settings.get_strv('appgrid-hidden-apps') ?? [];
            if (!list.length) {
                const empty = new Adw.ActionRow({
                    title: 'Nenhum aplicativo oculto',
                    subtitle: 'Todos os aplicativos instalados estão visíveis no App Grid',
                });
                gHidden.add(empty);
                hiddenItemRows.push(empty);
                return;
            }
            for (const appId of list) {
                let name = appId.replace(/\.desktop$/, '');
                let gicon = null;
                try {
                    const info = Gio.DesktopAppInfo.new(appId);
                    if (info) {
                        name = info.get_name() || name;
                        gicon = info.get_icon();
                    }
                } catch (_e) {}
                const row = new Adw.ActionRow({
                    title: escMarkup(name),
                    subtitle: escMarkup(appId),
                });
                row.add_prefix(gicon
                    ? Gtk.Image.new_from_gicon(gicon)
                    : new Gtk.Image({icon_name: 'application-x-executable-symbolic', pixel_size: 20}));
                const showBtn = new Gtk.Button({label: 'Reexibir', valign: Gtk.Align.CENTER});
                showBtn.connect('clicked', () => {
                    const next = (settings.get_strv('appgrid-hidden-apps') ?? []).filter(x => x !== appId);
                    settings.set_strv('appgrid-hidden-apps', next);
                });
                row.add_suffix(showBtn);
                gHidden.add(row);
                hiddenItemRows.push(row);
            }
            if (list.length > 1) {
                const allRow = new Adw.ActionRow({
                    title: 'Restaurar todos os aplicativos ocultos',
                    subtitle: `${list.length} aplicativos ocultos no momento`,
                });
                const allBtn = new Gtk.Button({label: 'Restaurar todos', valign: Gtk.Align.CENTER});
                allBtn.add_css_class('suggested-action');
                allBtn.connect('clicked', () => settings.set_strv('appgrid-hidden-apps', []));
                allRow.add_suffix(allBtn);
                gHidden.add(allRow);
                hiddenItemRows.push(allRow);
            }
        };
        renderHiddenApps();
        const hidSig = settings.connect('changed::appgrid-hidden-apps', renderHiddenApps);
        this._window?.connect('close-request', () => {
            try { settings.disconnect(hidSig); } catch (_e) {}
            return false;
        });

        // Nome e ícone simbólico de cada área de trabalho diretamente na aba de Áreas de Trabalho
        this._addWorkspaceNamingGroup(page, settings);

        const gWp = newGroup(page, 'Papel de Parede por Área de Trabalho',
            'Substitui nativamente a extensão Customised Workspaces. Áreas sem imagem definida mantêm o papel de parede padrão do GNOME.');
        gWp.add(switchRow(settings, 'ws-wallpaper-enabled', 'Ativar papel de parede por área de trabalho'));

        const readMap = () => {
            try {
                const m = JSON.parse(settings.get_string('ws-wallpapers') || '{}');
                return m && typeof m === 'object' ? m : {};
            } catch (_e) {
                return {};
            }
        };
        const saveMap = m => settings.set_string('ws-wallpapers', JSON.stringify(m));
        const readWsNames = () => {
            try {
                const m = JSON.parse(settings.get_string('taskbar-ws') || '{}');
                return m && typeof m === 'object' ? m : {};
            } catch (_e) {
                return {};
            }
        };
        const labelForUri = uri => {
            if (!uri) return 'Padrão do sistema';
            try {
                const p = uri.startsWith('file://') ? Gio.File.new_for_uri(uri).get_path() : uri;
                return p ? GLib.path_get_basename(p) : uri;
            } catch (_e) {
                return uri;
            }
        };

        const defaultWallDir = GLib.build_filenamev([GLib.get_home_dir(), 'Cloud', 'Google Drive', 'Wallpapers']);
        const defaultWsTitles = ['Pessoal', 'Estudo', 'Trabalho', ''];
        const wsCountWp = Math.max(4, new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'}).get_int('num-workspaces'));
        const wpRows = [];
        const wsTitleFor = idx => {
            const custom = readWsNames()[idx]?.name?.trim();
            const label = custom || defaultWsTitles[idx] || '';
            return label ? `Área ${idx + 1} (${label})` : `Área ${idx + 1}`;
        };

        for (let idx = 0; idx < wsCountWp; idx++) {
            const key = String(idx);
            const title = wsTitleFor(idx);
            const cur = readMap()[key] || '';
            const row = new Adw.ActionRow({title, subtitle: labelForUri(cur)});
            wpRows.push([idx, row]);

            const pickBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
            pickBtn.connect('clicked', () => {
                const filter = new Gtk.FileFilter();
                filter.set_name('Imagens');
                filter.add_mime_type('image/*');
                for (const pat of ['*.png', '*.jpg', '*.jpeg', '*.webp', '*.jxl', '*.avif'])
                    filter.add_pattern(pat);
                const allFilter = new Gtk.FileFilter();
                allFilter.set_name('Todos os arquivos');
                allFilter.add_pattern('*');
                const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
                filters.append(filter);
                filters.append(allFilter);

                const dlg = new Gtk.FileDialog({title: `Papel de parede · ${title}`});
                dlg.set_filters(filters);
                dlg.set_default_filter(filter);
                try {
                    if (GLib.file_test(defaultWallDir, GLib.FileTest.IS_DIR))
                        dlg.set_initial_folder(Gio.File.new_for_path(defaultWallDir));
                } catch (_e) {}
                dlg.open(this._window, null, (d, res) => {
                    try {
                        const f = d.open_finish(res);
                        if (!f) return;
                        const uri = f.get_uri();
                        const m = readMap();
                        m[key] = uri;
                        saveMap(m);
                        row.subtitle = labelForUri(uri);
                    } catch (_e) {}
                });
            });

            const clrBtn = new Gtk.Button({
                icon_name: 'edit-clear-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: 'Usar padrão do sistema',
            });
            clrBtn.add_css_class('flat');
            clrBtn.connect('clicked', () => {
                const m = readMap();
                delete m[key];
                saveMap(m);
                row.subtitle = 'Padrão do sistema';
            });

            row.add_suffix(pickBtn);
            row.add_suffix(clrBtn);
            gWp.add(row);
        }

        const wpSigId = settings.connect('changed::taskbar-ws', () => {
            for (const [idx, r] of wpRows)
                r.title = wsTitleFor(idx);
        });
        this._window?.connect('close-request', () => {
            try { settings.disconnect(wpSigId); } catch (_e) {}
            return false;
        });
    }

    _addWorkspaceNamingGroup(page, settings) {
        const wsg = newGroup(page, 'Nome e ícone de cada área de trabalho',
            'Renomeie cada área e escolha o ícone simbólico exibido na cápsula da barra superior ' +
            '(você também pode clicar com o botão direito direto no número da área na barra).');
        const wsCount = Math.max(4, new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'}).get_int('num-workspaces'));
        const wsDir = this.dir.get_child('assets').get_child('ws');
        const ICONS = [
            ['auto', 'Auto'],
            ['numero', 'Número'],
            ['casa', 'Casa'],
            ['livro', 'Livro'],
            ['maleta', 'Maleta'],
            ['codigo', 'Código'],
            ['chat', 'Conversa'],
            ['musica', 'Música'],
            ['jogo', 'Jogo'],
            ['pessoa', 'Pessoa'],
            ['estrela', 'Estrela'],
        ];
        const readWs = () => {
            try {
                const parsed = JSON.parse(settings.get_string('taskbar-ws') || '{}');
                return parsed && typeof parsed === 'object' ? parsed : {};
            } catch (_e) {
                return {};
            }
        };

        const syncCallbacks = [];
        let syncing = false;

        for (let i = 0; i < wsCount; i++) {
            const cur = readWs()[i] ?? {};
            const exp = new Adw.ExpanderRow({
                title: `Área de trabalho ${i + 1}`,
                subtitle: cur.name || 'Sem nome personalizado',
            });

            const save = patch => {
                if (syncing)
                    return;
                const all = readWs();
                all[i] = {...(all[i] ?? {}), ...patch};
                settings.set_string('taskbar-ws', JSON.stringify(all));
            };

            const nameRow = new Adw.EntryRow({
                title: 'Nome (ex.: Pessoal, Estudo, Trabalho)',
                text: cur.name ?? '',
                show_apply_button: false,
            });
            nameRow.connect('notify::text', () => {
                const txt = nameRow.text.trim();
                exp.subtitle = txt || 'Sem nome personalizado';
                save({name: txt});
            });
            exp.add_row(nameRow);

            // Seletor visual com os próprios ícones simbólicos
            const iconRow = new Adw.ActionRow({title: 'Ícone simbólico'});
            const flow = new Gtk.FlowBox({
                selection_mode: Gtk.SelectionMode.NONE,
                max_children_per_line: 6,
                min_children_per_line: 4,
                column_spacing: 4,
                row_spacing: 4,
                valign: Gtk.Align.CENTER,
                margin_top: 6,
                margin_bottom: 6,
            });
            const btns = new Map();
            let firstGroup = null;
            for (const [id, label] of ICONS) {
                const btn = new Gtk.ToggleButton({
                    tooltip_text: id === 'auto' ? 'Automático (pelo nome)' : label,
                    valign: Gtk.Align.CENTER,
                });
                if (firstGroup)
                    btn.set_group(firstGroup);
                else
                    firstGroup = btn;

                if (id === 'auto') {
                    btn.label = 'Auto';
                } else if (id === 'numero') {
                    btn.label = `${i + 1}`;
                } else {
                    const img = Gtk.Image.new_from_gicon(
                        new Gio.FileIcon({file: wsDir.get_child(`ws-${id}-symbolic.svg`)}));
                    img.set_pixel_size(16);
                    btn.set_child(img);
                }

                btn.active = (cur.icon ?? 'auto') === id;
                btn.connect('toggled', () => {
                    if (btn.active)
                        save({icon: id});
                });
                btns.set(id, btn);
                flow.append(btn);
            }
            iconRow.add_suffix(flow);
            exp.add_row(iconRow);
            wsg.add(exp);

            syncCallbacks.push(() => {
                const latest = readWs()[i] ?? {};
                const latestName = latest.name ?? '';
                const latestIcon = latest.icon ?? 'auto';
                if (nameRow.text !== latestName)
                    nameRow.text = latestName;
                exp.subtitle = latestName || 'Sem nome personalizado';
                const targetBtn = btns.get(latestIcon) ?? btns.get('auto');
                if (targetBtn && !targetBtn.active)
                    targetBtn.active = true;
            });
        }

        const sigId = settings.connect('changed::taskbar-ws', () => {
            syncing = true;
            try {
                for (const fn of syncCallbacks)
                    fn();
            } finally {
                syncing = false;
            }
        });
        this._window?.connect('close-request', () => {
            try { settings.disconnect(sigId); } catch (_e) {}
            return false;
        });
    }

    _buildFlow(page, settings) {
        const helperPath = this.dir.get_child('lib').get_child('shelldeck_flow.py').get_path();
        let lastStatus = {};

        const runHelper = (args, onDone = null) => {
            try {
                const proc = Gio.Subprocess.new(
                    ['python3', helperPath, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                proc.communicate_utf8_async(null, null, (p, res) => {
                    let ok = false, out = '', err = '';
                    try {
                        [, out, err] = p.communicate_utf8_finish(res);
                        ok = p.get_successful();
                    } catch (e) {
                        err = e.message;
                    }
                    onDone?.(ok, out ?? '', err ?? '');
                });
            } catch (e) {
                onDone?.(false, '', e.message);
            }
        };

        const gMain = newGroup(page, 'Compartilhamento de Teclado e Mouse',
            'KVM nativo Wayland (padrão) ou troca sincronizada Logitech MX Easy-Switch (MX Master 3 + MX Keys).');

        gMain.add(switchRow(settings, 'flow-enabled', 'Ativar ShellDeck Flow',
            'Permite atravessar a borda da tela para controlar o outro computador Fedora'));
        gMain.add(switchRow(settings, 'flow-autostart', 'Iniciar descoberta LAN automaticamente',
            'Mantém o serviço shelldeck-flow.service ativo em segundo plano'));

        gMain.add(comboRow(settings, 'flow-mode', 'Modo de operação', [
            ['kvm', 'KVM via Rede (Padrão — troca instantânea, 1 dongle)'],
            ['logitech', 'Logitech MX Easy-Switch (HID++ — troca canal do mouse + teclado)'],
        ], 'KVM funciona imediatamente com o receptor em apenas um PC; Logitech MX troca os canais pareados nos dois PCs'));

        gMain.add(comboRow(settings, 'flow-edge', 'Onde está o outro computador', [
            ['right', 'À direita deste monitor'],
            ['left', 'À esquerda deste monitor'],
            ['top', 'Acima deste monitor'],
            ['bottom', 'Abaixo deste monitor'],
        ], 'Arraste o cursor até essa borda para ele aparecer no outro computador'));

        const gEdge = newGroup(page, 'Comportamento da Borda e Segurança');
        gEdge.add(spinRow(settings, 'flow-edge-delay-ms', 'Atraso na borda (ms)',
            'Tempo encostado na borda antes de atravessar (evita esbarrões acidentais)', 0, 1000, 10));
        gEdge.add(comboRow(settings, 'flow-edge-modifier', 'Tecla modificadora na borda', [
            ['none', 'Nenhuma (atravessa livremente como 2º monitor)'],
            ['ctrl', 'Segurar Ctrl ao encostar na borda'],
            ['super', 'Segurar Super ao encostar na borda'],
        ]));
        gEdge.add(switchRow(settings, 'flow-pause-fullscreen', 'Pausar em tela cheia / jogos',
            'Evita sair da tela enquanto um app ou jogo está em tela cheia'));
        gEdge.add(switchRow(settings, 'flow-sync-clipboard', 'Sincronizar área de transferência',
            'Copia texto automaticamente entre os dois computadores ao trocar de tela'));
        gEdge.add(switchRow(settings, 'flow-edge-locked', 'Travar cursor nesta tela',
            'Pausa temporária do cruzamento de borda (Ctrl+Alt+Esc também sempre devolve o foco)'));

        const gNet = newGroup(page, 'Segurança, Rede e Descoberta LAN',
            'Todos os comandos de teclado e mouse são autenticados com HMAC-SHA256 e proteção anti-replay.');

        const keyRow = new Adw.PasswordEntryRow({
            title: 'Chave compartilhada (mín. 16 caracteres, igual nos 2 PCs)',
            text: settings.get_string('flow-shared-key'),
            show_apply_button: true,
        });
        keyRow.connect('apply', () => settings.set_string('flow-shared-key', keyRow.text.trim()));
        const genKeyBtn = new Gtk.Button({
            label: 'Gerar',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Gera uma chave aleatória segura (24 caracteres) e aplica',
        });
        genKeyBtn.connect('clicked', () => {
            const k = GLib.uuid_string_random().replace(/-/g, '').slice(0, 24);
            keyRow.set_text(k);
            settings.set_string('flow-shared-key', k);
        });
        const copyKeyBtn = new Gtk.Button({
            icon_name: 'edit-copy-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Copiar chave para colar no outro computador',
        });
        copyKeyBtn.add_css_class('flat');
        copyKeyBtn.connect('clicked', () => {
            const txt = keyRow.text.trim();
            if (txt)
                Gdk.Display.get_default()?.get_clipboard()?.set(txt);
        });
        keyRow.add_suffix(genKeyBtn);
        keyRow.add_suffix(copyKeyBtn);
        gNet.add(keyRow);

        const statusRow = new Adw.ActionRow({
            title: 'Serviço ShellDeck Flow',
            subtitle: 'Verificando…',
        });
        const svcBtn = new Gtk.Button({
            label: 'Ativar',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        svcBtn.connect('clicked', () => {
            const cmd = lastStatus.running ? 'stop' : 'setup';
            runHelper([cmd], () => refresh());
        });
        statusRow.add_suffix(svcBtn);
        gNet.add(statusRow);

        const manualIpRow = new Adw.EntryRow({
            title: 'IP manual do outro computador (opcional)',
            text: settings.get_string('flow-manual-ip'),
            show_apply_button: true,
        });
        manualIpRow.connect('apply', () => settings.set_string('flow-manual-ip', manualIpRow.text.trim()));
        gNet.add(manualIpRow);

        gNet.add(spinRow(settings, 'flow-udp-port', 'Porta UDP do KVM',
            'Deve ser igual nos dois computadores Fedora (padrão 53320)', 1024, 65535));

        const gLogi = newGroup(page, 'Logitech MX (Easy-Switch HID++)',
            'Usado quando o modo "Logitech MX Easy-Switch" estiver selecionado ou pelos botões de canal no applet.');
        gLogi.add(spinRow(settings, 'flow-logitech-remote-channel', 'Canal Easy-Switch do outro PC (1 a 3)',
            'Ex.: Canal 1 = este PC, Canal 2 = outro PC', 1, 3));

        const logiRow = new Adw.ActionRow({
            title: 'Dispositivos Logitech detectados',
            subtitle: 'Escaneando…',
        });
        gLogi.add(logiRow);

        const refresh = () => {
            runHelper(['status'], (ok, out) => {
                if (!ok) {
                    statusRow.set_subtitle('Não foi possível consultar o daemon');
                    return;
                }
                try {
                    lastStatus = JSON.parse(out);
                } catch (_e) {
                    return;
                }
                const running = Boolean(lastStatus.running);
                const peers = lastStatus.peers ?? [];
                const ips = (lastStatus.local_ips ?? []).join(', ') || 'sem IP LAN';
                statusRow.set_subtitle(running
                    ? `Ativo · ${ips} · ${peers.length} outro(s) PC(s) encontrado(s)`
                    : `Parado · ${ips}`);
                svcBtn.set_label(running ? 'Parar' : 'Ativar');

                const devs = lastStatus.logitech ?? [];
                if (!devs.length) {
                    logiRow.set_subtitle('Nenhum dispositivo Logitech detectado neste PC');
                } else {
                    logiRow.set_subtitle(devs.map(d => {
                        const bat = d.battery !== null && d.battery !== undefined ? ` (${d.battery}%)` : '';
                        const slot = d.slot > 0 ? ` [Slot ${d.slot}]` : '';
                        return `${d.name}${slot}${bat}`;
                    }).join(' · '));
                }
            });
        };
        refresh();
    }

    _buildLanDrop(page, settings) {
        const helperPath = this.dir.get_child('lib').get_child('shelldeck_drop.py').get_path();
        let lastStatus = {};

        const runHelper = (args, onDone = null) => {
            try {
                const proc = Gio.Subprocess.new(
                    ['python3', helperPath, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                proc.communicate_utf8_async(null, null, (p, res) => {
                    let ok = false, out = '', err = '';
                    try {
                        [, out, err] = p.communicate_utf8_finish(res);
                        ok = p.get_successful();
                    } catch (e) {
                        err = e.message;
                    }
                    onDone?.(ok, out ?? '', err ?? '');
                });
            } catch (e) {
                onDone?.(false, '', e.message);
            }
        };

        const gSvc = newGroup(page, 'Serviço e Descoberta LAN',
            'Transfere qualquer arquivo ou pasta entre PCs Fedora na mesma rede sem nuvem ou configuração manual.');

        const statusRow = new Adw.ActionRow({
            title: 'Status do serviço',
            subtitle: 'Verificando…',
        });
        const toggleBtn = new Gtk.Button({
            label: 'Ativar',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        toggleBtn.connect('clicked', () => {
            const cmd = lastStatus.running ? 'stop' : 'setup';
            runHelper([cmd], () => refresh());
        });
        statusRow.add_suffix(toggleBtn);
        gSvc.add(statusRow);

        gSvc.add(switchRow(settings, 'landrop-autostart', 'Iniciar automaticamente com o ShellDeck',
            'Mantém a descoberta LAN e o receptor ativos em segundo plano'));

        const gCfg = newGroup(page, 'Identificação e Recebimento');

        const nameRow = new Adw.EntryRow({
            title: 'Nome deste computador na rede',
            show_apply_button: true,
        });
        nameRow.connect('apply', () => {
            const val = nameRow.text.trim();
            if (val)
                runHelper(['set-name', val], () => refresh());
        });
        gCfg.add(nameRow);

        const dirRow = new Adw.EntryRow({
            title: 'Pasta de destino dos arquivos recebidos',
            show_apply_button: true,
        });
        dirRow.connect('apply', () => {
            const val = dirRow.text.trim();
            if (val)
                runHelper(['set-save-dir', val], () => refresh());
        });
        gCfg.add(dirRow);

        let syncing = false;
        const autoRow = new Adw.SwitchRow({
            title: 'Aceitar arquivos automaticamente',
            subtitle: 'Salva arquivos recebidos de outros PCs Fedora sem precisar confirmar',
        });
        autoRow.connect('notify::active', () => {
            if (syncing)
                return;
            runHelper(['set-auto-accept', autoRow.active ? 'true' : 'false'], () => refresh());
        });
        gCfg.add(autoRow);

        const gNaut = newGroup(page, 'Integração com o Arquivos (Nautilus)',
            'Permite clicar com o botão direito em qualquer arquivo ou pasta e enviar diretamente para o outro Fedora.');

        const nautRow = new Adw.ActionRow({
            title: 'Menu "Enviar para" no Nautilus',
            subtitle: 'Verificando…',
        });
        const nautBtn = new Gtk.Button({
            label: 'Reinstalar',
            valign: Gtk.Align.CENTER,
        });
        nautBtn.connect('clicked', () => {
            runHelper(['install-nautilus'], () => refresh());
        });
        nautRow.add_suffix(nautBtn);
        gNaut.add(nautRow);

        const scriptsRow = new Adw.SwitchRow({
            title: 'Scripts dinâmicos do Nautilus (Scripts → Enviar para)',
            subtitle: 'Funciona nativamente sem pacotes extras e lista os PCs detectados',
        });
        scriptsRow.connect('notify::active', () => {
            if (syncing)
                return;
            runHelper(['set-nautilus-scripts', scriptsRow.active ? 'true' : 'false'], () => refresh());
        });
        gNaut.add(scriptsRow);

        const refresh = () => {
            runHelper(['status'], (ok, out) => {
                if (!ok)
                    return;
                try {
                    lastStatus = JSON.parse(out || '{}');
                } catch (_e) {
                    return;
                }
                syncing = true;
                try {
                    const running = Boolean(lastStatus.running);
                    const ips = (lastStatus.local_ips ?? []).join(', ') || 'sem IP LAN';
                    const peersN = (lastStatus.peers ?? []).length;
                    statusRow.subtitle = running
                        ? `Ativo na porta ${lastStatus.port} (${ips}) · ${peersN} PC(s) detectado(s)`
                        : 'Parado';
                    toggleBtn.label = running ? 'Parar' : 'Ativar';
                    if (running) {
                        toggleBtn.remove_css_class('suggested-action');
                        toggleBtn.add_css_class('destructive-action');
                    } else {
                        toggleBtn.remove_css_class('destructive-action');
                        toggleBtn.add_css_class('suggested-action');
                    }
                    if (lastStatus.device_name && !nameRow.has_focus)
                        nameRow.text = lastStatus.device_name;
                    if (lastStatus.save_dir && !dirRow.has_focus)
                        dirRow.text = lastStatus.save_dir;
                    autoRow.active = Boolean(lastStatus.auto_accept);
                    scriptsRow.active = Boolean(lastStatus.nautilus_scripts);
                    nautRow.subtitle = lastStatus.nautilus_python
                        ? 'Extensão nautilus-python ativa (menu direto no clique direito) + Scripts'
                        : 'Scripts nativos ativos (Clique direito → Scripts → Enviar para). Instale nautilus-python para menu direto.';
                } finally {
                    syncing = false;
                }
            });
        };
        refresh();
    }

    _buildGdrive(page, settings) {
        const helperPath = this.dir.get_child('lib').get_child('shelldeck_gdrive.py').get_path();
        const defaultFolder = GLib.build_filenamev([GLib.get_home_dir(), 'Google Drive']);
        let busy = false;
        let activeProc = null;
        let activeCmd = null;
        let lastStatus = {};

        const runHelper = (args, onDone = null) => {
            if (busy && args[0] !== 'status')
                return;
            if (args[0] !== 'status')
                busy = true;
            try {
                const proc = Gio.Subprocess.new(
                    ['python3', helperPath, ...args],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
                if (args[0] !== 'status') {
                    activeProc = proc;
                    activeCmd = args[0] || null;
                }
                proc.communicate_utf8_async(null, null, (p, res) => {
                    if (activeProc === p) {
                        activeProc = null;
                        activeCmd = null;
                    }
                    if (args[0] !== 'status')
                        busy = false;
                    let ok = false, out = '', err = '';
                    try {
                        [, out, err] = p.communicate_utf8_finish(res);
                        ok = p.get_successful();
                    } catch (e) {
                        err = e.message;
                    }
                    onDone?.(ok, (out || '').trim(), (err || '').trim());
                });
            } catch (e) {
                if (args[0] !== 'status')
                    busy = false;
                onDone?.(false, '', e.message);
            }
        };

        const gConn = newGroup(page, 'Google Drive',
            'Sincroniza uma pasta local nos dois sentidos com o Google Drive usando rclone bisync + serviço systemd de usuário, com pastas sob demanda (Offline ou Apenas online).');
        this._window?.connect('close-request', () => {
            if (activeProc && (activeCmd === 'setup' || activeCmd === 'reconnect')) {
                try { activeProc.send_signal(15); } catch (_e) {}
            }
            activeProc = null;
            activeCmd = null;
            return false;
        });

        const statusRow = new Adw.ActionRow({
            title: 'Status da sincronização',
            subtitle: 'Verificando…',
        });
        const statusIco = new Gtk.Image({icon_name: 'folder-remote-symbolic', pixel_size: 20});
        statusRow.add_prefix(statusIco);
        const refreshBtn = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Atualizar status',
        });
        refreshBtn.add_css_class('flat');
        statusRow.add_suffix(refreshBtn);
        gConn.add(statusRow);

        const rcloneRow = new Adw.ActionRow({
            title: 'Instale o rclone para usar o Google Drive',
            subtitle: 'No Fedora: sudo dnf install rclone',
            visible: false,
        });
        const copyCmdBtn = new Gtk.Button({label: 'Copiar comando', valign: Gtk.Align.CENTER});
        copyCmdBtn.add_css_class('suggested-action');
        copyCmdBtn.connect('clicked', () => {
            this._window.get_display().get_clipboard().set('sudo dnf install rclone');
            copyCmdBtn.label = 'Copiado!';
        });
        rcloneRow.add_suffix(copyCmdBtn);
        gConn.add(rcloneRow);

        const actionsRow = new Adw.PreferencesRow({activatable: false, selectable: false});
        const actBox = new Gtk.Box({
            spacing: 8,
            margin_top: 10,
            margin_bottom: 10,
            margin_start: 12,
            margin_end: 12,
            halign: Gtk.Align.FILL,
            hexpand: true,
        });
        const connectBtn = new Gtk.Button({label: 'Conectar Google Drive', hexpand: true});
        connectBtn.add_css_class('suggested-action');
        const syncBtn = new Gtk.Button({label: 'Sincronizar agora', hexpand: true});
        syncBtn.add_css_class('suggested-action');
        const reconnectBtn = new Gtk.Button({label: 'Reconectar conta', hexpand: true});
        const openFolderBtn = new Gtk.Button({label: 'Abrir pasta', hexpand: true});
        const openWebBtn = new Gtk.Button({label: 'Web', hexpand: true});
        const disconnectBtn = new Gtk.Button({label: 'Desconectar'});
        disconnectBtn.add_css_class('destructive-action');
        for (const b of [connectBtn, syncBtn, reconnectBtn, openFolderBtn, openWebBtn, disconnectBtn])
            actBox.append(b);
        actionsRow.set_child(actBox);
        gConn.add(actionsRow);

        // Grupo de configuração local
        const gCfg = newGroup(page, 'Pasta local e opções',
            'Google Docs, Sheets e Slides chegam como arquivos .link.html leves que abrem direto no navegador.');

        const curFolder = settings.get_string('gdrive-folder') || defaultFolder;
        const folderRow = new Adw.ActionRow({
            title: 'Pasta local do Google Drive',
            subtitle: escMarkup(curFolder),
        });
        const pickFolderBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        pickFolderBtn.connect('clicked', () => {
            const dlg = new Gtk.FileDialog({title: 'Escolher pasta local do Google Drive'});
            dlg.select_folder(this._window, null, (d, res) => {
                try {
                    const f = d.select_folder_finish(res);
                    const path = f?.get_path();
                    if (!path) return;
                    settings.set_string('gdrive-folder', path);
                    folderRow.subtitle = escMarkup(path);
                    runHelper(['set-folder', path], () => refresh());
                } catch (_e) {}
            });
        });
        folderRow.add_suffix(pickFolderBtn);
        gCfg.add(folderRow);

        const nautilusRow = new Adw.SwitchRow({
            title: 'Mostrar na barra lateral do Arquivos (Nautilus)',
            subtitle: 'Fixa o Google Drive na sidebar com ícone simbólico próprio',
        });
        let syncingPin = false;
        nautilusRow.connect('notify::active', () => {
            if (syncingPin)
                return;
            runHelper([nautilusRow.active ? 'nautilus-pin' : 'nautilus-unpin'], () => refresh());
        });
        gCfg.add(nautilusRow);

        const remoteRow = new Adw.EntryRow({
            title: 'Nome do remote rclone',
            text: settings.get_string('gdrive-remote') || 'gdrive',
            show_apply_button: true,
        });
        remoteRow.connect('apply', () => {
            const val = remoteRow.text.trim().replace(/:+$/, '') || 'gdrive';
            settings.set_string('gdrive-remote', val);
            runHelper(['set-remote', val], () => refresh());
        });
        gCfg.add(remoteRow);

        const pollRow = spinRow(settings, 'gdrive-poll-seconds', 'Intervalo de verificação (segundos)',
            'Alterações locais são enviadas quase na hora; este intervalo verifica mudanças feitas na nuvem', 30, 3600);
        settings.connect('changed::gdrive-poll-seconds', () => {
            runHelper(['set-poll', String(settings.get_int('gdrive-poll-seconds'))]);
        });
        gCfg.add(pollRow);

        const logRow = new Adw.ActionRow({
            title: 'Log de sincronização',
            subtitle: '~/.cache/shelldeck/gdrive/sync.log',
        });
        const openLogBtn = new Gtk.Button({label: 'Abrir log', valign: Gtk.Align.CENTER});
        openLogBtn.connect('clicked', () => {
            const lp = lastStatus.log_path || GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'gdrive', 'sync.log']);
            if (GLib.file_test(lp, GLib.FileTest.EXISTS)) {
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(lp).get_uri(), null); } catch (_e) {}
            }
        });
        logRow.add_suffix(openLogBtn);
        gCfg.add(logRow);

        // Grupo de pastas sob demanda (Offline / Apenas online)
        const gFolders = newGroup(page, 'Pastas sob demanda (Offline × Apenas online)',
            'Pastas "Apenas online" ficam como pastas vazias locais sem ocupar disco. "Apenas online" sempre envia e valida alterações antes de liberar espaço.');
        let folderRows = [];
        const clearFolderRows = () => {
            for (const r of folderRows)
                gFolders.remove(r);
            folderRows = [];
        };

        const renderStatus = st => {
            lastStatus = st || {};
            const hasRc = Boolean(st.rclone_installed);
            const connected = hasRc && Boolean(st.remote_configured);
            const needsReauth = connected && Boolean(st.auth_expired);
            rcloneRow.visible = !hasRc;
            connectBtn.visible = hasRc && !connected;
            syncBtn.visible = connected;
            reconnectBtn.visible = connected;
            if (needsReauth) {
                reconnectBtn.add_css_class('suggested-action');
                syncBtn.remove_css_class('suggested-action');
            } else {
                reconnectBtn.remove_css_class('suggested-action');
                syncBtn.add_css_class('suggested-action');
            }
            disconnectBtn.visible = connected && Boolean(st.daemon_running);

            if (st.folder)
                folderRow.subtitle = escMarkup(st.folder);
            syncingPin = true;
            nautilusRow.active = Boolean(st.nautilus_pinned);
            syncingPin = false;

            if (!hasRc) {
                statusIco.icon_name = 'dialog-warning-symbolic';
                statusRow.subtitle = 'rclone não encontrado no sistema';
            } else if (!connected) {
                statusIco.icon_name = 'folder-remote-symbolic';
                statusRow.subtitle = st.message || 'Não conectado — clique em "Conectar Google Drive"';
            } else if (st.state === 'syncing') {
                statusIco.icon_name = 'emblem-synchronizing-symbolic';
                statusRow.subtitle = st.message || 'Sincronizando…';
            } else if (st.state === 'error' || st.state === 'offline') {
                statusIco.icon_name = st.state === 'offline' ? 'network-offline-symbolic' : 'dialog-warning-symbolic';
                statusRow.subtitle = escMarkup(st.message || (st.state === 'offline' ? 'Sem conexão' : 'Erro na sincronização'));
            } else {
                statusIco.icon_name = 'folder-remote-symbolic';
                const ts = st.last_sync ? new Date(st.last_sync * 1000).toLocaleTimeString() : null;
                statusRow.subtitle = st.daemon_running
                    ? (ts ? `Serviço ativo · última sincronização às ${ts}` : 'Serviço ativo')
                    : 'Serviço parado (clique em Conectar ou Sincronizar)';
            }

            clearFolderRows();
            const kept = st.kept ?? [];
            const online = st.online_only ?? [];
            const downloading = new Set(st.downloading ?? []);
            const all = [
                ...kept.map(rel => ({rel, mode: downloading.has(rel) ? 'downloading' : 'kept'})),
                ...online.map(rel => ({rel, mode: 'online'})),
            ].sort((a, b) => a.rel.localeCompare(b.rel));

            if (!all.length) {
                const empty = new Adw.ActionRow({
                    title: connected ? 'Nenhuma subpasta listada ainda' : 'Conecte sua conta para listar as pastas do Drive',
                    subtitle: connected ? 'Clique em "Sincronizar agora" para carregar a lista de pastas' : '',
                });
                gFolders.add(empty);
                folderRows.push(empty);
                return;
            }

            for (const item of all) {
                const row = new Adw.ActionRow({
                    title: escMarkup(item.rel),
                    subtitle: item.mode === 'online'
                        ? 'Apenas online (sem ocupar espaço local)'
                        : (item.mode === 'downloading' ? 'Baixando para este computador…' : 'Mantida offline neste computador'),
                });
                row.add_prefix(new Gtk.Image({
                    icon_name: item.mode === 'online' ? 'folder-remote-symbolic' : 'folder-symbolic',
                    pixel_size: 18,
                }));

                const box = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
                const toggleBtn = new Gtk.Button({
                    label: item.mode === 'online' ? 'Manter offline' : 'Apenas online',
                });
                if (item.mode === 'online')
                    toggleBtn.add_css_class('suggested-action');
                toggleBtn.connect('clicked', () => {
                    const cmd = item.mode === 'online' ? 'keep' : 'online-only';
                    statusRow.subtitle = cmd === 'keep'
                        ? `Baixando "${item.rel}"…`
                        : `Enviando e liberando espaço de "${item.rel}"…`;
                    runHelper([cmd, item.rel], (ok, _out, err) => {
                        if (!ok && err)
                            statusRow.subtitle = escMarkup(err.replace(/^shelldeck-gdrive:\s*/, ''));
                        refresh();
                    });
                });

                const webBtn = new Gtk.Button({
                    icon_name: 'web-browser-symbolic',
                    tooltip_text: 'Abrir no Google Drive (Web)',
                });
                webBtn.add_css_class('flat');
                webBtn.connect('clicked', () => runHelper(['open', item.rel]));

                const shareBtn = new Gtk.Button({
                    icon_name: 'emblem-shared-symbolic',
                    tooltip_text: 'Copiar link compartilhável',
                });
                shareBtn.add_css_class('flat');
                shareBtn.connect('clicked', () => {
                    runHelper(['share', item.rel], (ok, out, err) => {
                        if (ok && out) {
                            this._window.get_display().get_clipboard().set(out);
                            statusRow.subtitle = `Link copiado: ${escMarkup(out)}`;
                        } else if (err) {
                            statusRow.subtitle = escMarkup(err.replace(/^shelldeck-gdrive:\s*/, ''));
                        }
                    });
                });

                box.append(toggleBtn);
                box.append(webBtn);
                box.append(shareBtn);
                row.add_suffix(box);
                gFolders.add(row);
                folderRows.push(row);
            }
        };

        const refresh = () => {
            runHelper(['status'], (ok, out) => {
                if (!ok) return;
                try { renderStatus(JSON.parse(out || '{}')); } catch (_e) {}
            });
        };

        refreshBtn.connect('clicked', refresh);
        connectBtn.connect('clicked', () => {
            statusRow.subtitle = 'Aguardando login do Google no navegador…';
            runHelper(['setup'], (ok, _out, err) => {
                if (!ok && err)
                    statusRow.subtitle = escMarkup(err.replace(/^shelldeck-gdrive:\s*/, ''));
                refresh();
            });
        });
        syncBtn.connect('clicked', () => {
            statusRow.subtitle = 'Sincronizando…';
            runHelper(['sync'], (ok, _out, err) => {
                if (!ok && err)
                    statusRow.subtitle = escMarkup(err.replace(/^shelldeck-gdrive:\s*/, ''));
                refresh();
            });
        });
        reconnectBtn.connect('clicked', () => {
            statusRow.subtitle = 'Aguardando novo login do Google no navegador…';
            runHelper(['reconnect'], (ok, _out, err) => {
                if (!ok && err)
                    statusRow.subtitle = escMarkup(err.replace(/^shelldeck-gdrive:\s*/, ''));
                refresh();
            });
        });
        openFolderBtn.connect('clicked', () => {
            const folder = lastStatus.folder || settings.get_string('gdrive-folder') || defaultFolder;
            try { GLib.mkdir_with_parents(folder, 0o755); } catch (_e) {}
            try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(folder).get_uri(), null); } catch (_e) {}
        });
        openWebBtn.connect('clicked', () => {
            try { Gio.AppInfo.launch_default_for_uri('https://drive.google.com/drive/my-drive', null); } catch (_e) {}
        });
        disconnectBtn.connect('clicked', () => {
            statusRow.subtitle = 'Desconectando serviço…';
            runHelper(['disconnect'], () => refresh());
        });

        refresh();
    }

    /**
     * Grupo padrão no topo da página de cada applet: ativa/desativa na barra superior
     * e controla o modo dinâmico (ocultar quando inativo).
     */
    _appletPresenceGroup(page, settings, id, desc) {
        const g = newGroup(page, 'Na barra superior', desc);
        const onBar = new Adw.SwitchRow({
            title: 'Exibir este applet na barra superior',
            active: settings.get_strv('applets').includes(id),
        });
        let syncing = false;
        onBar.connect('notify::active', () => {
            if (syncing) return;
            const cur = settings.get_strv('applets');
            const next = onBar.active
                ? (cur.includes(id) ? cur : [...cur, id])
                : cur.filter(x => x !== id);
            settings.set_strv('applets', next);
        });
        const sigBar = settings.connect('changed::applets', () => {
            syncing = true;
            onBar.active = settings.get_strv('applets').includes(id);
            syncing = false;
        });
        g.add(onBar);

        const dynRow = new Adw.SwitchRow({
            title: 'Modo dinâmico (ocultar quando inativo)',
            subtitle: 'Fica recolhido na pílula dinâmica e só aparece quando há atividade',
            active: settings.get_strv('dynamic-applets').includes(id),
        });
        let syncingDyn = false;
        dynRow.connect('notify::active', () => {
            if (syncingDyn) return;
            const cur = settings.get_strv('dynamic-applets');
            const next = dynRow.active
                ? (cur.includes(id) ? cur : [...cur, id])
                : cur.filter(x => x !== id);
            settings.set_strv('dynamic-applets', next);
        });
        const sigDyn = settings.connect('changed::dynamic-applets', () => {
            syncingDyn = true;
            dynRow.active = settings.get_strv('dynamic-applets').includes(id);
            syncingDyn = false;
        });
        g.add(dynRow);

        this._window?.connect('close-request', () => {
            try { settings.disconnect(sigBar); } catch (_e) {}
            try { settings.disconnect(sigDyn); } catch (_e) {}
            return false;
        });
        return g;
    }

    /**
     * Submenu "Applets": TODOS os applets em ordem alfabética (pt-BR), cada um com sua
     * própria página de configurações (e controle de exibição na barra).
     */
    _buildAllAppletsSubmenu(shell, settings, emb) {
        const entries = [
            {
                id: 'agenda', title: 'Agenda', icon: 'x-office-calendar-symbolic',
                desc: 'Ícone de calendário com os compromissos da semana e avisos urgentes.',
                build: p => this._buildAgenda(p, settings),
            },
            {
                id: 'clipboard', title: 'Área de transferência', icon: 'edit-paste-symbolic',
                desc: 'Histórico nativo de textos, links, cores e imagens com atalho global.',
                build: p => {
                    const g = newGroup(p, 'Opções da Área de transferência');
                    g.add(spinRow(settings, 'clipboard-max-items', 'Máximo de itens salvos no histórico', '', 10, 500));
                    g.add(shortcutRow(settings, 'clipboard-shortcut', 'Atalho para abrir o histórico', '', [
                        ['Super+V', '<Super>v'], ['Ctrl+Alt+V', '<Control><Alt>v'],
                    ]));
                    g.add(switchRow(settings, 'clipboard-smart-actions-enabled', 'Ações rápidas inteligentes por item',
                        'JSON, HEX ↔ RGB, limpar rastreadores de URL, Drop Shelf e Gemini'));
                },
            },
            {
                id: 'tray', title: 'Bandeja (Tray)', icon: 'view-more-horizontal-symbolic',
                desc: 'Agrupa ícones da bandeja de aplicativos em um botão recolhível.',
                build: p => this._buildBandeja(p, settings),
            },
            {
                id: 'taskbar', title: 'Barra de tarefas', icon: 'focus-windows-symbolic',
                desc: 'Apps abertos agrupados por área de trabalho; arraste ícones para mover janelas.',
                build: p => {
                    const g = newGroup(p, 'Aparência da Barra de tarefas',
                        'Nome e ícone simbólico de cada área ficam em Overview & Workspaces (ou botão direito na cápsula).');
                    g.add(comboRow(settings, 'taskbar-style', 'Como separar as áreas de trabalho', [
                        ['capsulas', 'Cápsulas numeradas'], ['separador', 'Linha fina entre os grupos'], ['pontos', 'Pontos']]));
                },
            },
            {
                id: 'bluetooth', title: 'Bluetooth', icon: 'bluetooth-active-symbolic',
                desc: 'Dispositivos Bluetooth pareados/conectados e bateria de periféricos sem fio.',
            },
            {
                id: 'casa', title: 'Casa (Home Assistant)', icon: 'user-home-symbolic',
                desc: 'Luzes, tomadas, clima, câmeras e cenas do Home Assistant direto na barra.',
                build: p => this._buildCasa(p, settings),
            },
            {
                id: 'clima', title: 'Clima', icon: 'weather-few-clouds-symbolic',
                desc: 'Temperatura atual na barra e previsão de 5 dias (Open-Meteo).',
                build: p => this._buildClima(p, settings),
            },
            {
                id: 'containers', title: 'Containers e serviços', icon: 'application-x-executable-symbolic',
                desc: 'Containers Podman/Docker e serviços systemd favoritos com ligar/parar.',
                build: p => {
                    const g = newGroup(p, 'Serviços systemd favoritos',
                        'Separe por vírgula; use "user:" antes de serviços do usuário (ex.: postgresql, user:syncthing).');
                    const row = new Adw.EntryRow({
                        title: 'Serviços systemd favoritos',
                        text: settings.get_strv('containers-services').join(', '),
                        show_apply_button: true,
                    });
                    row.connect('apply', () => {
                        const list = row.text.split(',').map(s => s.trim()).filter(Boolean);
                        settings.set_strv('containers-services', list);
                    });
                    g.add(row);
                },
            },
            {
                id: 'discos', title: 'Discos e USB', icon: 'drive-removable-media-symbolic',
                desc: 'Pendrives, HDs externos, montagens de rede com ejeção em 1 clique e espaço livre.',
            },
            {
                id: 'downloads', title: 'Downloads', icon: 'folder-download-symbolic',
                desc: 'Arquivos em andamento e recentes da pasta Downloads, com aviso ao concluir.',
                build: p => {
                    const g = newGroup(p, 'Notificações de Downloads');
                    g.add(switchRow(settings, 'downloads-notify', 'Avisar quando um download terminar'));
                },
            },
            {
                id: 'galaxy', title: 'Ecossistema Mobile', icon: 'starred-symbolic',
                desc: 'Hub unificado para Pixel / Galaxy, Buds e Watch (configurações detalhadas na seção Ecossistema).',
            },
            {
                id: 'mail', title: 'E-mail', icon: 'mail-unread-symbolic',
                desc: 'Mensagens não lidas no topo e lidas abaixo, das Contas Online do GNOME.',
                build: p => this._buildEmail(p, settings),
            },
            {
                id: 'power', title: 'Energia e Bateria', icon: 'battery-good-symbolic',
                desc: 'Bateria do notebook ou dos periféricos (em desktop), modo de energia, brilho, saúde e tela/teclado.',
            },
            {
                id: 'gemini', title: 'Gemini (IA)', icon: 'starred-symbolic',
                desc: 'Assistente de IA na barra conectado à sua conta Google (Gemini CLI) ou chave API.',
                build: p => this._buildGemini(p, settings),
            },
            {
                id: 'gdrive', title: 'Google Drive', icon: 'folder-remote-symbolic',
                desc: 'Sincronização bidirecional via rclone com pastas sob demanda (offline / apenas online).',
                build: p => this._buildGdrive(p, settings),
            },
            {
                id: 'landrop', title: 'Transferência LAN', icon: 'send-to-symbolic',
                desc: 'Envie qualquer arquivo ou pasta entre computadores Fedora na rede local, direto da barra ou pelo botão direito no Nautilus.',
                build: p => this._buildLanDrop(p, settings),
            },
            {
                id: 'flow', title: 'Flow (Teclado & Mouse)', icon: 'input-mouse-symbolic',
                desc: 'Arraste o cursor para a borda e controle outro Fedora com ShellDeck como se fosse um segundo monitor (KVM Rede padrão ou Logitech MX Easy-Switch).',
                build: p => this._buildFlow(p, settings),
            },
            {
                id: 'iptv', title: 'IPTV & Player PiP', icon: 'tv-symbolic',
                desc: 'Listas .m3u/.m3u8, logos personalizados, favoritos e player flutuante PiP.',
            },
            {
                id: 'logo', title: 'Logo / Menu', icon: 'start-here-symbolic',
                desc: 'Menu do sistema com atalhos rápidos e verificador automático de atualizações.',
                build: p => {
                    const gLogo = newGroup(p, 'Aparência do Logo');
                    const titleRow = new Adw.EntryRow({
                        title: 'Nome mostrado no menu (vazio = automático)',
                        text: settings.get_string('logo-title'),
                        show_apply_button: true,
                    });
                    titleRow.connect('apply', () => settings.set_string('logo-title', titleRow.text.trim()));
                    gLogo.add(titleRow);
                    gLogo.add(spinRow(settings, 'logo-icon-size', 'Tamanho do logo na barra (px)', '', 14, 40));

                    const gUpd = newGroup(p, 'Atualizações do sistema');
                    gUpd.add(switchRow(settings, 'update-auto', 'Verificar automaticamente',
                        'O logo pulsa quando há atualização disponível'));
                    gUpd.add(spinRow(settings, 'update-interval-hours', 'Intervalo da verificação (horas)', '', 1, 72));
                    gUpd.add(switchRow(settings, 'update-notify', 'Avisar quando houver atualização nova'));
                },
            },
            {
                id: 'media', title: 'Mídia', icon: 'audio-x-generic-symbolic',
                desc: 'Controles do player de música/vídeo (Spotify, navegador…) com título e capa.',
            },
            {
                id: 'monitor', title: 'Monitor do sistema', icon: 'utilities-system-monitor-symbolic',
                desc: 'CPU, memória, temperatura (AMD/Intel) e processos mais pesados.',
                build: p => {
                    const g = newGroup(p, 'Temperatura e alertas');
                    g.add(switchRow(settings, 'monitor-show-temp', 'Temperatura na barra',
                        'Mostra a temperatura da CPU ao lado do percentual'));
                    g.add(spinRow(settings, 'monitor-temp-alert', 'Alerta de temperatura (°C)',
                        'Avisa quando a CPU passar disso (0 = desligado)', 0, 120));
                },
            },
            {
                id: 'monitores', title: 'Monitores & Ultrawide', icon: 'video-display-symbolic',
                desc: 'Brilho/contraste DDC/CI, HDMI/DP, Hz, Modo Mesa e layouts Ultrawide 21:9.',
                build: p => {
                    const g = newGroup(p, 'Modo Mesa');
                    g.add(switchRow(settings, 'monitores-desk-mode', 'Modo Mesa ativo',
                        'Mantém o monitor externo principal otimizado para trabalho em mesa'));
                },
            },
            {
                id: 'notas', title: 'Notas rápidas', icon: 'document-edit-symbolic',
                desc: 'Bloco de notas rápido na barra com salvamento automático e sincronização na nuvem.',
            },
            {
                id: 'notifications', title: 'Notificações (Sino)', icon: 'preferences-system-notifications-symbolic',
                desc: 'Não perturbe e lista de notificações no ícone de sino.',
                build: p => {
                    const g = newGroup(p, 'Notificações');
                    g.add(switchRow(settings, 'notifications-in-bell', 'Mover notificações do calendário para o sino',
                        'Deixa o calendário focado na agenda e concentra alertas no applet de Notificações'));
                },
            },
            {
                id: 'pomodoro', title: 'Pomodoro & Relógio', icon: 'alarm-symbolic',
                desc: 'Timer de foco na barra com Não perturbe automático e fuso horário de cidades.',
                build: p => {
                    const g = newGroup(p, 'Foco');
                    g.add(switchRow(settings, 'pomodoro-dnd', 'Ativar Não Perturbe automaticamente durante o Pomodoro'));
                },
            },
            {
                id: 'devports', title: 'Portas Locais (Dev)', icon: 'utilities-terminal-symbolic',
                desc: 'Detecta servidores locais (3000, 5173, 8000, 5432…) para abrir, copiar URL ou encerrar PID.',
            },
            {
                id: 'rede', title: 'Rede (Velocidade)', icon: 'network-transmit-receive-symbolic',
                desc: 'Velocidade de download/upload ao vivo, IP local/público e atalho de VPN.',
            },
            {
                id: 'reuniao', title: 'Reunião (Teams & Meet)', icon: 'audio-input-microphone-symbolic',
                desc: 'Atalhos para silenciar microfone/câmera e Espelho Rápido (Hand Mirror) de webcam.',
            },
            {
                id: 'session', title: 'Sessão / Desligar', icon: 'system-shutdown-symbolic',
                desc: 'Bloquear, suspender, reiniciar, desligar, sair e restauração de janelas.',
                build: p => {
                    const g = newGroup(p, 'Restauração de sessão');
                    g.add(switchRow(settings, 'session-restore-enabled', 'Ativar restauração de janelas ao entrar na sessão'));
                },
            },
            {
                id: 'sound', title: 'Som', icon: 'audio-volume-high-symbolic',
                desc: 'Controle de volume, microfone, dispositivos de saída/entrada e mixer por aplicativo.',
            },
            {
                id: 'tarefas', title: 'Tarefas (To-Do)', icon: 'checkbox-checked-symbolic',
                desc: 'Lista de tarefas em Markdown com contador na barra e sincronização pela pasta das Notas.',
            },
            {
                id: 'vpndns', title: 'VPN e DNS', icon: 'network-vpn-symbolic',
                desc: 'Estado de cada VPN ativa (interface, IP, gateway) e servidores DNS em uso.',
            },
            {
                id: 'whatsapp', title: 'WhatsApp', icon: 'mail-unread-symbolic',
                desc: 'Mensagens novas lidas das notificações do app e atalho rápido para abrir.',
            },
            {
                id: 'wifi', title: 'Wi-Fi e Rede', icon: 'network-wireless-symbolic',
                desc: 'Redes Wi-Fi disponíveis, conexão cabeada e alternância rápida de VPN.',
            },
        ];

        if (emb['music-pill']) {
            entries.push({
                id: 'music-pill',
                title: 'Music Pill',
                embeddedPage: emb['music-pill'],
            });
        }

        // Garante ordem alfabética rigorosa (pt-BR) para todos os applets
        entries.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));

        for (const item of entries) {
            if (item.embeddedPage) {
                shell.addAppletPage(item.embeddedPage);
                continue;
            }
            const p = new Adw.PreferencesPage({
                title: item.title,
                icon_name: item.icon || 'view-grid-symbolic',
            });
            this._appletPresenceGroup(p, settings, item.id, item.desc || '');
            item.build?.(p);
            shell.addAppletPage(p);
        }
    }
}
