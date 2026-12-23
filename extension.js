import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {AppletManager, registerApplet} from './lib/appletManager.js';
import {enableMenuBlur} from './lib/blur.js';
import {CalendarTweaks} from './lib/calendar.js';
import {EmbeddedExtensions} from './lib/embedded.js';
import {closeHttp} from './lib/http.js';

import {DesktopWidgetsController} from './lib/desktopWidgets.js';
import {ShellDeckDock} from './lib/dock.js';
import {SidePanelController} from './lib/sidePanel.js';

const REBUILD_KEYS = ['applets', 'drag-enabled', 'calendar-tweaks',
    'notifications-in-bell', 'embed-bms', 'embed-bti', 'embed-music-pill',
    'embed-hot-corners', 'side-panel-enabled', 'dock-enabled'];

export default class PainelTopoExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._enabled = true;

        this._settings.connectObject(
            ...REBUILD_KEYS.flatMap(k => [`changed::${k}`, () => this._scheduleRebuild()]),
            this);

        this._settings.connectObject('changed::visual-style',
            () => this._applyStyle(), this);
        this._applyStyle();

        // Evita o "pisca" dos ícones padrão e da dock padrão do GNOME no login
        this._qsContainer = Main.panel.statusArea.quickSettings?.container ?? null;
        this._qsContainer?.set_opacity(0);
        if (this._settings.get_boolean('dock-enabled') && Main.overview.dash) {
            Main.overview.dash.opacity = 0;
            Main.overview.dash.hide();
            Main.overview.dash.set_height(0);
        }

        this._whenPanelReady(() => this._start());
    }

    // Carrega styles/<estilo>.css por cima do tema (ou remove, no "padrao").
    _applyStyle() {
        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        if (this._styleFile) {
            theme.unload_stylesheet(this._styleFile);
            this._styleFile = null;
        }
        const name = this._settings?.get_string('visual-style');
        // desfoque real nos menus do Meny e no calendário
        this._syncBlur(name === 'gnome-blur');
        if (!name || name === 'padrao')
            return;
        const file = this.dir.get_child('styles').get_child(`${name}.css`);
        if (file.query_exists(null)) {
            theme.load_stylesheet(file);
            this._styleFile = file;
        }
    }

    // Liga o desfoque de popups do Blur my Shell (embutido ou o original) para o estilo blur.
    _setBmsPopupBlur(on) {
        try {
            const dir = this.dir.get_child('vendor').get_child('blur-my-shell').get_child('schemas');
            const src = Gio.SettingsSchemaSource.new_from_directory(dir.get_path(),
                Gio.SettingsSchemaSource.get_default(), false);
            const schema = src.lookup('org.gnome.shell.extensions.blur-my-shell.popup', false);
            const st = new Gio.Settings({settings_schema: schema, path: '/org/gnome/shell/extensions/blur-my-shell/popup/'});
            if (on) {
                if (!st.get_boolean('blur'))
                    this._settings.set_boolean('bms-popup-by-meny', true);
                st.set_boolean('blur', true);
            } else if (this._settings.get_boolean('bms-popup-by-meny')) {
                st.set_boolean('blur', false);
                this._settings.set_boolean('bms-popup-by-meny', false);
            }
        } catch (e) {
            console.error(`[meny] Blur my Shell: ${e.message}`);
        }
    }

    _syncBlur(on) {
        // com o Blur my Shell ativo (embutido ou original) ele desfoca menus, diálogos e banners;
        // sem ele, o Meny usa o próprio desfoque nos menus
        const bms = !!global.blur_my_shell;
        if (bms)
            this._setBmsPopupBlur(on);
        const own = on && !bms;
        enableMenuBlur(Main.panel.statusArea.dateMenu?.menu, own);
        for (const a of this._manager?.applets ?? []) {
            enableMenuBlur(a.menu, own);
            a.setBlur?.(own);
        }
    }

    // O menu rápido do GNOME monta seus indicadores de forma assíncrona.
    _whenPanelReady(callback, tries = 0) {
        const qs = Main.panel.statusArea.quickSettings;
        const ready = qs?._backgroundApps && Main.panel.statusArea.dateMenu?._eventsItem;
        if (ready) {
            callback();
            return;
        }
        if (tries > 100) {
            console.error('[meny] painel não ficou pronto');
            this._qsContainer?.set_opacity(255);
            return;
        }
        this._readyId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._readyId = 0;
            if (this._enabled)
                this._whenPanelReady(callback, tries + 1);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _start() {
        if (this._started || !this._enabled)
            return;
        this._started = true;
        const gen = (this._generation = (this._generation ?? 0) + 1);

        this._calendar = new CalendarTweaks(this._settings);
        this._manager = new AppletManager(this._settings, this._calendar,
            () => this.openPreferences(), this.dir);
        this._calendar.enable();

        // migrações únicas sem disparar rebuild durante o _start()
        this._migrating = true;
        try {
            // o ícone de avisos da Agenda substitui a contagem ao lado do relógio: liga uma vez, automaticamente
            if (!this._settings.get_boolean('agenda-migrada')) {
                this._settings.set_boolean('agenda-migrada', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('agenda'))
                    this._settings.set_strv('applets', [...cur, 'agenda']);
            }
            // ativa o novo applet nativo de área de transferência automaticamente uma vez (substitui o Copyous)
            if (!this._settings.get_boolean('clipboard-migrated')) {
                this._settings.set_boolean('clipboard-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('clipboard'))
                    this._settings.set_strv('applets', [...cur, 'clipboard']);
            }
            // ativa Monitores externos por padrão uma vez (fica oculto quando não há monitor externo)
            if (!this._settings.get_boolean('monitores-migrated')) {
                this._settings.set_boolean('monitores-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('monitores'))
                    this._settings.set_strv('applets', [...cur, 'monitores']);
            }
            // os applets "Tela e energia" e "Saúde da bateria" foram fundidos ao de Energia (bateria)
            {
                const cur = this._settings.get_strv('applets');
                if (cur.includes('tela') || cur.includes('bateria')) {
                    const next = cur.filter(a => a !== 'tela' && a !== 'bateria');
                    if (!next.includes('power'))
                        next.push('power');
                    this._settings.set_strv('applets', next);
                }
            }
        } finally {
            this._migrating = false;
        }

        // e-mail (carrega só se estiver habilitado)
        if (this._settings.get_strv('applets').includes('mail')) {
            try {
                const {MailApplet} = await import('./lib/mailApplet.js');
                if (!this._started || gen !== this._generation)
                    return;
                registerApplet('mail', ctx => new MailApplet(ctx, this));
            } catch (e) {
                console.error(`[meny] e-mail indisponível: ${e}\n${e.stack}`);
            }
        }
        // applets carregados sob demanda (só se estiverem na lista)
        // 'ultrawide' foi unificado dentro de 'monitores'
        let wanted = this._settings.get_strv('applets');
        if (wanted.includes('ultrawide')) {
            wanted = wanted.filter(x => x !== 'ultrawide');
            if (!wanted.includes('monitores'))
                wanted.push('monitores');
            this._settings.set_strv('applets', wanted);
        }
        const LAZY = {
            casa: ['./lib/casaApplet.js', 'CasaApplet'],
            taskbar: ['./lib/taskbarApplet.js', 'TaskbarApplet'],
            vpndns: ['./lib/vpnDnsApplet.js', 'VpnDnsApplet'],
            monitores: ['./lib/monitoresApplet.js', 'MonitoresApplet'],
            pomodoro: ['./lib/pomodoroApplet.js', 'PomodoroApplet'],
            downloads: ['./lib/downloadsApplet.js', 'DownloadsApplet'],
            reuniao: ['./lib/reuniaoApplet.js', 'ReuniaoApplet'],
            agenda: ['./lib/agendaApplet.js', 'AgendaApplet'],
            clima: ['./lib/climaApplet.js', 'ClimaApplet'],
            rede: ['./lib/redeApplet.js', 'RedeApplet'],
            notas: ['./lib/notasApplet.js', 'NotasApplet'],
            tarefas: ['./lib/tarefasApplet.js', 'TarefasApplet'],
            clipboard: ['./lib/clipboardApplet.js', 'ClipboardApplet'],
            containers: ['./lib/containersApplet.js', 'ContainersApplet'],
            discos: ['./lib/discosApplet.js', 'DiscosApplet'],
            celular: ['./lib/celularApplet.js', 'CelularApplet'],
            whatsapp: ['./lib/whatsappApplet.js', 'WhatsappApplet'],
        };
        for (const [id, [path, cls]] of Object.entries(LAZY)) {
            if (!wanted.includes(id))
                continue;
            try {
                const mod = await import(path);
                if (!this._started || gen !== this._generation)
                    return;
                registerApplet(id, ctx => new mod[cls](ctx, this));
            } catch (e) {
                console.error(`[meny] applet ${id} indisponível: ${e}\n${e.stack}`);
            }
        }
        if (!this._started || gen !== this._generation)
            return;
        try {
            this._manager.enable();
        } catch (e) {
            // nunca deixa a barra do GNOME escondida se algo falhar ao montar os applets
            console.error(`[meny] falha ao montar os applets: ${e}\n${e.stack}`);
            this._qsContainer?.set_opacity(255);
            return;
        }
        this._syncBlur(this._settings.get_string('visual-style') === 'gnome-blur');
        this._qsContainer?.set_opacity(255);

        // Painel Lateral estilo Deepin
        if (this._settings.get_boolean('side-panel-enabled')) {
            try {
                this._sidePanel = new SidePanelController(this._settings, () => this.openPreferences(), this._manager);
                this._sidePanel.enable();
            } catch (e) {
                console.error(`[meny] painel lateral: ${e.message}`);
            }
        }

        // Widgets interativos no Desktop (gnome-blur, com "+ Widgets" no botão direito do desktop)
        try {
            this._desktopWidgets = new DesktopWidgetsController(this._settings, () => this._sidePanel);
            this._desktopWidgets.enable();
        } catch (e) {
            console.error(`[meny] desktop widgets: ${e.message}`);
        }

        // Dock nativa do ShellDeck (Apps + Stacks Downloads + Drop Zone Celular + Lixeira)
        if (this._settings.get_boolean('dock-enabled')) {
            try {
                const getPhoneApplet = () => this._manager?.applets?.find(a => a.appletId === 'celular') ?? null;
                const sendPhoneFiles = (paths, anchor) => {
                    const cel = getPhoneApplet();
                    if (cel?.sendFilesFrom)
                        cel.sendFilesFrom(paths, anchor);
                    else
                        this._dock?._sendToPhoneTaildrop(paths);
                };
                this._dock = new ShellDeckDock(this._settings, getPhoneApplet, sendPhoneFiles);
                this._dock.enable();
            } catch (e) {
                console.error(`[meny] dock: ${e.message}`);
            }
        }

        // Gancho global para o motor nativo de Cantos e Bordas acionar o ShellDeck
        global._shelldeck = {
            toggleSidePanel: () => this._sidePanel?.triggerFromCorner(),
            toggleCinema: () => {
                const mon = this._manager?.applets?.find(a => a.appletId === 'monitores');
                if (mon) mon._setCinema(!mon._curtain?.active);
            },
            tileUltrawide: preset => {
                const mon = this._manager?.applets?.find(a => a.appletId === 'monitores');
                mon?._tileMulti?.(preset);
            },
        };

        // extensões embutidas (Bandeja, Cantos e Bordas, Blur my Shell e Music Pill), uma depois da outra
        this._embedded = new EmbeddedExtensions(this, this._settings);
        this._embedded.enable().then(() => {
            if (this._started && gen === this._generation)
                this._syncBlur(this._settings.get_string('visual-style') === 'gnome-blur');
        })
            .catch(e => console.error(`[meny] embutidas: ${e.message}`));
    }

    _scheduleRebuild() {
        if (this._rebuildId || !this._started || this._migrating)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._stop();
            this._whenPanelReady(() => this._start());
            return GLib.SOURCE_REMOVE;
        });
    }

    _stop() {
        this._started = false;
        this._generation = (this._generation ?? 0) + 1;
        delete global._shelldeck;
        this._dock?.destroy();
        this._dock = null;
        this._desktopWidgets?.destroy();
        this._desktopWidgets = null;
        this._sidePanel?.destroy();
        this._sidePanel = null;
        this._embedded?.disable();
        this._embedded = null;
        this._manager?.disable();
        this._manager = null;
        this._calendar?.disable();
        this._calendar = null;
    }

    disable() {
        this._enabled = false;
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
        }
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._qsContainer?.set_opacity(255);
        this._qsContainer = null;
        this._settings?.disconnectObject(this);
        if (this._styleFile) {
            St.ThemeContext.get_for_stage(global.stage).get_theme()
                .unload_stylesheet(this._styleFile);
            this._styleFile = null;
        }
        this._stop();
        closeHttp();
        this._settings = null;
    }
}
