// Tela de Bloqueio ShellDeck (estilo iOS 26 / Xiaomi HyperOS) construída do zero sobre o motor oficial PAM/GDM do GNOME 51:
// - Tela limpa em repouso: papel de parede 100% nítido, relógio gigante com efeito de profundidade (atrás do recorte),
//   widgets sutis (clima offline em cache, card de mídia MPRIS, contagem privada de notificações e baterias).
// - Ao teclar, clicar, rolar ou deslizar: desfoque cinematográfico do fundo e cartão central de vidro líquido para senha
//   com captura imediata da 1ª tecla (AuthPrompt.startPreemptiveInput), biometria nativa e botões discretos de energia.
// - Fallback automático e incondicional para o UnlockDialog original do GNOME em caso de qualquer erro (impossível travar fora).
import AccountsService from 'gi://AccountsService';
import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Gdm from 'gi://Gdm';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AuthMenuButton from 'resource:///org/gnome/shell/gdm/authMenuButton.js';
import * as AuthPrompt from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import * as Background from 'resource:///org/gnome/shell/ui/background.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SwipeTracker from 'resource:///org/gnome/shell/ui/swipeTracker.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

import {
    drawDepthClock,
    getCustomClockPlacement,
    getDepthMaskInfo,
    resolveCurrentWallpaperPath,
} from './depthClockCore.js';
import {thumbContentAsync} from './imageUtil.js';
import {LockScreenClockController} from './lockScreenClock.js';

const DEC = new TextDecoder();
const WEATHER_CACHE_PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'weather-last.json']);
const MPRIS_IFACE = 'org.mpris.MediaPlayer2.Player';
const DBUS_PROPS = 'org.freedesktop.DBus.Properties';
const PRIMARY_UNLOCK_METHOD_SECTION_NAME = 'primary-unlock-method';

const CROSSFADE_MS = 280;
const IDLE_TIMEOUT_SEC = 15;
const PROMPT_BLUR_RADIUS = 44;
const SECONDARY_BLUR_RADIUS = 22;

function greetingForNow() {
    const h = new Date().getHours();
    if (h >= 5 && h < 12) return 'Bom dia';
    if (h >= 12 && h < 18) return 'Boa tarde';
    return 'Boa noite';
}

function isPointInsideActor(actor, px, py) {
    if (!actor || !actor.visible || !actor.get_stage())
        return false;
    const [ax, ay] = actor.get_transformed_position();
    const [aw, ah] = actor.get_transformed_size();
    return px >= ax && px <= ax + aw && py >= ay && py <= ay + ah;
}

function readWeatherCacheAsync(cancellable) {
    return new Promise(resolve => {
        if (!GLib.file_test(WEATHER_CACHE_PATH, GLib.FileTest.IS_REGULAR)) {
            resolve(null);
            return;
        }
        const f = Gio.File.new_for_path(WEATHER_CACHE_PATH);
        f.load_contents_async(cancellable, (file, res) => {
            try {
                const [ok, bytes] = file.load_contents_finish(res);
                if (!ok) { resolve(null); return; }
                const data = JSON.parse(DEC.decode(bytes));
                // Ignora cache muito antigo (> 8h)
                if (!data || !Number.isFinite(data.temp) || (Date.now() - (data.ts || 0) > 8 * 3600_000)) {
                    resolve(null);
                    return;
                }
                resolve(data);
            } catch (_e) {
                resolve(null);
            }
        });
    });
}

function readLaptopBatteryAsync(cancellable) {
    return new Promise(resolve => {
        try {
            Gio.DBus.system.call(
                'org.freedesktop.UPower',
                '/org/freedesktop/UPower/devices/DisplayDevice',
                DBUS_PROPS,
                'GetAll',
                new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']),
                new GLib.VariantType('(a{sv})'),
                Gio.DBusCallFlags.NONE,
                2000,
                cancellable,
                (conn, res) => {
                    try {
                        const ret = conn.call_finish(res);
                        const dict = ret.deep_unpack()[0];
                        const isPresent = Boolean(dict?.IsPresent?.deep_unpack?.());
                        const type = Number(dict?.Type?.deep_unpack?.() ?? 0);
                        const pct = Math.round(Number(dict?.Percentage?.deep_unpack?.() ?? -1));
                        const state = Number(dict?.State?.deep_unpack?.() ?? 0);
                        const icon = String(dict?.IconName?.deep_unpack?.() ?? 'battery-good-symbolic');
                        // Type 2 = Battery
                        if (isPresent && type === 2 && pct >= 0 && pct <= 100) {
                            resolve({pct, charging: state === 1 || state === 4, icon});
                            return;
                        }
                    } catch (_e) {}
                    resolve(null);
                }
            );
        } catch (_e) {
            resolve(null);
        }
    });
}

