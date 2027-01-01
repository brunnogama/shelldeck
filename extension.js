import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {AppletManager, registerApplet} from './lib/appletManager.js';
import {enableMenuBlur, setLiquidGlassEnabled} from './lib/blur.js';
import {WallpaperAccentSync} from './lib/wallpaperAccent.js';
import {CalendarTweaks} from './lib/calendar.js';
import {EmbeddedExtensions} from './lib/embedded.js';
import {publishGdmStatus} from './lib/gdmStatusSync.js';
import {closeHttp} from './lib/http.js';
import {getHwProfile, resetHwProfile} from './lib/hwProfile.js';

import {CommandPaletteController} from './lib/commandPalette.js';
import {AppGridEnhancer} from './lib/appGridEnhancer.js';
import {CursorKeycasterController} from './lib/cursorKeycaster.js';
import {AiRadarController} from './lib/aiRadar.js';
import {AudioDeckController} from './lib/audioDeck.js';
import {BluetoothMistController} from './lib/bluetoothMist.js';
import {ChargingMistController} from './lib/chargingMist.js';
import {NotificationCenterController} from './lib/notificationCenter.js';
import {DesktopClockController} from './lib/desktopClock.js';
import {DesktopWidgetsController} from './lib/desktopWidgets.js';
import {ShellDeckDock} from './lib/dock.js';
import {DropShelfController} from './lib/dropShelf.js';
import {EdgeGlowController} from './lib/edgeGlow.js';
import {EdgeStashController} from './lib/edgeStash.js';
import {FlowEngine} from './lib/flowEngine.js';
import {FuzzySearchController} from './lib/fuzzySearch.js';
import {GalaxyHub} from './lib/galaxyHub.js';
import {GeminiOverlay} from './lib/geminiOverlay.js';
import {GlassSwitcherController} from './lib/glassSwitcher.js';
import {HealthSentinelController} from './lib/healthSentinel.js';
import {HudOsdController} from './lib/hudOsd.js';
import {ClockNowController} from './lib/clockNow.js';
import {LivePillController} from './lib/livePill.js';
import {WindowDeckController} from './lib/windowDeck.js';
import {ShellDeckLockScreenController} from './lib/lockScreen.js';
import {MorningBriefController} from './lib/morningBrief.js';
import {FpsGuardController} from './lib/motion.js';
import {NoWindowIsReadyController} from './lib/noWindowIsReady.js';
import {PolkitGlassController} from './lib/polkitGlass.js';
import {closeQuickLook, destroyQuickLook} from './lib/quickLook.js';
import {RadialMenuController} from './lib/radialMenu.js';
import {RulesEngineController} from './lib/rulesEngine.js';
import {HandMirrorOverlay} from './lib/reuniaoApplet.js';
import {ScratchpadController} from './lib/scratchpad.js';
import {ScreenShareGuardController} from './lib/screenShareGuard.js';
import {ScreenSpotlightController} from './lib/screenSpotlight.js';
import {SessionRestoreController} from './lib/sessionRestore.js';
import {SetupChecker} from './lib/setupChecker.js';
import {ShortcutCheatSheetController} from './lib/shortcutCheatSheet.js';
import {SidePanelController} from './lib/sidePanel.js';
import {SmartPrintController} from './lib/smartPrint.js';
import {SnapZonesController} from './lib/snapZones.js';
import {TouchpadGesturesController} from './lib/touchpadGestures.js';
import {TrueUsbProgressController} from './lib/trueUsbProgress.js';
import {UnlockTransitionController} from './lib/unlockTransition.js';
import {WallpaperEngine} from './lib/wallpaperEngine.js';
import {WhatsNewController} from './lib/whatsNew.js';
import {WindowMotionController} from './lib/windowMotion.js';
import {WindowPinPipController} from './lib/windowPinPip.js';
import {WorkspaceEnvController} from './lib/workspaceEnv.js';

const REBUILD_KEYS = ['applets', 'drag-enabled', 'calendar-tweaks',
    'notifications-in-bell', 'embed-bms', 'embed-bti', 'embed-music-pill',
    'embed-hot-corners', 'side-panel-enabled', 'dock-enabled'];

