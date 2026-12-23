import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Goa from 'gi://Goa?version=1.0';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {loadMetadata} from './lib/embedded.js';
import {getJson} from './lib/http.js';
import {HaClient, loadConfig, loadUrl, saveConfig} from './lib/casa/ha.js';

const APPLETS = [
    ['logo', 'Menu do logo (sistema e atualizações)', 'Logo do Fedora com atalhos e atualização do sistema; pulsa quando há atualização'],
    ['monitor', 'Monitor do sistema', 'CPU, memória, temperatura e processos mais pesados'],
    ['taskbar', 'Barra de tarefas por área de trabalho', 'Apps abertos agrupados por área de trabalho; arraste um ícone para mover a janela de área'],
    ['vpndns', 'VPN e DNS', 'Estado de cada VPN (interface, IP, gateway) e os servidores DNS em uso'],
    ['monitores', 'Monitores externos e Ultrawide', 'Só aparece com monitor conectado: brilho, contraste, HDMI/DP (DDC/CI), Hz, Modo Mesa e layouts Ultrawide 21:9 + Modo Foco'],
    ['pomodoro', 'Pomodoro e relógio mundial', 'Timer de foco na barra com Não perturbe automático e fuso horário de cidades'],
    ['downloads', 'Downloads', 'Arquivos em andamento e recentes da pasta Downloads, com aviso ao concluir'],
    ['discos', 'Discos e montagens', 'Pendrives, HDs externos, montagens de rede com ejeção em 1 clique e espaço livre'],
    ['containers', 'Containers e serviços', 'Containers Podman/Docker e serviços systemd favoritos com ligar/parar'],
    ['celular', 'Celular e tablet (espelhar)', 'Espelha e controla dispositivos Android por USB ou Wi-Fi (scrcpy + adb)'],
    ['reuniao', 'Reunião (Teams e Meet)', 'Atalhos para silenciar o microfone e ligar/desligar a câmera'],
    ['agenda', 'Avisos da agenda', 'Ícone de calendário com os compromissos da semana; pulsa no aviso urgente até você dar "Ciente"'],
    ['clima', 'Clima', 'Temperatura na barra e previsão de 5 dias (Open-Meteo)'],
    ['rede', 'Rede e VPN', 'Velocidade ao vivo, IP local/público e liga/desliga de VPN'],
    ['whatsapp', 'WhatsApp', 'Mensagens novas (lidas das notificações do app) e atalho para abrir'],
    ['notas', 'Notas rápidas', 'Bloco de notas salvo automaticamente'],
    ['tarefas', 'Tarefas (To-Do)', 'Lista de tarefas em Markdown com contador na barra e sincronização pela pasta das Notas'],
    ['clipboard', 'Área de transferência', 'Histórico nativo (textos, links, cores e imagens) com Super+V, modo privado e KDE Connect/GSConnect'],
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
function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title, subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function comboRow(settings, key, title, options, subtitle = '') {
    const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(options.map(o => o[1]))});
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
            merged.add(new Adw.PreferencesGroup({title: `── ${page.title} ──`}));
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
    const group = new Adw.PreferencesGroup({title, description});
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
        const dockPage = newPage(host, 'Dock', 'view-app-grid-symbolic');
        const sidePanelPage = newPage(host, 'Painel Lateral', 'sidebar-show-right-symbolic');
        const desktopPage = newPage(host, 'Desktop', 'preferences-desktop-wallpaper-symbolic');
        if (emb['hotCornersEngine'])
            shell.addPage(emb['hotCornersEngine']);
        shell.section = 'Temas';
        const estilo = newPage(host, 'Estilo dos menus', 'applications-graphics-symbolic');
        const barra = newPage(host, 'Barra', 'preferences-desktop-appearance-symbolic');
        if (emb['blur-my-shell'])
            shell.addPage(emb['blur-my-shell']);
        const login = newPage(host, 'Tela de login', 'system-lock-screen-symbolic');
        shell.section = 'Applets';
        const bandeja = newPage(host, 'Bandeja', 'view-more-horizontal-symbolic');
        const agenda = newPage(host, 'Agenda', 'x-office-calendar-symbolic');
        const clima = newPage(host, 'Clima e rede', 'weather-few-clouds-symbolic');
        const casa = newPage(host, 'Casa', 'user-home-symbolic');
        const email = newPage(host, 'E-mail', 'mail-unread-symbolic');
        const sync = newPage(host, 'Sincronização', 'emblem-synchronizing-symbolic');
        const sistema = newPage(host, 'Sistema', 'computer-symbolic');

        this._buildGeral(geral, settings);
        this._buildDock(dockPage, settings);
        this._buildSidePanel(sidePanelPage, settings);
        this._buildDesktopWidgets(desktopPage, settings);
        this._buildEstilo(estilo, settings);
        this._buildBarra(barra, settings);
        this._buildLogin(login, settings);
        this._buildBandeja(bandeja, settings);
        this._buildAgenda(agenda, settings);
        this._buildClima(clima, settings);
        this._buildCasa(casa, settings);
        this._buildEmail(email, settings);
        this._buildSync(sync, settings);
        this._buildSistema(sistema, settings);
        shell.section = 'Applets';
        if (emb['music-pill'])
            shell.addPage(emb['music-pill']);
        window.set_default_size(1100, 700); // o Blur my Shell redimensiona a janela
        window.search_enabled = false;
        shell.selectFirst();
    }

    /**
     * Troca o conteúdo da janela por um painel dividido: menu lateral à
     * esquerda (agrupado por seção) e as páginas à direita.
     */
    _buildShell(window) {
        const stack = new Gtk.Stack({transition_type: Gtk.StackTransitionType.CROSSFADE, hexpand: true, vexpand: true});
        const title = new Adw.WindowTitle({title: '', subtitle: ''});
        const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
        list.add_css_class('navigation-sidebar');

        const sideHeader = new Adw.HeaderBar();
        sideHeader.set_title_widget(new Adw.WindowTitle({title: 'ShellDeck', subtitle: 'Configurações'}));
        const sideView = new Adw.ToolbarView();
        sideView.add_top_bar(sideHeader);
        sideView.set_content(new Gtk.ScrolledWindow({
            hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: list,
        }));

        const contentHeader = new Adw.HeaderBar();
        contentHeader.set_title_widget(title);
        const contentView = new Adw.ToolbarView();
        contentView.add_top_bar(contentHeader);
        contentView.set_content(stack);

        const split = new Adw.NavigationSplitView({
            min_sidebar_width: 210, max_sidebar_width: 280, sidebar_width_fraction: 0.26,
            sidebar: new Adw.NavigationPage({title: 'ShellDeck', child: sideView}),
            content: new Adw.NavigationPage({title: 'Configurações', child: contentView}),
        });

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
            },
            selectFirst: () => {
                if (rows[0])
                    list.select_row(rows[0]);
            },
        };

        list.connect('row-selected', (_l, row) => {
            if (!row)
                return;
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
            shell.selectFirst = () => {};
        }
        return shell;
    }

    // ---------------- Geral ----------------
    _buildGeral(page, settings) {
        const applets = newGroup(page, 'Ícones da barra',
            'Cada ícone é um applet com menu próprio. Arraste-os com o mouse na barra para reposicionar.');
        for (const [id, title, subtitle] of APPLETS) {
            const row = new Adw.SwitchRow({title, subtitle});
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
        comp.add(switchRow(settings, 'hide-quick-settings', 'Ocultar o menu padrão do GNOME',
            'Esconde o botão com o restante dos atalhos (modo noturno, avião…). ' +
            'Avisos de câmera, microfone e localização continuam aparecendo.'));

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

    // ---------------- Dock ----------------
    _buildDock(page, settings) {
        const g1 = newGroup(page, 'Dock nativa do ShellDeck',
            'Dock flutuante no padrão gnome-blur com Intellihide, barreira magnética suave e applets próprios.');
        g1.add(switchRow(settings, 'dock-enabled', 'Ativar Dock nativa',
            'Substitui a dock padrão do GNOME (inclusive no Overview e na Visão de Apps)'));
        g1.add(switchRow(settings, 'dock-intellihide', 'Ocultar automaticamente (Intellihide)',
            'Esconde a dock quando alguma janela encostar nela e revela ao encostar na borda inferior'));
        g1.add(spinRow(settings, 'dock-icon-size', 'Tamanho dos ícones (px)',
            'Tamanho dos ícones de aplicativos e botões da dock', 32, 64, 2));
        g1.add(spinRow(settings, 'dock-barrier-threshold', 'Força do efeito ímã na região da dock',
            'Segura levemente o mouse apenas na largura da dock antes de passar para o monitor de baixo (0 = desligado)', 0, 150, 5));

        const g2 = newGroup(page, 'Applets da Dock',
            'Escolha quais itens extras aparecem integrados na Dock.');
        g2.add(switchRow(settings, 'dock-show-apps', 'Botão de aplicativos',
            'Abre a grade de aplicativos do GNOME'));
        g2.add(switchRow(settings, 'dock-show-downloads', 'Stacks — Downloads',
            'Popover rápido com os arquivos mais recentes da pasta Downloads'));
        g2.add(switchRow(settings, 'dock-show-phone', 'Drop Zone do Celular',
            'Ao lado esquerdo da Lixeira: clique para espelhar ou arraste arquivos para enviar via Taildrop'));
        g2.add(switchRow(settings, 'dock-show-trash', 'Lixeira Inteligente',
            'Contador ao vivo, esvaziar no clique direito e arrastar arquivos para excluir'));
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
            ['celular',    'Celular e tablet',           'Acesso rápido ao menu de espelhamento e dispositivos'],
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
            ['celular',    'Celular e tablet',           'Espelhamento e dispositivos'],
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
        settings.connect('changed::desktop-widgets', () => {
            const cur = new Set(readList().map(it => it.id));
            for (const [id, row] of rows) {
                if (row.active !== cur.has(id))
                    row.active = cur.has(id);
            }
        });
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

        newGroup(page, 'Desfoque',
            'O estilo "GNOME com blur" usa o Blur my Shell, que faz parte do ShellDeck (liga e desliga em Geral → Recursos do ShellDeck). As demais opções do desfoque ' +
            '(barra, visão geral, janelas…) ficam em "Desfoque (Blur my Shell)".');
    }

    // ---------------- Barra ----------------
    _buildBarra(page, settings) {
        const fundo = newGroup(page, 'Fundo da barra',
            'Transparência e cor (une o Panel Color Matcher e o Transparent Top Bar).');
        fundo.add(comboRow(settings, 'bar-mode', 'Fundo', [['padrao', 'Padrão do GNOME'],
            ['transparente', 'Transparente'], ['cor', 'Cor do papel de parede / janela']]));
        fundo.add(switchRow(settings, 'bar-color-transparent-free', 'No modo "cor": transparente quando nenhuma janela encosta',
            'Livre = totalmente transparente; janela encostada = a barra pega a cor dela'));
        fundo.add(spinRow(settings, 'bar-opacity', 'Opacidade do fundo transparente (%)',
            '0 = totalmente transparente (vale quando nenhuma janela encosta)', 0, 100, 5));
        fundo.add(switchRow(settings, 'bar-solid-near-windows', 'Fundo sólido quando uma janela encosta na barra',
            'No modo transparente, volta ao normal com janela maximizada'));
        fundo.add(comboRow(settings, 'bar-text', 'Cor do texto e dos ícones',
            [['auto', 'Automático'], ['claro', 'Claro'], ['escuro', 'Escuro']]));
        fundo.add(switchRow(settings, 'bar-shadow', 'Sombra no texto e nos ícones'));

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
        settings.connect('changed::tray-known', () => this._fillTray(settings));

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
        const con = newGroup(page, 'Conexão com o Home Assistant',
            'O endereço e o token ficam só neste computador (~/.config/meny/casa.json, leitura restrita ao seu usuário). ' +
            'Crie o token em Home Assistant → seu perfil → Segurança → Tokens de acesso de longa duração.');
        const url = new Adw.EntryRow({title: 'Endereço (ex.: http://192.168.0.10:8123)', text: loadUrl()});
        const token = new Adw.PasswordEntryRow({title: 'Token de acesso'});
        if (loadConfig())
            token.text = loadConfig().token;
        const status = new Adw.ActionRow({title: 'Estado', subtitle: loadConfig() ? 'Configurado' : 'Não configurado'});
        const save = new Gtk.Button({label: 'Salvar e testar', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        status.add_suffix(save);
        con.add(url);
        con.add(token);
        con.add(status);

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
        const load = async () => {
            let ents;
            try {
                ents = await client.states();
            } catch (e) {
                status.subtitle = `Falhou: ${e.message}`;
                return;
            }
            status.subtitle = `Conectado · ${ents.length} entidades`;
            typeGroups.forEach(g => page.remove(g));
            typeGroups = [];
            allRows = [];
            const ordered = ents.filter(e => DOMAINS.includes(e.domain))
                .sort((a, b) => DOMAINS.indexOf(a.domain) - DOMAINS.indexOf(b.domain) || a.name.localeCompare(b.name));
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
            for (const e of ordered) {
                const row = new Adw.SwitchRow({title: e.name, subtitle: e.id});
                row.active = settings.get_strv('casa-cards').includes(e.id);
                row.connect('notify::active', () => {
                    const list = settings.get_strv('casa-cards').filter(x => x !== e.id);
                    if (row.active)
                        list.push(e.id);
                    setCards(list);
                    buildSelected(ents);
                });
                row._hay = `${e.name} ${e.id}`.toLowerCase();
                row._group = groupFor(e.domain);
                row._group.add(row);
                allRows.push(row);
            }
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

    // ---------------- Tela de login ----------------
    _buildLogin(page, settings) {
        const gdm = newGroup(page, 'Papel de parede',
            'Aplica o tema WhiteSur na tela de login do GNOME (GDM). O mesmo arquivo é o tema padrão do GNOME Shell, ' +
            'então a sessão também fica WhiteSur. Faz backup do original.');
        const wallG = gdm;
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
            subtitle: settings.get_string('gdm-wallpaper') || 'Padrão do tema (WhiteSur)'});
        const wallBtn = new Gtk.Button({label: 'Escolher…', valign: Gtk.Align.CENTER});
        wallBtn.connect('clicked', () => pick('Papel de parede', path => {
            settings.set_string('gdm-wallpaper', path);
            wallRow.subtitle = path;
        }));
        const wallClear = new Gtk.Button({icon_name: 'edit-clear-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'],
            tooltip_text: 'Usar o do tema'});
        wallClear.connect('clicked', () => {
            settings.set_string('gdm-wallpaper', '');
            wallRow.subtitle = 'Padrão do tema (WhiteSur)';
        });
        wallRow.add_suffix(wallClear);
        wallRow.add_suffix(wallBtn);
        gdm.add(wallRow);
        gdm.add(spinRow(settings, 'gdm-blur', 'Blur do papel de parede (0 = nenhum)',
            'Desfoca a imagem; valores de 8 a 20 ficam suaves', 0, 40));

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

        const runGdm = (script, args = []) => {
            try {
                const file = GLib.build_filenamev([this.path, 'tema', script]);
                Gio.Subprocess.new(['pkexec', 'bash', file, ...args], Gio.SubprocessFlags.NONE);
            } catch (e) {
                console.error(`[meny] tema de login: ${e.message}`);
            }
        };
        const actions = new Adw.ActionRow({title: 'Aplicar na tela de login'});
        const inst = new Gtk.Button({label: 'Aplicar', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        inst.connect('clicked', () => {
            const args = [];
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
            runGdm('instalar-tema-gdm.sh', args);
        });
        const rest = new Gtk.Button({label: 'Restaurar original', valign: Gtk.Align.CENTER});
        rest.connect('clicked', () => runGdm('desinstalar-tema-gdm.sh'));
        actions.add_suffix(rest);
        actions.add_suffix(inst);
        aplicar.add(actions);
    }

    // ---------------- Sistema ----------------
    _buildSistema(page, settings) {
        const caf = newGroup(page, 'Tela');
        caf.add(switchRow(settings, 'caffeine-always', 'Tela sempre ligada (Caffeine)',
            'Impede que a tela apague ou bloqueie por inatividade, enquanto o ShellDeck estiver ativo'));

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
            'Vale quando o applet "Barra de tarefas por área de trabalho" está ligado.');
        tb.add(comboRow(settings, 'taskbar-style', 'Como separar as áreas de trabalho', [
            ['capsulas', 'Cápsulas numeradas'], ['separador', 'Linha fina entre os grupos'], ['pontos', 'Pontos']]));

        // nome e ícone de cada área de trabalho (aparecem na cápsula da barra de tarefas)
        const wsg = newGroup(page, 'Nome e ícone de cada área de trabalho',
            'Em vez do número, a cápsula mostra um ícone fácil de reconhecer (casa, livro, maleta…). ' +
            'Se o Worksets estiver instalado, os nomes dele são usados como sugestão.');
        const wsCount = Math.max(3, new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'}).get_int('num-workspaces'));
        const ICONS = [['auto', 'Automático (pelo nome)'], ['numero', 'Número'], ['casa', 'Casa'], ['livro', 'Livro'],
            ['maleta', 'Maleta'], ['codigo', 'Código'], ['chat', 'Conversa'], ['musica', 'Música'], ['jogo', 'Jogo'],
            ['pessoa', 'Pessoa'], ['estrela', 'Estrela']];
        const readWs = () => { try { return JSON.parse(settings.get_string('taskbar-ws')); } catch (_e) { return {}; } };
        for (let i = 0; i < wsCount; i++) {
            const cur = readWs()[i] ?? {};
            const exp = new Adw.ExpanderRow({title: `Área de trabalho ${i + 1}`, subtitle: cur.name || ''});
            const name = new Adw.EntryRow({title: 'Nome (ex.: Trabalho)', text: cur.name ?? '', show_apply_button: true});
            const save = patch => {
                const all = readWs();
                all[i] = {...(all[i] ?? {}), ...patch};
                settings.set_string('taskbar-ws', JSON.stringify(all));
            };
            name.connect('apply', () => {
                save({name: name.text.trim()});
                exp.subtitle = name.text.trim();
            });
            const combo = new Adw.ComboRow({title: 'Ícone', model: Gtk.StringList.new(ICONS.map(o => o[1]))});
            combo.selected = Math.max(0, ICONS.findIndex(o => o[0] === (cur.icon ?? 'auto')));
            combo.connect('notify::selected', () => save({icon: ICONS[combo.selected][0]}));
            exp.add_row(name);
            exp.add_row(combo);
            wsg.add(exp);
        }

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
}