const ShellDeckUnlockDialog = GObject.registerClass({
    Signals: {
        'failed': {},
        'wake-up-screen': {},
    },
}, class ShellDeckUnlockDialog extends St.Widget {
    _init(parentActor, settings, extDir) {
        super._init({
            accessible_role: Atk.Role.WINDOW,
            style_class: 'unlock-dialog sd-lock-root',
            visible: false,
            reactive: true,
            can_focus: true,
        });

        this._settings = settings;
        this._extDir = extDir;
        this._destroyed = false;
        this._isModal = false;
        this._grab = null;
        this.allowCancel = false;

        this._cancellable = new Gio.Cancellable();
        this._activePage = 'clock';
        this._guardUntilUs = GLib.get_monotonic_time() + 650_000;
        this._authPrompt = null;
        this._selectedAuthMechanism = null;
        this._bgManagers = [];
        this._placement = {cx: 0.5, topY: 0.075, scale: 1.0};
        this._mediaBus = null;
        this._mediaPlaying = false;
        this._mediaArtUrl = '';
        this._confirmPowerAction = null;
        this._confirmPowerTimer = 0;
        this._mprisRefreshId = 0;

        parentActor.add_child(this);
        try {
            this._initBody();
        } catch (e) {
            try { this.destroy(); } catch (_e) {}
            throw e;
        }
    }

    _initBody() {
        this._gdmClient = new Gdm.Client();
        try {
            this._gdmClient.set_enabled_extensions([
                Gdm.UserVerifierChoiceList.interface_info().name,
                Gdm.UserVerifierCustomJSON.interface_info().name,
            ]);
        } catch (_e) {}

        this._userManager = AccountsService.UserManager.get_default();
        this._userName = GLib.get_user_name();
        this._user = this._userManager.get_user(this._userName);

        this._screenSaverSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.screensaver'});
        this._lockdownSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.lockdown'});
        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        } catch (_e) {
            this._notifSettings = null;
        }

        // Progresso da transição: 0 = Tela Limpa (Relógio + Widgets), 1 = Cartão de Vidro da Senha
        // IMPORTANTE: em St.Adjustment o máximo efetivo é (upper - page_size), então upper=2 e page_size=1 dá intervalo [0, 1]!
        this._adjustment = new St.Adjustment({
            actor: this,
            value: 0,
            lower: 0,
            upper: 2,
            page_size: 1,
            page_increment: 1,
        });
        this._adjustment.connect('notify::value', () => {
            this._setTransitionProgress(this._adjustment.value);
        });

        // Gestos nativos (swipe vertical, scroll, teclado com captura da 1ª tecla e clique)
        this._swipeTracker = new SwipeTracker.SwipeTracker(
            this,
            Clutter.Orientation.VERTICAL,
            Shell.ActionMode.UNLOCK_SCREEN,
            {name: 'ShellDeckLock swipe tracker'}
        );
        this._swipeTracker.connect('begin', this._swipeBegin.bind(this));
        this._swipeTracker.connect('update', this._swipeUpdate.bind(this));
        this._swipeTracker.connect('end', this._swipeEnd.bind(this));

        const discreteScroll = new Clutter.ScrollController({
            flags: Clutter.ScrollControllerFlags.DISCRETE |
                Clutter.ScrollControllerFlags.SCROLL_VERTICAL,
        });
        discreteScroll.connect('scroll', (_ctrl, _sprite, _src, _dx, dy) => {
            if (dy < 0)
                this._showClock();
            else if (dy > 0 && !this._isInputGuarded())
                this._showPrompt('scroll');
        });
        this.add_action(discreteScroll);

        this._keyController = new Clutter.KeyController();
        this._keyController.connect('key-press', () => this._onKeyPress());
        this.add_action(this._keyController);

        const clickGesture = new Clutter.ClickGesture();
        clickGesture.connect('recognize', () => {
            const [px, py] = global.get_pointer();
            if (this._activePage === 'clock') {
                if (this._isInputGuarded())
                    return;
                // Cliques no card de mídia não abrem a tela de senha
                if (isPointInsideActor(this._mediaCard, px, py))
                    return;
                this._showPrompt('click');
            } else if (this._adjustment.value >= 0.98) {
                // Clicar fora do vidro de senha e fora da barra inferior volta suavemente ao relógio
                if (!isPointInsideActor(this._glassCard, px, py) &&
                    !isPointInsideActor(this._bottomBar, px, py) &&
                    !isPointInsideActor(this._authIndicatorButton, px, py)) {
                    this._showClock();
                }
            }
        });
        this.add_action(clickGesture);

        // Camada 0: Papéis de parede multi-monitor com blur cinematográfico animado
        this._backgroundGroup = new Clutter.Actor();
        this.add_child(this._backgroundGroup);
        this._updateBackgrounds();

        // Camada principal vinculada ao monitor primário
        this._mainBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
        });
        this._mainBox.add_constraint(new Layout.MonitorConstraint({primary: true}));
        this.add_child(this._mainBox);

        // Camada 1: Relógio Profundidade (iOS / HyperOS) + Recorte de Primeiro Plano
        this._buildClockLayer();

        // Camada 2: Widgets sutis na base da tela limpa (Clima, Notificações, Baterias, Mídia, Home Bar)
        this._buildWidgetsLayer();

        // Camada 3: Cartão central de Vidro Líquido para desbloqueio + Barra inferior de ações
        this._buildPromptLayer();

        // Sinais do sistema
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        themeContext.connectObject('notify::scale-factor', () => {
            this._setTransitionProgress(this._adjustment.value);
        }, this);

        Main.layoutManager.connectObject('monitors-changed', () => {
            this._updateBackgrounds();
            this._layoutClockActors();
            this._setTransitionProgress(this._adjustment.value);
        }, this);

        this._screenSaverSettings.connectObject('changed::user-switch-enabled',
            () => this._updateUserSwitchVisibility(), this);
        this._lockdownSettings.connectObject('changed::disable-user-switching',
            () => this._updateUserSwitchVisibility(), this);
        this._user.connectObject(
            'notify::is-loaded', () => {
                this._syncUserHeader();
                this._updateUserSwitchVisibility();
            },
            'notify::has-multiple-users', () => this._updateUserSwitchVisibility(),
            this
        );
        try {
            Main.timeLimitsManager?.connectObject(
                'notify::should-lock-session', () => this._updateAuthBlocked(), this);
        } catch (_e) {}

        try {
            Main.messageTray?.connectObject(
                'source-added', (_tray, source) => {
                    this._refreshNotificationsPill();
                    if (source?.policy?.showInLockScreen !== false)
                        this.emit('wake-up-screen');
                },
                'source-removed', () => this._refreshNotificationsPill(),
                this
            );
        } catch (_e) {}

        try {
            Main.screenShield?._loginManager?.connectObject(
                'prepare-for-sleep', (_lm, aboutToSuspend) => {
                    if (this._destroyed) return;
                    if (aboutToSuspend) {
                        this._showClockImmediate();
                    } else {
                        // Ao acordar da suspensão (botão ligar / tampa / tecla), mostra sempre o Relógio + Widgets primeiro!
                        this._guardUntilUs = GLib.get_monotonic_time() + 1_200_000;
                        this._showClockImmediate();
                        this._refreshWidgets();
                        this._clockCanvas?.queue_repaint();
                    }
                },
                this
            );
            Main.screenShield?.connectObject(
                'wake-up-screen', () => {
                    if (this._destroyed) return;
                    if (this._activePage === 'clock')
                        this._guardUntilUs = Math.max(this._guardUntilUs, GLib.get_monotonic_time() + 550_000);
                },
                this
            );
        } catch (_e) {}

        Main.ctrlAltTabManager.addGroup(this, 'Desbloquear Tela', 'dialog-password-symbolic');

        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._idleWatchId = this._idleMonitor.add_idle_watch(IDLE_TIMEOUT_SEC * 1000, () => this._escape());

        this.connect('destroy', () => this._onDestroy());

        // Carrega dados iniciais (somente cache local + D-Bus leve, zero rede/Python pesado)
        this._syncUserHeader();
        this._updateUserSwitchVisibility();
        this._updateAuthBlocked();
        this._loadDepthMaskFromCache();
        this._refreshWidgets();
        this._setTransitionProgress(0);

        // Relógio e mídia leves (15s para hora, 4s para mídia/bateria)
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            if (this._destroyed) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._clockCanvas?.queue_repaint();
            this._syncUserHeader();
            return GLib.SOURCE_CONTINUE;
        });

        this._mediaPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            if (this._destroyed) {
                this._mediaPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._activePage === 'clock')
                this._refreshMedia();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ── Camada 0: Multi-monitor Wallpaper + Blur Cinematográfico ──────────
    _createBackground(monitorIndex) {
        const monitor = Main.layoutManager.monitors[monitorIndex];
        const isPrimary = monitorIndex === Main.layoutManager.primaryIndex;
        const widget = new St.Widget({
            style_class: 'screen-shield-background',
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            effect: new Shell.BlurEffect({name: 'blur'}),
        });
        widget._sdIsPrimary = isPrimary;

        const bgManager = new Background.BackgroundManager({
            container: widget,
            monitorIndex,
            controlPosition: false,
        });
        this._bgManagers.push(bgManager);
        this._backgroundGroup.add_child(widget);
    }

    _updateBackgrounds() {
        for (const mgr of this._bgManagers) {
            try { mgr.destroy(); } catch (_e) {}
        }
        this._bgManagers = [];
        this._backgroundGroup.destroy_all_children();

        for (let i = 0; i < Main.layoutManager.monitors.length; i++)
            this._createBackground(i);
        this._updateBackgroundEffects(this._adjustment?.value ?? 0);
    }

    _updateBackgroundEffects(progress) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const p = Math.max(0, Math.min(1, progress));
        for (const widget of this._backgroundGroup) {
            const fx = widget.get_effect?.('blur');
            if (!fx) continue;
            if (widget._sdIsPrimary) {
                // Em repouso (p=0): papel de parede 100% nítido; ao desbloquear (p=1): desfoque suave de vidro
                fx.set({
                    radius: Math.round(PROMPT_BLUR_RADIUS * scaleFactor * p),
                    brightness: 0.98 - 0.46 * p,
                });
            } else {
                fx.set({
                    radius: Math.round((SECONDARY_BLUR_RADIUS + 20 * p) * scaleFactor),
                    brightness: 0.56 - 0.16 * p,
                });
            }
        }
    }

    // ── Camada 1: Relógio Profundidade (iOS / HyperOS) ───────────────────
    _buildClockLayer() {
        const mon = Main.layoutManager.primaryMonitor;
        const w = mon?.width ?? 1920;
        const h = mon?.height ?? 1080;

        this._clockLayer = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
        this._clockLayer.set_pivot_point(0.5, 0.34);

        this._clockCanvas = new St.DrawingArea({
            x: 0,
            y: 0,
            width: w,
            height: h,
            reactive: false,
        });
        this._clockCanvas.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [cw, ch] = area.get_surface_size();
                drawDepthClock(cr, cw, ch, {
                    stretchPct: this._settings?.get_int('desktop-clock-depth-stretch') ?? 175,
                    placement: this._placement,
                    lockScreen: true,
                    subtitle: '',
                });
            } finally {
                cr.$dispose();
            }
        });
        this._clockLayer.add_child(this._clockCanvas);

        this._fgActor = new St.Widget({
            x: 0,
            y: 0,
            width: w,
            height: h,
            reactive: false,
            visible: false,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        this._clockLayer.add_child(this._fgActor);
        this._mainBox.add_child(this._clockLayer);
    }

    _layoutClockActors() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        this._clockCanvas?.set_size(mon.width, mon.height);
        this._fgActor?.set_size(mon.width, mon.height);
        this._clockCanvas?.queue_repaint();
    }

    _loadDepthMaskFromCache() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const wallPath = resolveCurrentWallpaperPath();
        const savedCustom = getCustomClockPlacement(this._settings, wallPath);
        if (savedCustom) {
            this._placement = {...savedCustom};
            this._clockCanvas?.queue_repaint();
        }
        // cacheOnly: true — nunca dispara Python nem rede com a tela bloqueada!
        getDepthMaskInfo(this._extDir, this._settings, mon.width, mon.height, false, {
            cacheOnly: true,
            cancellable: this._cancellable,
        }).then(({content, placement}) => {
            if (this._destroyed || !this._fgActor)
                return;
            const custom = getCustomClockPlacement(this._settings, wallPath);
            this._placement = custom ?? placement ?? {cx: 0.5, topY: 0.075, scale: 1.0};
            this._clockCanvas?.queue_repaint();
            if (content) {
                this._fgActor.set_size(mon.width, mon.height);
                this._fgActor.content = content;
                this._fgActor.visible = true;
            }
        }).catch(() => {});
    }

    // ── Camada 2: Widgets Sutis (Clima, Notificações, Baterias, Mídia) ───
    _buildWidgetsLayer() {
        this._widgetsDock = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-lock-widgets-dock',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            x_expand: true,
            y_expand: true,
        });
        this._widgetsDock.set_pivot_point(0.5, 1.0);

        // Card de mídia (Now Playing estilo iOS — só visível quando houver mídia ativa)
        this._mediaCard = new St.BoxLayout({
            style_class: 'sd-lock-media-card',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            visible: false,
        });
        this._mediaArt = new St.Widget({
            style_class: 'sd-lock-media-art',
            width: 44,
            height: 44,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
            visible: false,
        });
        this._mediaArtFallback = new St.Bin({
            style_class: 'sd-lock-media-art-fallback',
            width: 44,
            height: 44,
            child: new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 20}),
        });
        const mediaTextCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-lock-media-text',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        this._mediaTitle = new St.Label({text: '', style_class: 'sd-lock-media-title'});
        this._mediaTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaArtist = new St.Label({text: '', style_class: 'sd-lock-media-artist'});
        this._mediaArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        mediaTextCol.add_child(this._mediaTitle);
        mediaTextCol.add_child(this._mediaArtist);

        const mediaBtns = new St.BoxLayout({
            style_class: 'sd-lock-media-btns',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const mkMediaBtn = (iconName, cb) => {
            const btn = new St.Button({
                style_class: 'sd-lock-media-btn',
                reactive: true,
                can_focus: true,
                child: new St.Icon({icon_name: iconName, icon_size: 15}),
            });
            btn.connect('clicked', cb);
            return btn;
        };
        const prevBtn = mkMediaBtn('media-skip-backward-symbolic', () => this._mprisCall('Previous'));
        this._mediaPlayIcon = new St.Icon({icon_name: 'media-playback-pause-symbolic', icon_size: 16});
        const playBtn = new St.Button({
            style_class: 'sd-lock-media-btn sd-lock-media-play',
            reactive: true,
            can_focus: true,
            child: this._mediaPlayIcon,
        });
        playBtn.connect('clicked', () => this._mprisCall('PlayPause'));
        const nextBtn = mkMediaBtn('media-skip-forward-symbolic', () => this._mprisCall('Next'));
        mediaBtns.add_child(prevBtn);
        mediaBtns.add_child(playBtn);
        mediaBtns.add_child(nextBtn);

        this._mediaCard.add_child(this._mediaArt);
        this._mediaCard.add_child(this._mediaArtFallback);
        this._mediaCard.add_child(mediaTextCol);
        this._mediaCard.add_child(mediaBtns);
        this._widgetsDock.add_child(this._mediaCard);

        // Linha de pílulas sutis (Clima · Notificações privadas · Baterias)
        this._pillsRow = new St.BoxLayout({
            style_class: 'sd-lock-pills-row',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._weatherPill = this._makePill('weather-few-clouds-symbolic', '');
        this._notifPill = this._makePill('preferences-system-notifications-symbolic', '');
        this._batteryPill = this._makePill('battery-good-symbolic', '');
        this._galaxyPill = this._makePill('phone-symbolic', '');
        this._pillsRow.add_child(this._weatherPill.box);
        this._pillsRow.add_child(this._notifPill.box);
        this._pillsRow.add_child(this._batteryPill.box);
        this._pillsRow.add_child(this._galaxyPill.box);
        this._widgetsDock.add_child(this._pillsRow);

        // Dica sutil + Home Bar estilo iOS
        this._unlockHint = new St.Label({
            text: 'Clique ou digite para desbloquear',
            style_class: 'sd-lock-cue-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._homeBar = new St.Widget({
            style_class: 'sd-lock-home-bar',
            x_align: Clutter.ActorAlign.CENTER,
            width: 116,
            height: 4,
        });
        this._widgetsDock.add_child(this._unlockHint);
        this._widgetsDock.add_child(this._homeBar);

        this._mainBox.add_child(this._widgetsDock);
    }

    _makePill(iconName, text) {
        const box = new St.BoxLayout({
            style_class: 'sd-lock-pill',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: 14,
            style_class: 'sd-lock-pill-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text,
            style_class: 'sd-lock-pill-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(icon);
        box.add_child(label);
        return {box, icon, label};
    }

    _refreshWidgets() {
        this._refreshWeatherPill();
        this._refreshNotificationsPill();
        this._refreshBatteriesPill();
        this._refreshMedia();
    }

    _refreshWeatherPill() {
        if (!this._settings?.get_boolean('lockscreen-show-weather')) {
            this._weatherPill.box.visible = false;
            return;
        }
        readWeatherCacheAsync(this._cancellable).then(w => {
            if (this._destroyed || !this._weatherPill) return;
            if (!w) {
                this._weatherPill.box.visible = false;
                return;
            }
            // Mostra apenas ícone e temperatura (sem bairro/cidade para evitar vazamento de localização)
            this._weatherPill.icon.icon_name = w.icon || 'weather-few-clouds-symbolic';
            this._weatherPill.label.text = `${w.temp}°`;
            this._weatherPill.box.visible = true;
        }).catch(() => {});
    }

    _refreshNotificationsPill() {
        if (!this._settings?.get_boolean('lockscreen-show-notifications')) {
            this._notifPill.box.visible = false;
            return;
        }
        try {
            if (this._notifSettings && !this._notifSettings.get_boolean('show-in-lock-screen')) {
                this._notifPill.box.visible = false;
                return;
            }
            let total = 0;
            for (const src of Main.messageTray?.getSources?.() ?? []) {
                if (src?.policy?.showInLockScreen === false)
                    continue;
                const cnt = Number(src?.unseenCount ?? src?.count ?? src?.notifications?.length ?? 0);
                if (cnt > 0)
                    total += cnt;
            }
            if (total > 0) {
                this._notifPill.label.text = total === 1 ? '1 notificação' : `${total} notificações`;
                this._notifPill.box.visible = true;
            } else {
                this._notifPill.box.visible = false;
            }
        } catch (_e) {
            this._notifPill.box.visible = false;
        }
    }

    _refreshBatteriesPill() {
        if (!this._settings?.get_boolean('lockscreen-show-batteries')) {
            this._batteryPill.box.visible = false;
            this._galaxyPill.box.visible = false;
            return;
        }
        readLaptopBatteryAsync(this._cancellable).then(bat => {
            if (this._destroyed || !this._batteryPill) return;
            if (!bat) {
                this._batteryPill.box.visible = false;
                return;
            }
            this._batteryPill.icon.icon_name = bat.icon || 'battery-good-symbolic';
            this._batteryPill.label.text = bat.charging ? `${bat.pct}% ⚡` : `${bat.pct}%`;
            this._batteryPill.box.visible = true;
        }).catch(() => {});

        // Lê snapshot em memória do Galaxy Hub (zero subprocesso / ADB na tela bloqueada)
        try {
            const gHub = global._shelldeck?.galaxy;
            const g = gHub?.state;
            const phoneLbl = gHub?.getPhoneShortName?.() || 'Celular';
            const parts = [];
            if (g?.s26?.connected && Number.isFinite(g.s26.battery) && g.s26.battery >= 0)
                parts.push(`${phoneLbl} ${g.s26.battery}%`);
            if (g?.buds?.connected && Number.isFinite(g.buds.battery) && g.buds.battery >= 0)
                parts.push(`Buds ${g.buds.battery}%`);
            if (g?.watch?.connected && Number.isFinite(g.watch.battery) && g.watch.battery >= 0)
                parts.push(`Watch ${g.watch.battery}%`);
            if (parts.length > 0) {
                this._galaxyPill.label.text = parts.join(' · ');
                this._galaxyPill.box.visible = true;
            } else {
                this._galaxyPill.box.visible = false;
            }
        } catch (_e) {
            this._galaxyPill.box.visible = false;
        }
    }

    _refreshMedia() {
        if (!this._settings?.get_boolean('lockscreen-show-media')) {
            this._mediaCard.visible = false;
            this._mediaBus = null;
            return;
        }
        try {
            Gio.DBus.session.call(
                'org.freedesktop.DBus',
                '/org/freedesktop/DBus',
                'org.freedesktop.DBus',
                'ListNames',
                null,
                new GLib.VariantType('(as)'),
                Gio.DBusCallFlags.NONE,
                1200,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed) return;
                    let names = [];
                    try {
                        names = conn.call_finish(res).deep_unpack()[0]
                            .filter(n => n.startsWith('org.mpris.MediaPlayer2.'));
                    } catch (_e) {
                        this._mediaCard.visible = false;
                        return;
                    }
                    if (!names.length) {
                        this._mediaBus = null;
                        this._mediaCard.visible = false;
                        return;
                    }
                    this._inspectMprisPlayers(names);
                }
            );
        } catch (_e) {
            this._mediaCard.visible = false;
        }
    }

    _inspectMprisPlayers(names) {
        const reads = names.slice(0, 4).map(bus => new Promise(resolve => {
            Gio.DBus.session.call(
                bus,
                '/org/mpris/MediaPlayer2',
                DBUS_PROPS,
                'GetAll',
                new GLib.Variant('(s)', [MPRIS_IFACE]),
                new GLib.VariantType('(a{sv})'),
                Gio.DBusCallFlags.NONE,
                1200,
                this._cancellable,
                (conn, res) => {
                    try {
                        const props = conn.call_finish(res).deep_unpack()[0];
                        const status = String(props?.PlaybackStatus?.deep_unpack?.() ?? '');
                        const meta = props?.Metadata?.deep_unpack?.() ?? {};
                        const title = String(meta['xesam:title']?.deep_unpack?.() ?? '').trim();
                        const rawArtist = meta['xesam:artist']?.deep_unpack?.();
                        const artist = Array.isArray(rawArtist) ? rawArtist.filter(Boolean).join(', ') : String(rawArtist || '');
                        const artUrl = String(meta['mpris:artUrl']?.deep_unpack?.() ?? '');
                        if ((status === 'Playing' || status === 'Paused') && title) {
                            resolve({bus, status, title, artist, artUrl});
                            return;
                        }
                    } catch (_e) {}
                    resolve(null);
                }
            );
        }));

        Promise.all(reads).then(list => {
            if (this._destroyed || !this._mediaCard) return;
            const valid = list.filter(Boolean);
            const best = valid.find(p => p.status === 'Playing') ?? valid[0] ?? null;
            if (!best) {
                this._mediaBus = null;
                this._mediaCard.visible = false;
                return;
            }
            this._mediaBus = best.bus;
            this._mediaPlaying = best.status === 'Playing';
            this._mediaTitle.text = best.title;
            this._mediaArtist.text = best.artist || (this._mediaPlaying ? 'Reproduzindo' : 'Pausado');
            this._mediaPlayIcon.icon_name = this._mediaPlaying
                ? 'media-playback-pause-symbolic'
                : 'media-playback-start-symbolic';
            this._mediaCard.visible = true;

            if (best.artUrl !== this._mediaArtUrl) {
                this._mediaArtUrl = best.artUrl;
                this._loadMediaArt(best.artUrl);
            }
        }).catch(() => {});
    }

    _loadMediaArt(artUrl) {
        if (!artUrl || !artUrl.startsWith('file://')) {
            this._mediaArt.visible = false;
            this._mediaArtFallback.visible = true;
            return;
        }
        try {
            const path = Gio.File.new_for_uri(artUrl).get_path();
            if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
                this._mediaArt.visible = false;
                this._mediaArtFallback.visible = true;
                return;
            }
            thumbContentAsync(path, 88, 88, 0).then(content => {
                if (this._destroyed || !this._mediaArt || this._mediaArtUrl !== artUrl)
                    return;
                if (content) {
                    this._mediaArt.content = content;
                    this._mediaArt.visible = true;
                    this._mediaArtFallback.visible = false;
                } else {
                    this._mediaArt.visible = false;
                    this._mediaArtFallback.visible = true;
                }
            }).catch(() => {});
        } catch (_e) {
            this._mediaArt.visible = false;
            this._mediaArtFallback.visible = true;
        }
    }

    _mprisCall(method) {
        if (!this._mediaBus || this._destroyed) return;
        try {
            Gio.DBus.session.call(
                this._mediaBus,
                '/org/mpris/MediaPlayer2',
                MPRIS_IFACE,
                method,
                null,
                null,
                Gio.DBusCallFlags.NONE,
                1500,
                null,
                () => {
                    if (this._mprisRefreshId) {
                        GLib.source_remove(this._mprisRefreshId);
                        this._mprisRefreshId = 0;
                    }
                    this._mprisRefreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
                        this._mprisRefreshId = 0;
                        if (!this._destroyed)
                            this._refreshMedia();
                        return GLib.SOURCE_REMOVE;
                    });
                }
            );
        } catch (_e) {}
    }

    // ── Camada 3: Cartão Central de Vidro Líquido (Senha + PAM Nativo) ───
    _buildPromptLayer() {
        this._promptLayer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            visible: false,
        });

        const lockStyle = this._settings?.get_string('lockscreen-style') || 'glass-card';
        const isFloatStyle = lockStyle === 'hyperos-float';

        // Cartão central em vidro fosco estilo iOS / HyperOS (ou layout flutuante limpo sem caixa)
        this._glassCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: isFloatStyle ? 'sd-lock-card sd-lock-card-float' : 'sd-lock-card',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });
        this._glassCard.set_pivot_point(0.5, 0.5);

        // Cabeçalho: Avatar circular + Nome + Saudação
        const header = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-lock-card-header',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._avatarWrap = new St.Bin({
            style_class: 'sd-lock-avatar-ring',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._avatarIcon = new St.Icon({
            icon_name: 'avatar-default-symbolic',
            icon_size: 40,
            style_class: 'sd-lock-avatar-fallback',
        });
        this._avatarWrap.set_child(this._avatarIcon);

        this._userNameLbl = new St.Label({
            text: this._userName,
            style_class: 'sd-lock-user-name',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._greetingLbl = new St.Label({
            text: greetingForNow(),
            style_class: 'sd-lock-user-sub',
            x_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._avatarWrap);
        header.add_child(this._userNameLbl);
        header.add_child(this._greetingLbl);
        this._glassCard.add_child(header);

        // Container que recebe o AuthPrompt nativo do GNOME 51
        this._authSlot = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-lock-auth-slot',
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        this._glassCard.add_child(this._authSlot);

        // Indicador de biometria / autenticação em segundo plano (fprintd / smartcard)
        this._authIndicatorButton = new AuthMenuButton.AuthMenuButtonIndicator({
            accessible_name: 'Métodos de autenticação em segundo plano',
            animateVisibility: true,
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._authIndicatorButton.set_pivot_point(0.5, 0.5);
        this._glassCard.add_child(this._authIndicatorButton);

        this._promptLayer.add_child(this._glassCard);

        // Barra inferior discreta (Voltar · Trocar usuário · Opções · Energia)
        this._bottomBar = new St.BoxLayout({
            style_class: isFloatStyle ? 'sd-lock-bottom-bar sd-lock-bottom-bar-float' : 'sd-lock-bottom-bar',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.END,
            reactive: true,
        });
        this._bottomBar.set_pivot_point(0.5, 1.0);

        this._backBtn = this._makeBottomBtn('go-previous-symbolic', 'Voltar', () => this._showClock());
        this._bottomBar.add_child(this._backBtn);

        this._otherUserButton = this._makeBottomBtn('system-switch-user-symbolic', 'Trocar usuário',
            () => this._otherUserClicked());
        this._otherUserButton.visible = false;
        this._bottomBar.add_child(this._otherUserButton);

        this._authMenuButton = new AuthMenuButton.AuthMenuButton({
            accessible_name: 'Opções de login',
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._authMenuButton.connect('active-item-changed', () => {
            const mech = this._authMenuButton.getActiveItem();
            if (!mech) return;
            this._selectAuthMechanism(mech);
            this._authMenuButton.closeMenu();
        });
        this._bottomBar.add_child(this._authMenuButton);

        if (this._settings?.get_boolean('lockscreen-show-power')) {
            const sep = new St.Widget({style_class: 'sd-lock-bottom-sep', y_align: Clutter.ActorAlign.CENTER});
            this._bottomBar.add_child(sep);

            const suspBtn = this._makeBottomBtn('media-playback-pause-symbolic', 'Suspender',
                () => this._runPowerAction('suspend', suspBtn));
            const rebootBtn = this._makeBottomBtn('system-reboot-symbolic', 'Reiniciar',
                () => this._runPowerAction('restart', rebootBtn));
            const offBtn = this._makeBottomBtn('system-shutdown-symbolic', 'Desligar',
                () => this._runPowerAction('poweroff', offBtn));
            this._bottomBar.add_child(suspBtn);
            this._bottomBar.add_child(rebootBtn);
            this._bottomBar.add_child(offBtn);
        }

        this._promptLayer.add_child(this._bottomBar);
        this._mainBox.add_child(this._promptLayer);
    }

    _makeBottomBtn(iconName, labelText, onClick) {
        const box = new St.BoxLayout({style_class: 'sd-lock-bottom-btn-inner', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({icon_name: iconName, icon_size: 15}));
        const lbl = new St.Label({text: labelText, style_class: 'sd-lock-bottom-btn-lbl', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(lbl);
        const btn = new St.Button({
            style_class: 'sd-lock-bottom-btn',
            can_focus: true,
            reactive: true,
            child: box,
        });
        btn._sdLbl = lbl;
        btn._sdOrigText = labelText;
        btn.connect('clicked', onClick);
        return btn;
    }

    _runPowerAction(kind, btn) {
        const sa = SystemActions.getDefault();
        if (kind === 'suspend') {
            try { sa.activateSuspend(); } catch (_e) {}
            return;
        }
        // Confirmação inline em 2 cliques para Reiniciar / Desligar (evita clique acidental!)
        if (this._confirmPowerAction !== kind) {
            this._clearPowerConfirm();
            this._confirmPowerAction = kind;
            this._confirmPowerBtn = btn;
            btn.add_style_class_name('sd-lock-bottom-btn-danger');
            if (btn._sdLbl) btn._sdLbl.text = 'Confirmar?';
            this._confirmPowerTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                this._confirmPowerTimer = 0;
                this._clearPowerConfirm();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._clearPowerConfirm();
        try {
            if (kind === 'restart') sa.activateRestart();
            else if (kind === 'poweroff') sa.activatePowerOff();
        } catch (_e) {}
    }

    _clearPowerConfirm() {
        if (this._confirmPowerTimer) {
            GLib.source_remove(this._confirmPowerTimer);
            this._confirmPowerTimer = 0;
        }
        if (this._confirmPowerBtn) {
            this._confirmPowerBtn.remove_style_class_name('sd-lock-bottom-btn-danger');
            if (this._confirmPowerBtn._sdLbl)
                this._confirmPowerBtn._sdLbl.text = this._confirmPowerBtn._sdOrigText;
            this._confirmPowerBtn = null;
        }
        this._confirmPowerAction = null;
    }

    _syncUserHeader() {
        if (this._destroyed || !this._userNameLbl) return;
        const realName = this._user?.get_real_name?.();
        this._userNameLbl.text = (realName && realName.trim()) ? realName.trim() : this._userName;
        this._greetingLbl.text = greetingForNow();

        const iconFile = this._user?.get_icon_file?.();
        if (iconFile && iconFile !== this._loadedAvatarPath && GLib.file_test(iconFile, GLib.FileTest.IS_REGULAR)) {
            this._loadedAvatarPath = iconFile;
            const uri = Gio.File.new_for_path(iconFile).get_uri().replace(/"/g, '%22');
            const photo = new St.Widget({
                style_class: 'sd-lock-avatar-photo',
                width: 96,
                height: 96,
                style: `background-image: url("${uri}"); background-size: cover;`,
            });
            this._avatarWrap.set_child(photo);
        }
    }

    // ── Motor Oficial de Autenticação PAM/GDM (AuthPrompt) ───────────────
    _ensureAuthPrompt() {
        if (!this._authPrompt) {
            this._authPrompt = new AuthPrompt.AuthPrompt(
                this._gdmClient,
                AuthPrompt.AuthPromptMode.UNLOCK_ONLY
            );
            // Oculta o cabeçalho duplicado do AuthPrompt (já temos nosso avatar circular + saudação no cartão de vidro)
            if (this._authPrompt._userWell)
                this._authPrompt._userWell.hide();
            this._authPrompt.connect('failed', () => this._fail());
            this._authPrompt.connect('cancelled', () => this._fail());
            this._authPrompt.connect('reset', (ap, resetType) => this._onReset(ap, resetType));
            this._authPrompt.connect('loading', (_ap, isLoading) => {
                if (this._authMenuButton)
                    this._authMenuButton.reactive = !isLoading;
            });
            this._authPrompt.connect('mechanisms-changed', (_ap, info) => this._onMechanismsChanged(info));
            this._authSlot.add_child(this._authPrompt);
        }

        const {verificationStatus} = this._authPrompt;
        const {AuthPromptStatus} = AuthPrompt;
        if (verificationStatus === AuthPromptStatus.NOT_VERIFYING ||
            verificationStatus === AuthPromptStatus.VERIFICATION_CANCELLED ||
            verificationStatus === AuthPromptStatus.VERIFICATION_FAILED) {
            this._authPrompt.reset();
            this._authPrompt.updateSensitivity({
                sensitive: verificationStatus === AuthPromptStatus.NOT_VERIFYING,
            });
        }
        this._updateAuthBlocked();
    }

    _maybeDestroyAuthPrompt() {
        const focus = global.stage.key_focus;
        if (focus === null ||
            (this._authPrompt && this._authPrompt.contains(focus)) ||
            (this._bottomBar && this._bottomBar.contains(focus)))
            this.grab_key_focus();

        if (this._authPrompt) {
            try { this._authPrompt.destroy(); } catch (_e) {}
            this._authPrompt = null;
            this._authIndicatorButton?.clearItems?.();
        }
    }

    _isInputGuarded() {
        if (!this.visible || !this.mapped)
            return true;
        if (GLib.get_monotonic_time() < this._guardUntilUs)
            return true;
        if (Main.screenShield?._shortLightbox?.active || Main.screenShield?._longLightbox?.active)
            return true;
        return false;
    }

    _isIgnoredWakeKey(keyval) {
        if (!keyval) return true;
        // Todas as teclas de hardware XF86 (PowerOff, Sleep, Suspend, WakeUp, Brilho, Volume, Mídia, Touchpad, etc.)
        if (keyval >= 0x10080000 && keyval <= 0x1008ffff)
            return true;
        // Teclas de função F1–F12
        if (keyval >= Clutter.KEY_F1 && keyval <= Clutter.KEY_F12)
            return true;
        return keyval === Clutter.KEY_Shift_L ||
            keyval === Clutter.KEY_Shift_R ||
            keyval === Clutter.KEY_Shift_Lock ||
            keyval === Clutter.KEY_Caps_Lock ||
            keyval === Clutter.KEY_Num_Lock ||
            keyval === Clutter.KEY_Scroll_Lock ||
            keyval === Clutter.KEY_Control_L ||
            keyval === Clutter.KEY_Control_R ||
            keyval === Clutter.KEY_Alt_L ||
            keyval === Clutter.KEY_Alt_R ||
            keyval === Clutter.KEY_ISO_Level3_Shift ||
            keyval === Clutter.KEY_Super_L ||
            keyval === Clutter.KEY_Super_R ||
            keyval === Clutter.KEY_Meta_L ||
            keyval === Clutter.KEY_Meta_R ||
            keyval === Clutter.KEY_Escape ||
            keyval === Clutter.KEY_Print ||
            keyval === Clutter.KEY_Pause;
    }

    _onKeyPress() {
        const [, keyval, , unichar] = this._keyController.get_key();
        if (this._activePage === 'prompt' || (this._promptLayer && this._promptLayer.visible)) {
            if (keyval === Clutter.KEY_Escape) {
                this._escape();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        if (this._isIgnoredWakeKey(keyval) || this._isInputGuarded())
            return Clutter.EVENT_PROPAGATE;

        this._showPrompt(`key:${keyval}`);

        if (GLib.unichar_isgraph(unichar))
            this._authPrompt?.startPreemptiveInput?.(unichar);

        return Clutter.EVENT_PROPAGATE;
    }

    _selectAuthMechanism(authMechanism) {
        const oldMechanism = this._selectedAuthMechanism;
        if (authMechanism === oldMechanism)
            return;
        if (!this._authPrompt?.selectMechanism?.(authMechanism)) {
            this._authMenuButton?.setActiveItem?.(oldMechanism);
            return;
        }
        this._selectedAuthMechanism = authMechanism;
    }

    _onMechanismsChanged({mechanisms, selectedMechanism}) {
        this._authMenuButton?.clearItems?.({sectionName: PRIMARY_UNLOCK_METHOD_SECTION_NAME});
        this._authIndicatorButton?.clearItems?.();
        if (!mechanisms?.length)
            return;
        for (const m of mechanisms) {
            if (m.selectable) {
                this._authMenuButton?.addItem?.({
                    sectionName: PRIMARY_UNLOCK_METHOD_SECTION_NAME,
                    ...m,
                });
            } else {
                this._authIndicatorButton?.addItem?.(m);
            }
        }
        if (selectedMechanism && Object.keys(selectedMechanism).length > 0)
            this._authMenuButton?.setActiveItem?.(selectedMechanism);
        this._authIndicatorButton?.updateDescriptionLabel?.();
    }

    _onReset(_authPrompt, resetType) {
        let userName;
        if (resetType !== AuthPrompt.ResetType.DONT_PROVIDE_USERNAME) {
            this._authPrompt?.setUser?.(this._user);
            if (this._authPrompt?._userWell)
                this._authPrompt._userWell.hide();
            userName = this._userName;
        } else {
            userName = null;
        }
        this._authPrompt?.begin?.({userName});
    }

    _fail() {
        this._showClock();
        this.emit('failed');
    }

    _escape() {
        if (this._authPrompt && this.allowCancel)
            this._authPrompt.cancel();
        else if (this._activePage === 'prompt')
            this._showClock();
    }

    // ── Transições Fluídas Relógio Limpo ↔ Vidro da Senha ─────────────────
    _showClockImmediate() {
        this._clearPowerConfirm();
        try { this._adjustment.remove_transition('value'); } catch (_e) {}
        this._activePage = 'clock';
        this._adjustment.value = 0;
        this._setTransitionProgress(0);
        this._maybeDestroyAuthPrompt();
    }

    _showClock() {
        this._clearPowerConfirm();
        if (this._activePage === 'clock')
            return;
        this._activePage = 'clock';
        this._adjustment.ease(0, {
            duration: CROSSFADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!this._destroyed && this._activePage === 'clock')
                    this._maybeDestroyAuthPrompt();
            },
        });
    }

    _showPrompt(reason = 'unknown') {
        console.log(`[meny] Tela de Bloqueio -> senha (${reason})`);
        if (this._promptLayer)
            this._promptLayer.visible = true;
        this._ensureAuthPrompt();
        if (this._activePage === 'prompt') {
            this._authPrompt?._entry?.grab_key_focus?.();
            return;
        }
        this._activePage = 'prompt';
        if (!this.visible) {
            this._adjustment.value = 1;
            this._authPrompt?._entry?.grab_key_focus?.();
            return;
        }
        this._adjustment.ease(1, {
            duration: CROSSFADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                if (!this._destroyed && this._activePage === 'prompt')
                    this._authPrompt?._entry?.grab_key_focus?.();
            },
        });
    }

    _setTransitionProgress(progress) {
        const p = Math.max(0, Math.min(1, progress));
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const {reducedMotion} = St.Settings.get();
        const useMotion = reducedMotion !== St.ReducedMotion.REDUCE;

        this._updateBackgroundEffects(p);

        const clockVis = p < 0.995;
        const promptVis = p > 0 || this._activePage === 'prompt';

        this._clockLayer.visible = clockVis;
        this._widgetsDock.visible = clockVis;
        this._promptLayer.visible = promptVis;

        // Relógio recua suavemente para cima
        this._clockLayer.set({
            opacity: Math.round(255 * Math.max(0, 1 - p * 1.35)),
            ...(useMotion ? {
                scale_x: 1.0 - 0.07 * p,
                scale_y: 1.0 - 0.07 * p,
                translation_y: -30 * p * scaleFactor,
            } : {}),
        });

        // Widgets sutis descem e desaparecem suavemente
        this._widgetsDock.set({
            opacity: Math.round(255 * Math.max(0, 1 - p * 1.6)),
            ...(useMotion ? {
                translation_y: 26 * p * scaleFactor,
            } : {}),
        });

        // Cartão de vidro da senha surge suave no centro
        this._glassCard.set({
            opacity: Math.round(255 * p),
            ...(useMotion ? {
                scale_x: 0.93 + 0.07 * p,
                scale_y: 0.93 + 0.07 * p,
                translation_y: 22 * (1 - p) * scaleFactor,
            } : {}),
        });

        this._bottomBar.set({
            opacity: Math.round(255 * p),
            ...(useMotion ? {
                translation_y: 16 * (1 - p) * scaleFactor,
            } : {}),
        });

        this._authIndicatorButton.set({
            opacity: Math.round(255 * p),
        });

        this._updateUserSwitchVisibility();
    }

    _swipeBegin(tracker, monitor) {
        if (monitor !== Main.layoutManager.primaryIndex)
            return;
        if (this._activePage === 'clock' && this._isInputGuarded())
            return;
        this._adjustment.remove_transition('value');
        if (this._promptLayer)
            this._promptLayer.visible = true;
        this._ensureAuthPrompt();
        const progress = this._adjustment.value;
        const mon = Main.layoutManager.primaryMonitor;
        tracker.confirmSwipe(
            Math.max(300, (mon?.height ?? 900) * 0.45),
            [0, 1],
            progress,
            Math.round(progress)
        );
    }

    _swipeUpdate(_tracker, progress) {
        this._adjustment.value = Math.max(0, Math.min(1, progress));
    }

    _swipeEnd(_tracker, duration, endProgress) {
        this._activePage = endProgress ? 'prompt' : 'clock';
        this._adjustment.ease(endProgress, {
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            duration,
            onComplete: () => {
                if (this._activePage === 'clock')
                    this._maybeDestroyAuthPrompt();
                else if (!this._destroyed)
                    this._authPrompt?._entry?.grab_key_focus?.();
            },
        });
    }

    _otherUserClicked() {
        if (this._authPrompt) {
            this._authPrompt.connect('destroy', () => Gdm.goto_login_session_sync(null));
            this._authPrompt.cancel();
        } else {
            Gdm.goto_login_session_sync(null);
        }
    }

    _updateUserSwitchVisibility() {
        if (!this._otherUserButton) return;
        this._otherUserButton.visible = Boolean(
            this._userManager?.can_switch?.() &&
            this._userManager?.has_multiple_users &&
            this._screenSaverSettings?.get_boolean('user-switch-enabled') &&
            !this._lockdownSettings?.get_boolean('disable-user-switching') &&
            this._promptLayer?.visible
        );
    }

    _updateAuthBlocked() {
        try {
            this._authPrompt?.setAuthBlocked?.(Main.timeLimitsManager?.shouldLockSession ?? false);
        } catch (_e) {}
    }

    // ── Contrato Público do ScreenShield ──────────────────────────────────
    cancel() {
        this._guardUntilUs = GLib.get_monotonic_time() + 700_000;
        if (this._authPrompt)
            this._authPrompt.cancel();
        else
            this._showClockImmediate();
    }

    finish(onComplete) {
        if (!this._authPrompt) {
            onComplete();
            return;
        }
        this._authPrompt.finish(onComplete);
    }

    open() {
        this._guardUntilUs = GLib.get_monotonic_time() + 650_000;
        this._showClockImmediate();
        this.show();
        if (this._isModal)
            return true;
        const grab = Main.pushModal(Main.uiGroup, {actionMode: Shell.ActionMode.UNLOCK_SCREEN});
        this._grab = grab;
        this._isModal = true;
        this.grab_key_focus();
        return true;
    }

    activate() {
        this._showPrompt('activate');
    }

    popModal() {
        if (this._isModal) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
            this._isModal = false;
        }
    }

    _onDestroy() {
        this._destroyed = true;
        this._clearPowerConfirm();
        this.popModal();
        try { this._cancellable?.cancel(); } catch (_e) {}
        if (this._tickId) { GLib.source_remove(this._tickId); this._tickId = 0; }
        if (this._mediaPollId) { GLib.source_remove(this._mediaPollId); this._mediaPollId = 0; }
        if (this._mprisRefreshId) { GLib.source_remove(this._mprisRefreshId); this._mprisRefreshId = 0; }
        if (this._idleWatchId) {
            try { this._idleMonitor?.remove_watch(this._idleWatchId); } catch (_e) {}
            this._idleWatchId = 0;
        }
        try { St.ThemeContext.get_for_stage(global.stage).disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.timeLimitsManager?.disconnectObject(this); } catch (_e) {}
        try { Main.messageTray?.disconnectObject(this); } catch (_e) {}
        try { Main.screenShield?._loginManager?.disconnectObject(this); } catch (_e) {}
        try { Main.screenShield?.disconnectObject(this); } catch (_e) {}
        try { this._screenSaverSettings?.disconnectObject(this); } catch (_e) {}
        try { this._lockdownSettings?.disconnectObject(this); } catch (_e) {}
        try { this._user?.disconnectObject(this); } catch (_e) {}
        for (const mgr of this._bgManagers) {
            try { mgr.destroy(); } catch (_e) {}
        }
        this._bgManagers = [];
        try { this._swipeTracker?.destroy(); } catch (_e) {}
        this._swipeTracker = null;
        this._gdmClient = null;
    }
});

/**
 * Controlador da Tela de Bloqueio ShellDeck com 3 estilos selecionáveis:
 * - 'glass-card': iOS / HyperOS — Cartão de Vidro Líquido + Relógio Profundidade + Widgets
 * - 'hyperos-float': iOS / HyperOS — Flutuante Limpo (sem caixa) + Relógio Profundidade + Widgets
 * - 'whitesur-depth': WhiteSur Clássico (UnlockDialog nativo) + Overlay do Relógio Profundidade
 * Mantém fallback automático para a tela padrão do GNOME se qualquer exceção ocorrer.
 */
export class ShellDeckLockScreenController {
    constructor(settings, extDir) {
        this._settings = settings;
        this._extDir = extDir;
        this._destroyed = false;
        this._origUnlockDialog = null;
        this._proxyCtor = null;
        this._legacyClock = null;
        this._legacyMounted = false;
    }

    _wantsCustomDialog() {
        if (!this._settings?.get_boolean('desktop-clock-lockscreen'))
            return false;
        const style = this._settings.get_string('lockscreen-style') || 'glass-card';
        return style !== 'whitesur-depth';
    }

    _wantsLegacyDepthClock() {
        if (!this._settings?.get_boolean('desktop-clock-lockscreen'))
            return false;
        const style = this._settings.get_string('lockscreen-style') || 'glass-card';
        return style === 'whitesur-depth';
    }

    enable() {
        this._destroyed = false;
        const self = this;

        try { this._legacyClock?.destroy(); } catch (_e) {}
        this._legacyClock = new LockScreenClockController(this._settings, this._extDir);

        if (!this._origUnlockDialog && Main.sessionMode.unlockDialog)
            this._origUnlockDialog = Main.sessionMode.unlockDialog;

        if (!this._proxyCtor && this._origUnlockDialog) {
            const origCtor = this._origUnlockDialog;
            this._proxyCtor = function ShellDeckUnlockDialogProxy(parentActor) {
                const style = self._settings?.get_string('lockscreen-style') || 'glass-card';
                if (!self._destroyed && self._wantsCustomDialog()) {
                    try {
                        console.log(`[meny] Tela de Bloqueio ShellDeck aberta (estilo=${style})`);
                        return new ShellDeckUnlockDialog(parentActor, self._settings, self._extDir);
                    } catch (e) {
                        console.error(`[meny] Falha na Tela de Bloqueio ShellDeck, usando padrão do GNOME: ${e}\n${e?.stack ?? ''}`);
                    }
                }
                console.log(`[meny] Tela de Bloqueio padrão GNOME aberta (estilo=${style})`);
                return new origCtor(parentActor);
            };
        }

        this._settings?.connectObject(
            'changed::desktop-clock-lockscreen', () => this.syncSessionMode(),
            'changed::lockscreen-style', () => this.syncSessionMode(),
            this
        );
        this.syncSessionMode();
        if (Main.sessionMode.currentMode === 'unlock-dialog')
            this.onLocked();
    }

    // Reaplica sempre que o SessionMode volta para 'user' (pois popMode('unlock-dialog') restaura unlockDialog)
    syncSessionMode() {
        if (this._destroyed || !this._origUnlockDialog || !this._proxyCtor)
            return;
        if (this._wantsCustomDialog()) {
            if (Main.sessionMode.currentMode === 'user' && Main.sessionMode.unlockDialog !== this._proxyCtor)
                Main.sessionMode.unlockDialog = this._proxyCtor;
        } else {
            if (Main.sessionMode.unlockDialog === this._proxyCtor)
                Main.sessionMode.unlockDialog = this._origUnlockDialog;
        }
    }

    onLocked() {
        if (this._destroyed)
            return;
        if (this._wantsLegacyDepthClock()) {
            if (!this._legacyMounted) {
                this._legacyMounted = true;
                this._legacyClock?.mount();
            }
        } else if (this._legacyMounted) {
            this._legacyMounted = false;
            this._legacyClock?.unmount();
        }
    }

    onUnlocked() {
        this._legacyMounted = false;
        this._legacyClock?.unmount();
        this.syncSessionMode();
    }

    destroy() {
        this._destroyed = true;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this._legacyClock?.destroy(); } catch (_e) {}
        this._legacyClock = null;
        if (this._proxyCtor && Main.sessionMode.unlockDialog === this._proxyCtor)
            Main.sessionMode.unlockDialog = this._origUnlockDialog;
        this._proxyCtor = null;
    }
}