export default class PainelTopoExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._enabled = true;
        this._wasLocked = Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog';
        this._unlockTransition = new UnlockTransitionController(this._settings);

        try {
            this._lockScreen = new ShellDeckLockScreenController(this._settings, this.dir);
            this._lockScreen.enable();
        } catch (e) {
            console.error(`[meny] lockScreen fallback para padrão GNOME: ${e.message}`);
            this._lockScreen = null;
        }
        Main.sessionMode.connectObject('updated', () => this._onSessionModeChanged(), this);

        this._settings.connectObject(
            ...REBUILD_KEYS.flatMap(k => [`changed::${k}`, () => this._scheduleRebuild()]),
            this);

        this._settings.connectObject('changed::visual-style',
            () => this._applyStyle(), this);
        setLiquidGlassEnabled(this._settings.get_boolean('liquid-glass-sheen'));
        this._settings.connectObject('changed::liquid-glass-sheen',
            () => setLiquidGlassEnabled(this._settings.get_boolean('liquid-glass-sheen')), this);
        this._wallpaperAccent = new WallpaperAccentSync(this._settings, () => {
            this._manager?._panelStyle?.refreshAccent?.();
            this._geminiOverlay?.refreshWebTheme?.();
        });
        this._wallpaperAccent.enable();

        const GDM_PREF_KEYS = [
            'gdm-show-weather', 'gdm-show-mail', 'gdm-show-agenda',
            'gdm-show-battery', 'gdm-show-galaxy', 'gdm-show-updates',
            'gdm-show-network', 'gdm-show-greeting', 'gdm-idle-clean',
        ];
        const syncGdmPrefs = () => {
            if (!this._settings) return;
            const prefs = {
                weather: this._settings.get_boolean('gdm-show-weather'),
                mail: this._settings.get_boolean('gdm-show-mail'),
                agenda: this._settings.get_boolean('gdm-show-agenda'),
                battery: this._settings.get_boolean('gdm-show-battery'),
                galaxy: this._settings.get_boolean('gdm-show-galaxy'),
                updates: this._settings.get_boolean('gdm-show-updates'),
                network: this._settings.get_boolean('gdm-show-network'),
                greeting: this._settings.get_boolean('gdm-show-greeting'),
                idleClean: this._settings.get_boolean('gdm-idle-clean'),
            };
            // Privacidade real: limpa do status.json qualquer dado cuja pílula foi desativada
            const patch = {prefs};
            if (!prefs.weather) patch.weather = null;
            if (!prefs.mail) patch.unreadMail = null;
            if (!prefs.agenda) patch.nextEvent = null;
            if (!prefs.galaxy) patch.galaxy = null;
            if (!prefs.updates) patch.updates = null;
            publishGdmStatus(patch);
        };
        this._settings.connectObject(
            ...GDM_PREF_KEYS.flatMap(k => [`changed::${k}`, syncGdmPrefs]),
            this
        );
        syncGdmPrefs();

        if (Main.sessionMode.currentMode === 'unlock-dialog') {
            this._lockScreen?.onLocked();
            return;
        }
        this._enterUserMode();
    }

    _enterUserMode() {
        if (!this._enabled || this._started)
            return;
        this._installFluidStartup();
        this._applyStyle();

        // Monta o Relógio do Desktop IMEDIATAMENTE (frame 0, antes dos applets/Dock)
        // para continuidade visual total com o GDM Seamless Desktop (sem atraso ou "broto" do relógio).
        if (!this._desktopClock) {
            try {
                this._desktopClock = new DesktopClockController(this._settings, this.dir);
                this._desktopClock.enable();
            } catch (e) {
                console.error(`[meny] desktop clock early init: ${e.message}`);
            }
        }

        // Evita o "pisca" dos ícones padrão e da dock padrão do GNOME no login
        // (usa opacity=0 + height=0 + reactive=false sem .hide() para evitar erros de alocação do dash-label no GNOME 51)
        this._qsContainer = Main.panel.statusArea.quickSettings?.container ?? null;
        this._qsContainer?.set_opacity(0);
        if (this._settings.get_boolean('dock-enabled') && Main.overview.dash) {
            Main.overview.dash.opacity = 0;
            Main.overview.dash.reactive = false;
            Main.overview.dash.set_height(0);
        }
        getHwProfile(true);

        this._whenPanelReady(() => this._start().catch(e => {
            console.error(`[meny] falha inesperada ao iniciar: ${e}\n${e?.stack ?? ''}`);
            this._qsContainer?.set_opacity(255);
        }));
    }

    // Substitui a abertura da Visão Geral no login (vindo do GDM) por uma entrada fluida direto no Desktop.
    _runFluidDesktopEntrance() {
        const lm = Main.layoutManager;
        const panelBox = lm.panelBox;
        const dockBox = this._dock?._box ?? null;
        const panelH = Math.max(panelBox?.height || 36, 32);

        const anims = [];
        try {
            if (panelBox) {
                panelBox.set({opacity: 0, translation_y: -panelH});
                anims.push(panelBox.easeAsync({
                    opacity: 255,
                    translation_y: 0,
                    duration: 420,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                }).catch(() => {}));
            }
            if (dockBox) {
                this._fluidEntrancePendingDock = false;
                dockBox.set({opacity: 0, translation_y: 34});
                anims.push(dockBox.easeAsync({
                    opacity: 255,
                    translation_y: 0,
                    duration: 460,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                }).catch(() => {}));
            } else {
                // Dock ainda está sendo montada em _start(); anima suavemente assim que nascer
                this._fluidEntrancePendingDock = true;
            }
        } catch (_e) {}

        return Promise.all(anims).finally(() => {
            try { panelBox?.set({opacity: 255, translation_y: 0}); } catch (_e) {}
            try { dockBox?.set({opacity: 255, translation_y: 0}); } catch (_e) {}
        });
    }

    _installFluidStartup() {
        if (!Main.layoutManager._startingUp || !this._settings?.get_boolean('skip-overview-on-startup'))
            return;
        if (this._origRunStartupAnim)
            return;

        // Caso 1: a Visão Geral já começou a abrir durante o startup vindo do GDM
        if (Main.overview.visible) {
            try {
                // Fecha imediatamente sem esperar o startup-complete exibir os workspaces
                Main.overview.hide();
            } catch (_e) {}
            Main.layoutManager.connectObject('startup-complete', () => {
                Main.layoutManager.disconnectObject(this);
                if (this._enabled) {
                    if (Main.overview.visible)
                        Main.overview.hide();
                    this._runFluidDesktopEntrance();
                }
            }, this);
            return;
        }

        const orig = Main.overview.runStartupAnimation;
        if (typeof orig !== 'function')
            return;
        this._origRunStartupAnim = orig;
        this._origRunStartupOwn = Object.prototype.hasOwnProperty.call(Main.overview, 'runStartupAnimation');
        const self = this;

        Main.overview.runStartupAnimation = async function (callback) {
            self._restoreFluidStartup();
            try {
                if (Main.overview.visible)
                    Main.overview.hide();
                await self._runFluidDesktopEntrance();
            } finally {
                try {
                    if (typeof callback === 'function')
                        callback();
                } catch (_e) {}
            }
        };
    }

    _restoreFluidStartup() {
        if (this._origRunStartupAnim) {
            if (this._origRunStartupOwn)
                Main.overview.runStartupAnimation = this._origRunStartupAnim;
            else
                delete Main.overview.runStartupAnimation;
            this._origRunStartupAnim = null;
            this._origRunStartupOwn = false;
        }
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
    }

    _onSessionModeChanged() {
        if (!this._enabled)
            return;
        if (Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog') {
            this._wasLocked = true;
            try { this._unlockTransition?.cancel?.(); } catch (_e) {}
            // Isola 100% da UI de sessão ao bloquear a tela (a nova Tela de Bloqueio ShellDeck assume)
            try { this._palette?.close?.(); } catch (_e) {}
            try { this._glassSwitcher?.setLocked?.(true); } catch (_e) {}
            try { this._scratchpad?.setLocked?.(true); } catch (_e) {}
            try { this._windowPinPip?.setLocked?.(true); } catch (_e) {}
            try { this._windowMotion?.setLocked?.(true); } catch (_e) {}
            try { this._cursorKeycaster?.setLocked?.(true); } catch (_e) {}
            try { this._handMirror?.close?.(); } catch (_e) {}
            try { this._workspaceEnv?.setLocked?.(true); } catch (_e) {}
            try { this._radialMenu?.close?.(); } catch (_e) {}
            try { this._smartPrint?.setLocked?.(true); } catch (_e) {}
            try { this._geminiOverlay?.close?.(); } catch (_e) {}
            try { this._morningBrief?.close?.(); } catch (_e) {}
            try { this._dropShelf?.setLocked?.(true); } catch (_e) {}
            try { closeQuickLook(true); } catch (_e) {}
            try { this._sidePanel?.close?.(); } catch (_e) {}
            try { this._livePill?.setLocked?.(true); } catch (_e) {}
            try { this._clockNow?.setLocked?.(true); } catch (_e) {}
            try { this._windowDeck?.setLocked?.(true); } catch (_e) {}
            try { this._commNotify?.setLocked?.(true); } catch (_e) {}
            try { this._trueUsbProgress?.setLocked?.(true); } catch (_e) {}
            try { this._screenShareGuard?.setLocked?.(true); } catch (_e) {}
            try { this._edgeStash?.setLocked?.(true); } catch (_e) {}
            try { this._healthSentinel?.setLocked?.(true); } catch (_e) {}
            try { this._aiRadar?.setLocked?.(true); } catch (_e) {}
            try { this._hudOsd?.setLocked?.(true); } catch (_e) {}
            try { this._audioDeck?.setLocked?.(true); } catch (_e) {}
            try { this._rulesEngine?.setLocked?.(true); } catch (_e) {}
            try { this._edgeGlow?.setLocked?.(true); } catch (_e) {}
            try { this._chargingMist?.setLocked?.(true); } catch (_e) {}
            try { this._screenSpotlight?.setLocked?.(true); } catch (_e) {}
            try { this._whatsNew?.setLocked?.(true); } catch (_e) {}
            try { this._dock?.setLocked?.(true); } catch (_e) {}
            try { this._sessionRestore?.setLocked?.(true); } catch (_e) {}
            try { this._galaxy?.setLocked?.(true); } catch (_e) {}
            try { this._flow?.setLocked?.(true); } catch (_e) {}
            try { this._manager?.setLocked?.(true); } catch (_e) {}
            try { this._embedded?.setLocked?.(true); } catch (_e) {}
            this._lockScreen?.onLocked();
        } else {
            // Reaplica nossa classe customizada em Main.sessionMode.unlockDialog após popMode('unlock-dialog')
            this._lockScreen?.onUnlocked();
            try { this._wallpaperEngine?.onUnlocked?.(); } catch (_e) {}
            try { this._embedded?.setLocked?.(false); } catch (_e) {}
            try { this._manager?.setLocked?.(false); } catch (_e) {}
            try { this._smartPrint?.setLocked?.(false); } catch (_e) {}
            try { this._glassSwitcher?.setLocked?.(false); } catch (_e) {}
            try { this._scratchpad?.setLocked?.(false); } catch (_e) {}
            try { this._windowPinPip?.setLocked?.(false); } catch (_e) {}
            try { this._windowMotion?.setLocked?.(false); } catch (_e) {}
            try { this._cursorKeycaster?.setLocked?.(false); } catch (_e) {}
            try { this._workspaceEnv?.setLocked?.(false); } catch (_e) {}
            try { this._livePill?.setLocked?.(false); } catch (_e) {}
            try { this._clockNow?.setLocked?.(false); } catch (_e) {}
            try { this._windowDeck?.setLocked?.(false); } catch (_e) {}
            try { this._commNotify?.setLocked?.(false); } catch (_e) {}
            try { this._trueUsbProgress?.setLocked?.(false); } catch (_e) {}
            try { this._screenShareGuard?.setLocked?.(false); } catch (_e) {}
            try { this._edgeStash?.setLocked?.(false); } catch (_e) {}
            try { this._healthSentinel?.setLocked?.(false); } catch (_e) {}
            try { this._aiRadar?.setLocked?.(false); } catch (_e) {}
            try { this._hudOsd?.setLocked?.(false); } catch (_e) {}
            try { this._audioDeck?.setLocked?.(false); } catch (_e) {}
            try { this._rulesEngine?.setLocked?.(false); } catch (_e) {}
            try { this._edgeGlow?.setLocked?.(false); } catch (_e) {}
            try { this._chargingMist?.setLocked?.(false); } catch (_e) {}
            try { this._screenSpotlight?.setLocked?.(false); } catch (_e) {}
            try { this._whatsNew?.setLocked?.(false); } catch (_e) {}
            try { this._dropShelf?.setLocked?.(false); } catch (_e) {}
            try { this._dock?.setLocked?.(false); } catch (_e) {}
            try { this._sessionRestore?.setLocked?.(false); } catch (_e) {}
            try { this._galaxy?.setLocked?.(false); } catch (_e) {}
            try { this._flow?.setLocked?.(false); } catch (_e) {}
            if (!this._started) {
                this._wasLocked = false;
                this._enterUserMode();
            } else {
                const comingFromLock = this._wasLocked;
                this._wasLocked = false;
                try { this._desktopClock?._scheduleDimCheck?.(); } catch (_e) {}
                if (comingFromLock) {
                    try {
                        this._unlockTransition?.play?.({
                            dock: this._dock,
                            desktopClock: this._desktopClock,
                            desktopWidgets: this._desktopWidgets,
                        });
                    } catch (_e) {}
                }
            }
        }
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
        if (!name || name === 'padrao' || !/^[a-z0-9-]+$/i.test(name))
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
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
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
            // ativa o applet Gemini automaticamente uma vez
            if (!this._settings.get_boolean('gemini-migrated')) {
                this._settings.set_boolean('gemini-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('gemini'))
                    this._settings.set_strv('applets', [...cur, 'gemini']);
            }
            // ativa o applet Galaxy Hub automaticamente uma vez
            if (!this._settings.get_boolean('galaxy-migrated')) {
                this._settings.set_boolean('galaxy-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('galaxy'))
                    this._settings.set_strv('applets', [...cur, 'galaxy']);
            }
            // ativa o applet Portas Locais (Dev HUD) automaticamente uma vez
            if (!this._settings.get_boolean('devports-migrated')) {
                this._settings.set_boolean('devports-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('devports'))
                    this._settings.set_strv('applets', [...cur, 'devports']);
            }
            // ativa o applet IPTV & Player PiP automaticamente uma vez
            if (!this._settings.get_boolean('iptv-migrated')) {
                this._settings.set_boolean('iptv-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('iptv'))
                    this._settings.set_strv('applets', [...cur, 'iptv']);
            }
            // ativa o applet Google Drive automaticamente uma vez
            if (!this._settings.get_boolean('gdrive-migrated')) {
                this._settings.set_boolean('gdrive-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('gdrive'))
                    this._settings.set_strv('applets', [...cur, 'gdrive']);
            }
            // ativa o applet Transferência LAN (Fedora ↔ Fedora) automaticamente uma vez
            if (!this._settings.get_boolean('landrop-migrated')) {
                this._settings.set_boolean('landrop-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('landrop'))
                    this._settings.set_strv('applets', [...cur, 'landrop']);
            }
            // ativa o applet ShellDeck Flow (KVM + Logitech MX) automaticamente uma vez
            if (!this._settings.get_boolean('flow-migrated')) {
                this._settings.set_boolean('flow-migrated', true);
                const cur = this._settings.get_strv('applets');
                if (!cur.includes('flow'))
                    this._settings.set_strv('applets', [...cur, 'flow']);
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
            // 'ultrawide' foi unificado dentro de 'monitores'
            {
                const cur = this._settings.get_strv('applets');
                if (cur.includes('ultrawide')) {
                    const next = cur.filter(x => x !== 'ultrawide');
                    if (!next.includes('monitores'))
                        next.push('monitores');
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
        // Migração limpa: remove referências residuais do antigo applet 'celular' e unifica 'rede' em 'wifi'
        for (const listKey of ['applets', 'side-panel-widgets']) {
            try {
                const cur = this._settings.get_strv(listKey);
                if (cur.includes('celular'))
                    this._settings.set_strv(listKey, cur.filter(id => id !== 'celular'));
            } catch (_e) {}
        }
        try {
            const curApplets = this._settings.get_strv('applets');
            if (curApplets.includes('rede') || curApplets.includes('vpndns')) {
                const migrated = [];
                for (const id of curApplets) {
                    const nextId = (id === 'rede' || id === 'vpndns') ? 'wifi' : id;
                    if (!migrated.includes(nextId))
                        migrated.push(nextId);
                }
                this._settings.set_strv('applets', migrated);
            }
        } catch (_e) {}
        // applets carregados sob demanda (só se estiverem na lista)
        const wanted = this._settings.get_strv('applets');
        const LAZY = {
            windowpill: ['./lib/windowPillApplet.js', 'WindowPillApplet'],
            casa: ['./lib/casaApplet.js', 'CasaApplet'],
            taskbar: ['./lib/taskbarApplet.js', 'TaskbarApplet'],
            monitores: ['./lib/monitoresApplet.js', 'MonitoresApplet'],
            pomodoro: ['./lib/pomodoroApplet.js', 'PomodoroApplet'],
            downloads: ['./lib/downloadsApplet.js', 'DownloadsApplet'],
            reuniao: ['./lib/reuniaoApplet.js', 'ReuniaoApplet'],
            agenda: ['./lib/agendaApplet.js', 'AgendaApplet'],
            clima: ['./lib/climaApplet.js', 'ClimaApplet'],
            notas: ['./lib/notasApplet.js', 'NotasApplet'],
            tarefas: ['./lib/tarefasApplet.js', 'TarefasApplet'],
            clipboard: ['./lib/clipboardApplet.js', 'ClipboardApplet'],
            containers: ['./lib/containersApplet.js', 'ContainersApplet'],
            discos: ['./lib/discosApplet.js', 'DiscosApplet'],
            galaxy: ['./lib/galaxyApplet.js', 'GalaxyApplet'],
            whatsapp: ['./lib/whatsappApplet.js', 'WhatsappApplet'],
            gemini: ['./lib/geminiApplet.js', 'GeminiApplet'],
            devports: ['./lib/devPortsApplet.js', 'DevPortsApplet'],
            iptv: ['./lib/iptvApplet.js', 'IptvApplet'],
            gdrive: ['./lib/gdriveApplet.js', 'GdriveApplet'],
            fotos: ['./lib/fotosApplet.js', 'FotosApplet'],
            landrop: ['./lib/lanDropApplet.js', 'LanDropApplet'],
            flow: ['./lib/flowApplet.js', 'FlowApplet'],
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
        // Motor central do Ecossistema Samsung Galaxy (S26 Ultra, Buds 4 Pro, Watch + Automação Foco)
        try {
            this._galaxy = new GalaxyHub(this._settings, this.dir);
            this._galaxy.enable();
        } catch (e) {
            console.error(`[meny] galaxy hub: ${e.message}`);
        }
        // Motor ShellDeck Flow (KVM nativo Wayland + Logitech MX Easy-Switch)
        try {
            this._flow = new FlowEngine(this._settings, this.dir);
            this._flow.enable();
        } catch (e) {
            console.error(`[meny] flow engine: ${e.message}`);
        }
        global._shelldeck = {
            galaxy: this._galaxy,
            flow: this._flow,
            gemini: null,
            playDownloadFly: gicon => this._dock?.playDownloadFly?.(gicon) ?? false,
            toggleSidePanel: () => this._sidePanel?.triggerFromCorner(),
            toggleLanDrop: () => this._manager?.applets?.find(a => a.appletId === 'landrop')?.menu?.toggle(),
            toggleFlow: () => this._flow?.toggleSwitchNow(),
            toggleCinema: () => {
                const mon = this._manager?.applets?.find(a => a.appletId === 'monitores');
                if (mon) mon._setCinema(!mon._curtain?.active);
            },
            tileUltrawide: preset => {
                const mon = this._manager?.applets?.find(a => a.appletId === 'monitores');
                mon?._tileMulti?.(preset);
            },
        };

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

        // Overlay flutuante moderno do Gemini (compartilhado entre a Dock e a barra superior)
        try {
            this._geminiOverlay = new GeminiOverlay(this._settings, this.dir);
            if (global._shelldeck)
                global._shelldeck.gemini = this._geminiOverlay;
        } catch (e) {
            console.error(`[meny] gemini overlay: ${e.message}`);
        }

        // Dock nativa do ShellDeck (Apps + Gemini + Stacks Downloads + Drop Zone Celular + Lixeira)
        const getPhoneApplet = () => this._manager?.applets?.find(a => a.appletId === 'galaxy') ?? null;
        const sendPhoneFiles = (paths, _anchor) => {
            const filesOnly = (paths ?? []).filter(p => !GLib.file_test(p, GLib.FileTest.IS_DIR));
            if (!filesOnly.length) {
                const msg = 'Envio de pastas direto para o celular não é suportado. Compacte em ZIP ou solte arquivos.';
                if (this._galaxy?.notifyDevice)
                    this._galaxy.notifyDevice('s26', 'Ecossistema Mobile', msg);
                else
                    Main.notify('Ecossistema Mobile', msg);
                return;
            }
            if (this._galaxy?.sendFilesToS26 && (this._galaxy.state?.s26?.gsconnectConnected || this._galaxy.state?.s26?.connected))
                this._galaxy.sendFilesToS26(filesOnly);
            else
                this._dock?._sendToPhoneTaildrop(filesOnly);
        };
        if (this._settings.get_boolean('dock-enabled')) {
            try {
                this._dock = new ShellDeckDock(this._settings, getPhoneApplet, sendPhoneFiles, () => this._geminiOverlay);
                this._dock.enable();
                if (this._fluidEntrancePendingDock && this._dock._box) {
                    this._fluidEntrancePendingDock = false;
                    const db = this._dock._box;
                    db.set({opacity: 0, translation_y: 34});
                    db.ease({
                        opacity: 255,
                        translation_y: 0,
                        duration: 440,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                }
            } catch (e) {
                console.error(`[meny] dock: ${e.message}`);
            }
        }

        // Experiência & UI Avançada (Wallpapers por Workspace, Relógio Editorial, HUD, Ilha Dinâmica,
        // Captura Inteligente + OCR, Drop Shelf, Menu Radial, Command Palette e Resumo do Dia)
        try {
            this._workspaceEnv = new WorkspaceEnvController(this._settings);
            this._workspaceEnv.enable();
        } catch (e) {
            console.error(`[meny] workspace env: ${e.message}`);
        }
        try {
            this._appGridEnhancer = new AppGridEnhancer(this._settings, this.dir);
            this._appGridEnhancer.enable();
        } catch (e) {
            console.error(`[meny] app grid enhancer: ${e.message}`);
        }
        try {
            this._fuzzySearch = new FuzzySearchController(this._settings);
            this._fuzzySearch.enable();
        } catch (e) {
            console.error(`[meny] fuzzy search: ${e.message}`);
        }
        try {
            this._noWindowIsReady = new NoWindowIsReadyController(this._settings);
            this._noWindowIsReady.enable();
        } catch (e) {
            console.error(`[meny] no window is ready: ${e.message}`);
        }
        try {
            this._trueUsbProgress = new TrueUsbProgressController(this._settings);
            this._trueUsbProgress.enable();
        } catch (e) {
            console.error(`[meny] true usb progress: ${e.message}`);
        }
        try {
            this._setupChecker = new SetupChecker(this._settings, this.dir);
            this._setupChecker.enable();
        } catch (e) {
            console.error(`[meny] setup checker: ${e.message}`);
        }
        if (!this._desktopClock) {
            try {
                this._desktopClock = new DesktopClockController(this._settings, this.dir);
                this._desktopClock.enable();
            } catch (e) {
                console.error(`[meny] desktop clock: ${e.message}`);
            }
        }
        try {
            this._hudOsd = new HudOsdController(this._settings);
            this._hudOsd.enable();
        } catch (e) {
            console.error(`[meny] hud osd: ${e.message}`);
        }
        try {
            this._audioDeck = new AudioDeckController(this._settings, () => this._manager);
            this._audioDeck.enable();
        } catch (e) {
            console.error(`[meny] audio deck: ${e.message}`);
        }
        try {
            this._rulesEngine = new RulesEngineController(this._settings);
            this._rulesEngine.enable();
        } catch (e) {
            console.error(`[meny] rules engine: ${e.message}`);
        }
        try {
            this._edgeGlow = new EdgeGlowController(this._settings);
            this._edgeGlow.enable();
        } catch (e) {
            console.error(`[meny] edge glow: ${e.message}`);
        }
        try {
            this._screenSpotlight = new ScreenSpotlightController(this._settings);
            this._screenSpotlight.enable();
        } catch (e) {
            console.error(`[meny] screen spotlight: ${e.message}`);
        }
        try {
            this._whatsNew = new WhatsNewController(this._settings, this.dir, () => this.openPreferences());
            this._whatsNew.enable();
        } catch (e) {
            console.error(`[meny] whats new: ${e.message}`);
        }
        try {
            this._livePill = new LivePillController(this._settings, () => this._manager);
            this._livePill.enable();
        } catch (e) {
            console.error(`[meny] live pill: ${e.message}`);
        }
        try {
            this._clockNow = new ClockNowController(this._settings, () => this._livePill);
            this._clockNow.enable();
        } catch (e) {
            console.error(`[meny] clock now: ${e.message}`);
        }
        try {
            this._windowDeck = new WindowDeckController(this._settings);
            this._windowDeck.enable();
        } catch (e) {
            console.error(`[meny] window deck: ${e.message}`);
        }
        try {
            this._commNotify = new NotificationCenterController(
                this._settings, this.dir, () => this._manager, () => this._livePill
            );
            this._commNotify.enable();
        } catch (e) {
            console.error(`[meny] notification center: ${e.message}`);
        }
        try {
            this._screenShareGuard = new ScreenShareGuardController(this._settings);
            this._screenShareGuard.enable();
        } catch (e) {
            console.error(`[meny] screen share guard: ${e.message}`);
        }
        try {
            this._edgeStash = new EdgeStashController(this._settings);
            this._edgeStash.enable();
        } catch (e) {
            console.error(`[meny] edge stash: ${e.message}`);
        }
        try {
            this._healthSentinel = new HealthSentinelController(this._settings);
            this._healthSentinel.enable();
        } catch (e) {
            console.error(`[meny] health sentinel: ${e.message}`);
        }
        try {
            this._aiRadar = new AiRadarController(this._settings);
            this._aiRadar.enable();
        } catch (e) {
            console.error(`[meny] ai radar: ${e.message}`);
        }
        try {
            this._smartPrint = new SmartPrintController(this._settings, this.dir);
            this._smartPrint.enable();
        } catch (e) {
            console.error(`[meny] smart print: ${e.message}`);
        }
        try {
            this._dropShelf = new DropShelfController(this._settings, sendPhoneFiles);
            this._dropShelf.enable();
            this._dock?.bindDropShelf?.(this._dropShelf);
        } catch (e) {
            console.error(`[meny] drop shelf: ${e.message}`);
        }
        try {
            this._radialMenu = new RadialMenuController(this._settings);
            this._radialMenu.enable();
        } catch (e) {
            console.error(`[meny] radial menu: ${e.message}`);
        }
        try {
            this._palette = new CommandPaletteController(this._settings, () => this.openPreferences());
            this._palette.enable();
        } catch (e) {
            console.error(`[meny] command palette: ${e.message}`);
        }
        try {
            this._morningBrief = new MorningBriefController(this._settings);
            this._morningBrief.enable();
        } catch (e) {
            console.error(`[meny] morning brief: ${e.message}`);
        }
        try {
            this._snapZones = new SnapZonesController(this._settings);
            this._snapZones.enable();
        } catch (e) {
            console.error(`[meny] snap zones: ${e.message}`);
        }
        try {
            this._sessionRestore = new SessionRestoreController(this._settings);
            this._sessionRestore.enable();
        } catch (e) {
            console.error(`[meny] session restore: ${e.message}`);
        }
        try {
            this._glassSwitcher = new GlassSwitcherController(this._settings);
            this._glassSwitcher.enable();
        } catch (e) {
            console.error(`[meny] glass switcher: ${e.message}`);
        }
        try {
            this._scratchpad = new ScratchpadController(this._settings);
            this._scratchpad.enable();
        } catch (e) {
            console.error(`[meny] scratchpad: ${e.message}`);
        }
        try {
            this._windowPinPip = new WindowPinPipController(this._settings);
            this._windowPinPip.enable();
        } catch (e) {
            console.error(`[meny] window pin/pip: ${e.message}`);
        }
        try {
            this._windowMotion = new WindowMotionController(this._settings, () => this._dock);
            this._windowMotion.enable();
        } catch (e) {
            console.error(`[meny] window motion: ${e.message}`);
        }
        try {
            this._cursorKeycaster = new CursorKeycasterController(this._settings);
            this._cursorKeycaster.enable();
        } catch (e) {
            console.error(`[meny] cursor keycaster: ${e.message}`);
        }
        try {
            this._handMirror = new HandMirrorOverlay();
        } catch (e) {
            console.error(`[meny] hand mirror: ${e.message}`);
        }
        try {
            this._wallpaperEngine = new WallpaperEngine(this._settings);
            this._wallpaperEngine.enable();
        } catch (e) {
            console.error(`[meny] wallpaper engine: ${e.message}`);
        }
        try {
            this._fpsGuard = new FpsGuardController(this._settings);
            this._fpsGuard.enable();
        } catch (e) {
            console.error(`[meny] fps guard: ${e.message}`);
        }
        try {
            this._touchpadGestures = new TouchpadGesturesController(this._settings);
            this._touchpadGestures.enable();
        } catch (e) {
            console.error(`[meny] touchpad gestures: ${e.message}`);
        }
        try {
            this._cheatSheet = new ShortcutCheatSheetController(this._settings);
            this._cheatSheet.enable();
        } catch (e) {
            console.error(`[meny] shortcut cheatsheet: ${e.message}`);
        }
        try {
            this._polkitGlass = new PolkitGlassController();
            this._polkitGlass.enable();
        } catch (e) {
            console.error(`[meny] polkit glass: ${e.message}`);
        }
        try {
            this._chargingMist = new ChargingMistController(this._settings);
            this._chargingMist.enable();
        } catch (e) {
            console.error(`[meny] charging mist: ${e.message}`);
        }
        try {
            if (this._chargingMist) {
                this._bluetoothMist = new BluetoothMistController(this._settings, this._chargingMist);
                this._bluetoothMist.enable();
            }
        } catch (e) {
            console.error(`[meny] bluetooth mist: ${e.message}`);
        }
        if (global._shelldeck) {
            Object.assign(global._shelldeck, {
                chargingMist: this._chargingMist,
                dock: this._dock,
                manager: this._manager,
                workspaceEnv: this._workspaceEnv,
                desktopClock: this._desktopClock,
                wallpaperEngine: this._wallpaperEngine,
                cheatSheet: this._cheatSheet,
                hudOsd: this._hudOsd,
                audioDeck: this._audioDeck,
                rulesEngine: this._rulesEngine,
                edgeGlow: this._edgeGlow,
                screenSpotlight: this._screenSpotlight,
                whatsNew: this._whatsNew,
                showWhatsNew: () => this._whatsNew?.showManual?.(),
                livePill: this._livePill,
                windowDeck: this._windowDeck,
                commNotify: this._commNotify,
                edgeStash: this._edgeStash,
                screenShareGuard: this._screenShareGuard,
                healthSentinel: this._healthSentinel,
                aiRadar: this._aiRadar,
                smartPrint: this._smartPrint,
                wallpaperAccent: this._wallpaperAccent,
                dropShelf: this._dropShelf,
                radialMenu: this._radialMenu,
                palette: this._palette,
                morningBrief: this._morningBrief,
                snapZones: this._snapZones,
                sessionRestore: this._sessionRestore,
                glassSwitcher: this._glassSwitcher,
                scratchpad: this._scratchpad,
                windowPinPip: this._windowPinPip,
                windowMotion: this._windowMotion,
                cursorKeycaster: this._cursorKeycaster,
                toggleHandMirror: () => this._handMirror?.toggle?.(),
                isHandMirrorOpen: () => Boolean(this._handMirror?.isOpen),
                getAgendaEvents: () => {
                    const ag = this._manager?.applets?.find(a => a.appletId === 'agenda');
                    return ag?._events ?? [];
                },
            });
        }

        // extensões embutidas (Bandeja, Cantos e Bordas, Blur my Shell e Music Pill), uma depois da outra
        this._embedded = new EmbeddedExtensions(this, this._settings);
        this._embedded.enable().then(() => {
            if (this._started && gen === this._generation) {
                this._syncBlur(this._settings.get_string('visual-style') === 'gnome-blur');
                if (Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog')
                    this._onSessionModeChanged();
            }
        })
            .catch(e => console.error(`[meny] embutidas: ${e.message}`));
        if (Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog')
            this._onSessionModeChanged();
    }

    _scheduleRebuild() {
        if (this._rebuildId || !this._started || this._migrating || Main.sessionMode.isLocked)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            this._stop(true);
            this._whenPanelReady(() => this._start().catch(e => {
                console.error(`[meny] falha inesperada ao reiniciar: ${e}\n${e?.stack ?? ''}`);
                this._qsContainer?.set_opacity(255);
            }));
            return GLib.SOURCE_REMOVE;
        });
    }

    _stop(isDisable = false) {
        this._started = false;
        this._generation = (this._generation ?? 0) + 1;
        const safeKill = (prop, method = 'destroy') => {
            const obj = this[prop];
            this[prop] = null;
            if (!obj) return;
            try {
                obj[method]?.();
            } catch (e) {
                console.error(`[meny] stop ${prop}: ${e.message}`);
            }
        };
        // Destrói o Launcher primeiro para garantir desbloqueio imediato da tecla Super (overlay-key)
        safeKill('_palette');
        safeKill('_glassSwitcher');
        safeKill('_handMirror');
        safeKill('_cursorKeycaster');
        safeKill('_windowMotion');
        safeKill('_windowPinPip');
        safeKill('_scratchpad');
        safeKill('_sessionRestore');
        safeKill('_snapZones');
        safeKill('_morningBrief');
        safeKill('_radialMenu');
        safeKill('_dropShelf');
        try { destroyQuickLook(); } catch (_e) {}
        safeKill('_smartPrint');
        safeKill('_trueUsbProgress');
        safeKill('_setupChecker');
        safeKill('_noWindowIsReady');
        safeKill('_fuzzySearch');
        safeKill('_aiRadar');
        safeKill('_healthSentinel');
        safeKill('_edgeStash');
        safeKill('_screenShareGuard');
        safeKill('_commNotify');
        safeKill('_windowDeck');
        safeKill('_clockNow');
        safeKill('_livePill');
        safeKill('_whatsNew');
        safeKill('_screenSpotlight');
        safeKill('_edgeGlow');
        safeKill('_bluetoothMist');
        safeKill('_chargingMist');
        safeKill('_rulesEngine');
        safeKill('_audioDeck');
        safeKill('_hudOsd');
        if (isDisable)
            safeKill('_desktopClock');
        safeKill('_wallpaperEngine');
        safeKill('_fpsGuard');
        safeKill('_touchpadGestures');
        safeKill('_cheatSheet');
        safeKill('_polkitGlass');
        safeKill('_appGridEnhancer');
        safeKill('_workspaceEnv');
        safeKill('_dock');
        safeKill('_geminiOverlay');
        safeKill('_desktopWidgets');
        safeKill('_sidePanel');
        safeKill('_embedded', 'disable');
        // Mantém global._shelldeck ativo enquanto os applets (Pomodoro/Reunião) liberam o Modo Foco no disable()
        safeKill('_manager', 'disable');
        safeKill('_flow', 'disable');
        safeKill('_galaxy');
        delete global._shelldeck;
        safeKill('_calendar', 'disable');
    }

    disable() {
        this._enabled = false;
        this._fluidEntrancePendingDock = false;
        this._restoreFluidStartup();
        try { Main.sessionMode.disconnectObject(this); } catch (_e) {}
        this._desktopClock?.destroy();
        this._desktopClock = null;
        this._lockScreen?.destroy();
        this._lockScreen = null;
        this._unlockTransition?.destroy();
        this._unlockTransition = null;
        if (this._readyId) {
            GLib.source_remove(this._readyId);
            this._readyId = 0;
        }
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._syncBlur(false);
        this._wallpaperAccent?.destroy();
        this._wallpaperAccent = null;
        setLiquidGlassEnabled(false);
        this._qsContainer?.set_opacity(255);
        this._qsContainer = null;
        if (Main.overview.dash) {
            Main.overview.dash.opacity = 255;
            Main.overview.dash.reactive = true;
            Main.overview.dash.set_height(-1);
            Main.overview.dash.show();
        }
        this._settings?.disconnectObject(this);
        if (this._styleFile) {
            St.ThemeContext.get_for_stage(global.stage).get_theme()
                .unload_stylesheet(this._styleFile);
            this._styleFile = null;
        }
        this._stop(true);
        closeHttp();
        resetHwProfile();
        this._settings = null;
    }
}
