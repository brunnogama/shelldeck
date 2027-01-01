// Ilha Dinâmica no Topo ("Live Pill") — pílula central em vidro fosco (gnome-blur)
// que só aparece quando algo está acontecendo ao vivo: Reunião, Pomodoro, Download, Mídia ou Flash Galaxy.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {RoundedBlur} from './blur.js';
import {getFotosSyncStatusPath, openInFotos, readFotosSyncStatus} from './fotosBridge.js';

const MPRIS_IFACE = 'org.mpris.MediaPlayer2.Player';
const IGNORED_MIC_STREAMS = /^(gnome-shell|parec|shelldeck[-_a-z0-9]*|peak[-_ ]?detect|pavucontrol|pw-record|easyeffects|pulseeffects)$/i;

export class LivePillController {
    constructor(settings, getManager) {
        this._settings = settings;
        this._getManager = getManager;
        this._destroyed = false;

        this._wrap = null;
        this._blur = null;
        this._bgCanvas = null;
        this._eqCanvas = null;
        this._ringCanvas = null;
        this._icon = null;
        this._titleLbl = null;
        this._metaLbl = null;
        this._controls = null;
        this._pomoCtrls = null;
        this._meetCtrls = null;
        this._privacyCtrls = null;
        this._qtCtrls = null;
        this._qtPresetCtrls = null;
        this._privacyDots = null;
        this._micDot = null;
        this._camDot = null;
        this._screenDot = null;
        this._hover = false;
        this._showPresets = false;
        this._hasLaidOut = false;

        this._pollId = 0;
        this._animId = 0;
        this._flashTimer = 0;
        this._layoutId = 0;
        this._qtTimerId = 0;
        this._qtTotal = 0;
        this._qtLeft = 0;
        this._qtEndMs = 0;
        this._qtRunning = false;
        this._qtLabel = 'Timer';
        this._pendingQtDoneLabel = null;
        this._phase = 0;

        this._flash = null;  // {icon, title, meta, color}
        this._contextual = null; // {icon, title, meta, color, onClick}
        this._tasks = new Map(); // id -> {icon, title, meta, progress, color, onClick, indeterminate}
        this._activeTask = null;
        this._media = null;  // {bus, title, playing}
        this._currentMode = null;
        this._progress = 0;
        this._accent = '#64d2ff';
        this._locked = false;
        this._suppressed = false;
    }

    setSuppressed(suppressed) {
        this._suppressed = Boolean(suppressed);
        if (this._suppressed)
            this._setVisible(false);
        else
            this._sync();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._flash = null;
            this._setVisible(false);
        } else {
            if (this._pendingQtDoneLabel) {
                const done = this._pendingQtDoneLabel;
                this._pendingQtDoneLabel = null;
                this.flash('alarm-symbolic', `${done} concluído!`, 'Tempo esgotado', '#30d158', 6);
            }
            this._pollLive();
        }
    }

    enable() {
        this._destroyed = false;
        this._build();

        this._settings.connectObject(
            'changed::live-pill-enabled', () => this._sync(),
            'changed::live-pill-progress-enabled', () => this._sync(),
            this
        );
        Main.overview.connectObject(
            'showing', () => this._setVisible(false),
            'hidden', () => this._sync(),
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => this._layout(), this);
        Main.panel.connectObject('notify::allocation', () => this._layout(), this);
        Main.panel._centerBox?.connectObject('notify::allocation', () => this._layout(), this);
        Main.panel._rightBox?.connectObject('notify::allocation', () => this._layout(), this);

        this._unsubGalaxy = global._shelldeck?.galaxy?.subscribe?.(st => {
            if (this._destroyed) return;
            if (st.focusActive !== this._lastFocus) {
                this._lastFocus = st.focusActive;
                if (st.focusActive)
                    this.flash('notifications-disabled-symbolic', 'Modo Foco Ecossistema', 'DND + ANC ativados', '#64d2ff');
            }
        });

        this._startFotosSyncMonitor();

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._pollLive();
            return GLib.SOURCE_CONTINUE;
        });
        this._pollLive();
    }

    flash(iconName, title, meta = '', color = '#64d2ff', secs = 4) {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('live-pill-enabled'))
            return;
        this._flash = {icon: iconName, title, meta, color};
        if (this._flashTimer)
            GLib.source_remove(this._flashTimer);
        this._flashTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._flashTimer = 0;
            this._flash = null;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
        this._sync();
    }

    setContextual(info) {
        if (this._destroyed)
            return;
        const prev = this._contextual;
        if (!info) {
            if (!prev)
                return;
            this._contextual = null;
            this._sync();
            return;
        }
        if (prev && prev.icon === info.icon && prev.title === info.title &&
            prev.meta === info.meta && prev.color === info.color)
            return;
        this._contextual = {
            icon: info.icon || 'x-office-calendar-symbolic',
            title: info.title || '',
            meta: info.meta || '',
            color: info.color || '#64d2ff',
            onClick: info.onClick || null,
        };
        this._sync();
    }

    setTask(id, {icon = 'emblem-synchronizing-symbolic', title = '', meta = '', progress = null, color = '#93c5fd', onClick = null} = {}) {
        if (this._destroyed || !id)
            return;
        if (id !== 'screenshare' && !this._settings.get_boolean('live-pill-progress-enabled'))
            return;
        const indeterminate = progress === null || !Number.isFinite(progress);
        const clamped = indeterminate ? 0.45 : Math.max(0.04, Math.min(1, progress));
        this._tasks.set(id, {icon, title, meta, progress: clamped, indeterminate, color, onClick});
        this._sync();
    }

    clearTask(id, doneFlash = null) {
        if (this._destroyed || !id)
            return;
        const existed = this._tasks.delete(id);
        if (doneFlash && existed && !this._locked && !Main.sessionMode.isLocked) {
            this.flash(
                doneFlash.icon || 'emblem-ok-symbolic',
                doneFlash.title || 'Concluído',
                doneFlash.meta || '',
                doneFlash.color || '#6ee7b7',
                doneFlash.secs || 3
            );
        } else {
            this._sync();
        }
    }

    _build() {
        const wrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-live-pill-wrap',
            reactive: true,
            visible: false,
        });

        this._bgCanvas = new St.DrawingArea({x_expand: true, y_expand: true, reactive: false});
        this._bgCanvas.connect('repaint', area => this._drawBg(area));
        wrap.add_child(this._bgCanvas);

        const row = new St.BoxLayout({style_class: 'sd-live-pill-row', y_align: Clutter.ActorAlign.CENTER});
        this._icon = new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
        this._eqCanvas = new St.DrawingArea({width: 20, height: 14, y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._eqCanvas.connect('repaint', area => this._drawEq(area));
        this._ringCanvas = new St.DrawingArea({width: 16, height: 16, y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._ringCanvas.connect('repaint', area => this._drawRing(area));

        this._titleLbl = new St.Label({text: '', style_class: 'sd-live-pill-title', y_align: Clutter.ActorAlign.CENTER});
        this._titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._metaLbl = new St.Label({text: '', style_class: 'sd-live-pill-meta', y_align: Clutter.ActorAlign.CENTER});

        const mkCtrl = (ic, tip, cb) => {
            const b = new St.Button({
                style_class: 'button sd-live-pill-btn',
                can_focus: true,
                accessible_name: tip,
                child: new St.Icon({icon_name: ic, icon_size: 12}),
            });
            b.connect('clicked', cb);
            return b;
        };

        this._controls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._controls.add_child(mkCtrl('media-skip-backward-symbolic', 'Faixa anterior', () => this._mprisCall('Previous')));
        this._controls.add_child(mkCtrl('media-playback-pause-symbolic', 'Reproduzir / Pausar', () => this._mprisCall('PlayPause')));
        this._controls.add_child(mkCtrl('media-skip-forward-symbolic', 'Próxima faixa', () => this._mprisCall('Next')));

        this._pomoCtrls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._pomoToggleIco = new St.Icon({icon_name: 'media-playback-pause-symbolic', icon_size: 12});
        const pomoToggleBtn = new St.Button({
            style_class: 'button sd-live-pill-btn',
            can_focus: true,
            accessible_name: 'Pausar / Retomar Pomodoro',
            child: this._pomoToggleIco,
        });
        pomoToggleBtn.connect('clicked', () => {
            this._findApplet('pomodoro')?._toggleRun?.();
            this._sync();
        });
        this._pomoCtrls.add_child(pomoToggleBtn);
        this._pomoCtrls.add_child(mkCtrl('alarm-symbolic', 'Abrir Pomodoro', () => this._findApplet('pomodoro')?.menu?.toggle?.()));

        this._meetCtrls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._meetCtrls.add_child(mkCtrl('microphone-sensitivity-muted-symbolic', 'Silenciar / Ativar microfone', () => {
            global._shelldeck?.audioDeck?.toggleMicMute?.();
        }));
        this._meetCtrls.add_child(mkCtrl('camera-video-symbolic', 'Abrir Reunião', () => this._findApplet('reuniao')?.menu?.toggle?.()));

        this._privacyCtrls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._privacyCtrls.add_child(mkCtrl('microphone-sensitivity-muted-symbolic', 'Silenciar / Ativar microfone', () => {
            global._shelldeck?.audioDeck?.toggleMicMute?.();
            this._sync();
        }));
        this._privacyCtrls.add_child(mkCtrl('audio-volume-high-symbolic', 'Abrir Som / Audio Deck', () => {
            this._findApplet('sound')?.menu?.toggle?.();
        }));

        this._qtCtrls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._qtToggleIco = new St.Icon({icon_name: 'media-playback-pause-symbolic', icon_size: 12});
        const qtToggleBtn = new St.Button({
            style_class: 'button sd-live-pill-btn',
            can_focus: true,
            accessible_name: 'Pausar / Retomar timer rápido',
            child: this._qtToggleIco,
        });
        qtToggleBtn.connect('clicked', () => this._toggleQuickTimer());
        this._qtCtrls.add_child(qtToggleBtn);
        this._qtCtrls.add_child(mkCtrl('list-add-symbolic', '+5 minutos', () => this._addQuickTimerMinutes(5)));
        this._qtCtrls.add_child(mkCtrl('window-close-symbolic', 'Cancelar timer', () => this.stopQuickTimer()));

        this._qtPresetCtrls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        for (const mins of [5, 15, 25]) {
            const pb = new St.Button({
                style_class: 'button sd-live-pill-preset',
                label: `${mins}m`,
                can_focus: true,
            });
            pb.connect('clicked', () => {
                this._showPresets = false;
                this.startQuickTimer(mins, `Timer ${mins}m`);
            });
            this._qtPresetCtrls.add_child(pb);
        }

        // Pontos de privacidade (estilo macOS/iOS: Laranja = Mic, Verde = Câmera, Roxo = Tela)
        this._privacyDots = new St.BoxLayout({style_class: 'sd-live-pill-pdots', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._micDot = new St.Widget({style_class: 'sd-pdot sd-pdot-mic', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._camDot = new St.Widget({style_class: 'sd-pdot sd-pdot-cam', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._screenDot = new St.Widget({style_class: 'sd-pdot sd-pdot-screen', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._privacyDots.add_child(this._micDot);
        this._privacyDots.add_child(this._camDot);
        this._privacyDots.add_child(this._screenDot);

        row.add_child(this._icon);
        row.add_child(this._eqCanvas);
        row.add_child(this._ringCanvas);
        row.add_child(this._titleLbl);
        row.add_child(this._metaLbl);
        row.add_child(this._privacyDots);
        row.add_child(this._controls);
        row.add_child(this._pomoCtrls);
        row.add_child(this._meetCtrls);
        row.add_child(this._privacyCtrls);
        row.add_child(this._qtCtrls);
        row.add_child(this._qtPresetCtrls);
        wrap.add_child(row);

        wrap.connect('enter-event', () => {
            this._hover = true;
            this._syncControls();
            this._layout();
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('leave-event', () => {
            this._hover = false;
            this._showPresets = false;
            this._syncControls();
            this._layout();
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('button-press-event', (_a, ev) => {
            const btn = ev.get_button();
            let src = ev.get_source();
            while (src && src !== wrap) {
                if (src instanceof St.Button) return Clutter.EVENT_PROPAGATE;
                src = src.get_parent();
            }
            if (btn === 3) {
                // Clique direito revela presets de Timer Rápido (5m / 15m / 25m) direto na pílula
                this._showPresets = !this._showPresets;
                this._syncControls();
                this._layout();
                return Clutter.EVENT_STOP;
            }
            if (btn !== 1) return Clutter.EVENT_PROPAGATE;
            if (this._currentMode === 'task' && this._activeTask?.onClick) {
                try { this._activeTask.onClick(); } catch (_e) {}
            } else if (this._currentMode === 'contextual' && this._contextual?.onClick) {
                try { this._contextual.onClick(); } catch (_e) {}
            } else if (this._currentMode === 'media')
                this._mprisCall('PlayPause');
            else if (this._currentMode === 'quicktimer')
                this._toggleQuickTimer();
            else if (this._currentMode === 'privacy')
                this._findApplet('sound')?.menu?.toggle?.();
            else if (this._currentMode === 'pomodoro')
                this._findApplet('pomodoro')?._toggleRun?.();
            else if (this._currentMode === 'meeting')
                this._findApplet('reuniao')?.menu?.toggle?.();
            else if (this._currentMode === 'download')
                this._findApplet('downloads')?.menu?.toggle?.();
            return Clutter.EVENT_STOP;
        });

        Main.layoutManager.addChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        const uiGroup = Main.layoutManager.uiGroup;
        if (Main.layoutManager.panelBox?.get_parent() === uiGroup)
            uiGroup.set_child_above_sibling(wrap, Main.layoutManager.panelBox);
        this._wrap = wrap;
        wrap.connect('notify::allocation', () => {
            if (this._destroyed || !this._blur || !wrap.visible)
                return;
            try {
                const [ax, ay] = wrap.get_transformed_position();
                const [aw, ah] = wrap.get_transformed_size();
                this._blur.layout(ax, ay, aw, ah);
            } catch (_e) {}
        });
        try {
            this._blur = new RoundedBlur(wrap, 16, {blurRadius: 20, brightness: 0.90});
            this._blur._root.visible = false;
        } catch (_e) {}
    }

    _findApplet(id) {
        return this._getManager?.()?.applets?.find(a => a.appletId === id) ?? null;
    }

    _pollLive() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('live-pill-enabled')) {
            this._setVisible(false);
            return;
        }
        if (this._fotosWasInFlight)
            this._syncFotosStatus();
        // Verifica MPRIS tocando de forma assíncrona leve
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames',
            null, null, Gio.DBusCallFlags.NONE, 1500, null, (conn, res) => {
                if (this._destroyed) return;
                try {
                    const [names] = conn.call_finish(res).deep_unpack();
                    const players = names.filter(n => n.startsWith('org.mpris.MediaPlayer2.') && !n.includes('playerctld'));
                    if (!players.length) {
                        this._media = null;
                        this._sync();
                        return;
                    }
                    let checked = 0;
                    let playingFound = null;
                    for (const bus of players.slice(0, 4)) {
                        Gio.DBus.session.call(
                            bus, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'GetAll',
                            new GLib.Variant('(s)', [MPRIS_IFACE]), null, Gio.DBusCallFlags.NONE, 1500, null,
                            (c2, r2) => {
                                checked++;
                                if (!this._destroyed && !playingFound) {
                                    try {
                                        const [props] = c2.call_finish(r2).deep_unpack();
                                        const st = props.PlaybackStatus?.deep_unpack?.() ?? '';
                                        if (st === 'Playing') {
                                            const md = props.Metadata?.deep_unpack?.() ?? {};
                                            const title = md['xesam:title']?.deep_unpack?.() ?? '';
                                            const artists = md['xesam:artist']?.deep_unpack?.();
                                            const artist = Array.isArray(artists) ? artists[0] : '';
                                            playingFound = {
                                                bus,
                                                title: title || 'Reproduzindo',
                                                artist: artist || '',
                                                playing: true,
                                            };
                                        }
                                    } catch (_e) {}
                                }
                                if (checked >= Math.min(players.length, 4) && !this._destroyed) {
                                    this._media = playingFound;
                                    this._sync();
                                }
                            }
                        );
                    }
                } catch (_e) {
                    this._sync();
                }
            }
        );
    }

    _mprisCall(method) {
        if (!this._media?.bus) return;
        try {
            Gio.DBus.session.call(
                this._media.bus, '/org/mpris/MediaPlayer2', MPRIS_IFACE, method,
                null, null, Gio.DBusCallFlags.NONE, 1500, null, null
            );
        } catch (_e) {}
    }

    startQuickTimer(minutes = 15, label = 'Timer') {
        const secs = Math.max(10, Math.round(minutes * 60));
        this._qtTotal = secs;
        this._qtLeft = secs;
        this._qtEndMs = Date.now() + secs * 1000;
        this._qtLabel = label || 'Timer';
        this._qtRunning = true;
        this._pendingQtDoneLabel = null;
        this._ensureQuickTimerLoop();
        this._sync();
    }

    _toggleQuickTimer() {
        if (this._qtTotal <= 0)
            return;
        if (this._qtRunning) {
            if (this._qtEndMs > 0)
                this._qtLeft = Math.max(0, Math.ceil((this._qtEndMs - Date.now()) / 1000));
            this._qtEndMs = 0;
            this._qtRunning = false;
            if (this._qtTimerId) {
                GLib.source_remove(this._qtTimerId);
                this._qtTimerId = 0;
            }
        } else {
            this._qtRunning = true;
            this._qtEndMs = Date.now() + this._qtLeft * 1000;
            this._ensureQuickTimerLoop();
        }
        this._sync();
    }

    _addQuickTimerMinutes(mins) {
        if (this._qtTotal <= 0)
            return;
        const add = Math.round(mins * 60);
        if (this._qtRunning && this._qtEndMs > 0) {
            this._qtEndMs += add * 1000;
            this._qtLeft = Math.max(0, Math.ceil((this._qtEndMs - Date.now()) / 1000));
        } else {
            this._qtLeft += add;
        }
        this._qtTotal = Math.max(this._qtTotal, this._qtLeft);
        this._sync();
    }

    stopQuickTimer() {
        if (this._qtTimerId) {
            GLib.source_remove(this._qtTimerId);
            this._qtTimerId = 0;
        }
        this._qtTotal = 0;
        this._qtLeft = 0;
        this._qtEndMs = 0;
        this._qtRunning = false;
        this._pendingQtDoneLabel = null;
        this._sync();
    }

    _ensureQuickTimerLoop() {
        if (this._qtTimerId || this._destroyed)
            return;
        this._qtTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (this._destroyed || !this._qtRunning || this._qtTotal <= 0) {
                this._qtTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            // Usa relógio real (Date.now) para sobreviver a suspensão e carga alta sem atraso
            this._qtLeft = this._qtEndMs > 0
                ? Math.max(0, Math.ceil((this._qtEndMs - Date.now()) / 1000))
                : Math.max(0, this._qtLeft - 1);
            if (this._qtLeft === 0) {
                const doneLabel = this._qtLabel;
                this._qtTimerId = 0;
                this._qtTotal = 0;
                this._qtEndMs = 0;
                this._qtRunning = false;
                if (this._locked || Main.sessionMode.isLocked)
                    this._pendingQtDoneLabel = doneLabel;
                else
                    this.flash('alarm-symbolic', `${doneLabel} concluído!`, 'Tempo esgotado', '#30d158', 6);
                try { Main.notify('ShellDeck', `${doneLabel} concluído!`); } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            }
            if (!this._locked && !Main.sessionMode.isLocked)
                this._sync();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _detectPrivacyState(reuniao) {
        let micApp = '';
        let micActive = false;
        try {
            const ctrl = Volume.getMixerControl();
            const outputs = ctrl?.get_source_outputs?.() ?? [];
            const ignoredAppIds = new Set([
                'org.gnome.volumecontrol', 'org.pulseaudio.pavucontrol',
                'com.github.wwmm.easyeffects', 'org.pipewire.helvum',
            ]);
            for (const s of outputs) {
                if (s.is_event_stream?.())
                    continue;
                const appId = (s.get_application_id?.() || '').toLowerCase();
                if (appId && ignoredAppIds.has(appId))
                    continue;
                const name = (s.get_name?.() || '').trim();
                const desc = (s.get_description?.() || '').toLowerCase();
                if (!name || IGNORED_MIC_STREAMS.test(name) || desc.includes('monitor') || desc.includes('peak detect'))
                    continue;
                // Verifica se o dispositivo de origem é um monitor de saída (captura de áudio do desktop)
                try {
                    const dev = ctrl.lookup_device_from_stream?.(s);
                    const devInfo = `${dev?.get_origin?.() || ''} ${dev?.get_description?.() || ''} ${dev?.get_name?.() || ''}`.toLowerCase();
                    if (devInfo.includes('monitor of') || devInfo.includes('monitor de') || devInfo.includes('.monitor'))
                        continue;
                } catch (_e) {}
                micActive = true;
                micApp = name;
                break;
            }
        } catch (_e) {}

        const camActive = Boolean(reuniao?._cameraActive);
        const qs = Main.panel?.statusArea?.quickSettings;
        const screenActive = Boolean(
            global._shelldeck?.screenShareGuard?._isSharingNow?.() ||
            qs?._remoteAccess?.visible ||
            qs?._screenRecording?.visible ||
            Main.panel?.statusArea?.screenSharing?.visible ||
            Main.panel?.statusArea?.screenRecording?.visible
        );
        return {micActive, micApp, camActive, screenActive};
    }

    _syncControls() {
        const showPresets = this._showPresets;
        if (this._qtPresetCtrls)
            this._qtPresetCtrls.visible = showPresets;
        if (this._controls)
            this._controls.visible = !showPresets && this._hover && this._currentMode === 'media';
        if (this._pomoCtrls)
            this._pomoCtrls.visible = !showPresets && this._hover && this._currentMode === 'pomodoro';
        if (this._meetCtrls)
            this._meetCtrls.visible = !showPresets && this._hover && this._currentMode === 'meeting';
        if (this._privacyCtrls)
            this._privacyCtrls.visible = !showPresets && this._hover && this._currentMode === 'privacy';
        if (this._qtCtrls)
            this._qtCtrls.visible = !showPresets && this._hover && this._currentMode === 'quicktimer';
    }

    _allowSpringMotion() {
        try {
            const st = St.Settings.get();
            if (!st.enable_animations)
                return false;
            if (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE)
                return false;
        } catch (_e) {}
        return true;
    }

    _sync() {
        if (this._destroyed || !this._wrap) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (this._locked || Main.sessionMode.isLocked || this._suppressed ||
            !this._settings.get_boolean('live-pill-enabled') || Main.overview.visible || mon?.inFullscreen) {
            this._setVisible(false);
            return;
        }

        const pomo = this._findApplet('pomodoro');
        const reuniao = this._findApplet('reuniao');
        const dl = this._findApplet('downloads');
        const priv = this._detectPrivacyState(reuniao);

        let mode = null;
        let icon = 'starred-symbolic';
        let title = '';
        let meta = '';
        let prog = 0;
        let accent = '#64d2ff';
        this._activeTask = null;

        if (this._flash) {
            mode = 'flash';
            ({icon, title, meta} = this._flash);
            accent = this._flash.color || '#64d2ff';
            prog = 0;
        } else if (this._tasks.size > 0) {
            // Prioridade: tarefa ao vivo mais recente (Sync Pixel, Radar IA, Compartilhamento de tela, etc.)
            const latest = [...this._tasks.values()].at(-1);
            this._activeTask = latest;
            mode = 'task';
            icon = latest.icon;
            title = latest.title;
            meta = latest.meta;
            prog = latest.progress;
            accent = latest.color || '#93c5fd';
        } else if (reuniao?._cameraActive) {
            mode = 'meeting';
            icon = 'camera-video-symbolic';
            title = 'Reunião ativa';
            meta = 'Câmera';
            accent = '#ff453a';
        } else if (this._qtTotal > 0 && this._qtLeft > 0) {
            mode = 'quicktimer';
            icon = 'alarm-symbolic';
            const m = Math.floor(this._qtLeft / 60);
            const s = this._qtLeft % 60;
            title = this._qtRunning ? this._qtLabel : `${this._qtLabel} (pausa)`;
            meta = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            prog = Math.max(0.05, Math.min(1, 1 - this._qtLeft / this._qtTotal));
            accent = this._qtRunning ? '#64d2ff' : '#ffd60a';
            if (this._qtToggleIco)
                this._qtToggleIco.icon_name = this._qtRunning ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        } else if (pomo && pomo._total > 0 && (pomo._running || (pomo._left > 0 && pomo._left < pomo._total))) {
            mode = 'pomodoro';
            icon = 'alarm-symbolic';
            const m = Math.floor(pomo._left / 60);
            const s = pomo._left % 60;
            title = pomo._running ? 'Foco' : 'Pausado';
            meta = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            prog = Math.max(0.05, Math.min(1, 1 - pomo._left / pomo._total));
            accent = pomo._running ? '#30d158' : '#ffd60a';
            if (this._pomoToggleIco)
                this._pomoToggleIco.icon_name = pomo._running ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        } else if (dl?._partials?.size > 0) {
            mode = 'download';
            icon = 'folder-download-symbolic';
            const n = dl._partials.size;
            title = n === 1 ? 'Baixando 1 arquivo' : `Baixando ${n} arquivos`;
            meta = '…';
            prog = 0.55;
            accent = '#3898ff';
        } else if (this._media?.playing) {
            mode = 'media';
            icon = 'audio-x-generic-symbolic';
            title = this._media.title.slice(0, 28);
            meta = this._media.artist ? this._media.artist.slice(0, 18) : '';
            accent = '#bf5af2';
        } else if (priv.screenActive || priv.micActive || priv.camActive) {
            mode = 'privacy';
            if (priv.screenActive) {
                icon = 'video-display-symbolic';
                title = 'Tela ao vivo';
                meta = priv.micActive ? 'Tela + Mic' : 'Compartilhando';
                accent = '#bf5af2';
            } else if (priv.micActive) {
                icon = 'audio-input-microphone-symbolic';
                title = priv.micApp ? priv.micApp.slice(0, 22) : 'Microfone ativo';
                meta = 'Mic ao vivo';
                accent = '#ff9f0a';
            } else {
                icon = 'camera-video-symbolic';
                title = 'Câmera ativa';
                meta = 'Ao vivo';
                accent = '#30d158';
            }
        } else if (this._contextual?.title) {
            mode = 'contextual';
            icon = this._contextual.icon;
            title = this._contextual.title;
            meta = this._contextual.meta;
            accent = this._contextual.color || '#64d2ff';
            prog = 0;
        }

        if (!mode) {
            this._currentMode = null;
            this._setVisible(false);
            return;
        }

        this._currentMode = mode;
        this._progress = prog;
        this._accent = accent;
        const showRing = prog > 0 && (mode === 'task' || mode === 'pomodoro' || mode === 'quicktimer' || mode === 'download');
        this._icon.icon_name = icon;
        this._icon.visible = mode !== 'media' && !showRing;
        this._eqCanvas.visible = mode === 'media';
        this._ringCanvas.visible = showRing;
        this._titleLbl.text = title;
        this._metaLbl.text = meta;
        this._metaLbl.visible = !!meta;
        if (this._privacyDots) {
            const anyPriv = priv.micActive || priv.camActive || priv.screenActive;
            this._micDot.visible = priv.micActive;
            this._camDot.visible = priv.camActive;
            this._screenDot.visible = priv.screenActive;
            this._privacyDots.visible = anyPriv;
        }
        this._syncControls();
        this._setVisible(true);
        this._bgCanvas?.queue_repaint();
        if (showRing)
            this._ringCanvas?.queue_repaint();
        this._layout();
    }

    _setVisible(show) {
        if (!this._wrap) return;
        if (show) {
            if (!this._wrap.visible) {
                this._hasLaidOut = false;
                this._wrap.visible = true;
                if (this._blur?._root) this._blur._root.visible = true;
                this._wrap.remove_all_transitions();
                if (this._allowSpringMotion()) {
                    this._wrap.set_pivot_point(0.5, 0);
                    this._wrap.set({opacity: 0, translation_y: -8, scale_x: 0.86, scale_y: 0.86});
                    this._wrap.ease({
                        opacity: 255,
                        translation_y: 0,
                        scale_x: 1,
                        scale_y: 1,
                        duration: 250,
                        mode: Clutter.AnimationMode.EASE_OUT_BACK,
                        onStopped: () => {
                            try {
                                this._wrap?.set_pivot_point(0, 0);
                                this._wrap?.set({opacity: 255, translation_y: 0, scale_x: 1, scale_y: 1});
                            } catch (_e) {}
                        },
                    });
                } else {
                    this._wrap.set({opacity: 255, translation_y: 0, scale_x: 1, scale_y: 1});
                }
            }
            const needsPulse = this._currentMode === 'media' || this._currentMode === 'download' ||
                (this._currentMode === 'task' && this._activeTask?.indeterminate);
            if (!this._animId && needsPulse) {
                this._animId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 70, () => {
                    const stillPulse = this._currentMode === 'media' || this._currentMode === 'download' ||
                        (this._currentMode === 'task' && this._activeTask?.indeterminate);
                    if (this._destroyed || !this._wrap?.visible || !stillPulse) {
                        this._animId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._phase = (this._phase + 0.17) % (Math.PI * 2);
                    if (this._currentMode === 'media')
                        this._eqCanvas?.queue_repaint();
                    if (this._currentMode === 'download' || this._currentMode === 'task') {
                        this._bgCanvas?.queue_repaint();
                        this._ringCanvas?.queue_repaint();
                    }
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            this._hasLaidOut = false;
            this._hover = false;
            this._syncControls();
            if (this._animId) {
                GLib.source_remove(this._animId);
                this._animId = 0;
            }
            this._wrap.remove_all_transitions();
            this._wrap.set_pivot_point(0, 0);
            this._wrap.visible = false;
            if (this._blur?._root) this._blur._root.visible = false;
        }
    }

    _layout() {
        if (this._destroyed || !this._wrap?.visible) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        if (this._layoutId) {
            GLib.source_remove(this._layoutId);
            this._layoutId = 0;
        }
        this._layoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutId = 0;
            if (this._destroyed || !this._wrap?.visible || !this._wrap.get_stage())
                return GLib.SOURCE_REMOVE;
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            const prevW = this._wrap.width;
            const prevH = this._wrap.height;
            const prevX = this._wrap.x;
            const prevY = this._wrap.y;
            // Limpa tamanho fixo anterior antes de medir para evitar crescimento cumulativo e permitir encolher
            this._wrap.set_size(-1, -1);
            const [, natW] = this._wrap.get_preferred_width(-1);
            const [, natH] = this._wrap.get_preferred_height(-1);

            const panel = Main.panel;
            const cBox = panel?._centerBox;
            const rBox = panel?._rightBox;
            const [, py] = panel?.get_transformed_position?.() ?? [0, mon.y];
            const [, ph] = panel?.get_transformed_size?.() ?? [0, panel?.height ?? Math.round(34 * sf)];

            // Área dinâmica da topbar: vão dentro da própria barra entre _centerBox (Relógio/Clima) e _rightBox
            let gapLeft = null;
            let gapRight = null;
            if (panel?.get_stage() && cBox?.get_stage() && rBox?.get_stage()) {
                const [cx] = cBox.get_transformed_position();
                const [cw] = cBox.get_transformed_size();
                const [rx] = rBox.get_transformed_position();
                if (Number.isFinite(cx) && Number.isFinite(rx)) {
                    gapLeft = cx + cw + Math.round(10 * sf);
                    gapRight = rx - Math.round(10 * sf);
                    // Se o dock de applets dinâmicos também estiver visível nesse vão, evita sobreposição
                    const dynDock = this._getManager?.()?._dynDock;
                    if (dynDock?.visible && dynDock.width > 0) {
                        const pad = Math.round(8 * sf);
                        const minSide = Math.round(180 * sf);
                        const leftSpace = dynDock.x - gapLeft - pad;
                        const rightSpace = gapRight - (dynDock.x + dynDock.width) - pad;
                        if (rightSpace >= leftSpace && rightSpace >= minSide) {
                            gapLeft = dynDock.x + dynDock.width + pad;
                        } else if (leftSpace >= minSide) {
                            gapRight = dynDock.x - pad;
                        } else {
                            // Sem espaço lateral sem sobrepor _dynDock: desce limpo abaixo da barra
                            gapLeft = null;
                            gapRight = null;
                        }
                    }
                }
            }

            const gapW = (gapLeft !== null && gapRight !== null) ? (gapRight - gapLeft) : 0;
            const inTopbar = gapW >= Math.round(200 * sf);
            const maxW = inTopbar
                ? Math.min(Math.round(560 * sf), Math.max(Math.round(200 * sf), Math.floor(gapW - Math.round(12 * sf))))
                : Math.min(Math.round(480 * sf), Math.round(mon.width * 0.45));
            const w = Math.max(Math.round(160 * sf), Math.min(maxW, Math.ceil(natW) + Math.round(8 * sf)));
            const h = inTopbar
                ? Math.max(Math.round(26 * sf), Math.min(Math.round(ph - 4 * sf), Math.max(Math.round(28 * sf), Math.round(natH))))
                : Math.max(Math.round(32 * sf), Math.round(natH));

            const x = inTopbar
                ? Math.round(gapLeft + (gapW - w) / 2)
                : Math.round(mon.x + (mon.width - w) / 2);
            const y = inTopbar
                ? Math.round(py + (ph - h) / 2)
                : Math.round(mon.y + ph + Math.round(6 * sf));

            const clearGeoTransitions = () => {
                for (const prop of ['x', 'y', 'width', 'height'])
                    this._wrap.remove_transition(prop);
            };
            const shouldMorph = this._hasLaidOut && this._allowSpringMotion() &&
                prevW > 0 && prevH > 0 &&
                (Math.abs(prevW - w) > 2 || Math.abs(prevX - x) > 2);

            if (shouldMorph) {
                clearGeoTransitions();
                this._wrap.set_size(prevW, prevH);
                this._wrap.set_position(prevX, prevY);
                this._wrap.ease({
                    x,
                    y,
                    width: w,
                    height: h,
                    duration: 210,
                    mode: Clutter.AnimationMode.EASE_OUT_EXPO,
                });
            } else {
                clearGeoTransitions();
                this._wrap.set_size(w, h);
                this._wrap.set_position(x, y);
                this._blur?.layout(x, y, w, h);
            }
            this._hasLaidOut = true;
            return GLib.SOURCE_REMOVE;
        });
    }

    _parseAccentRgb() {
        const hex = (this._accent || '#64d2ff').trim();
        if (/^#[0-9a-f]{6}$/i.test(hex)) {
            return [
                parseInt(hex.slice(1, 3), 16) / 255,
                parseInt(hex.slice(3, 5), 16) / 255,
                parseInt(hex.slice(5, 7), 16) / 255,
            ];
        }
        return [0.39, 0.82, 1.0];
    }

    _drawBg(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;
            const r = h / 2;
            const [crR, crG, crB] = this._parseAccentRgb();

            cr.save();
            cr.newSubPath();
            cr.arc(w - r, r, r, -Math.PI / 2, Math.PI / 2);
            cr.arc(r, r, r, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
            cr.clip();

            if (this._progress > 0) {
                const isPulseBar = this._currentMode === 'download' ||
                    (this._currentMode === 'task' && this._activeTask?.indeterminate);
                const fillW = isPulseBar
                    ? w * (0.35 + 0.35 * (0.5 + 0.5 * Math.sin(this._phase)))
                    : w * this._progress;
                cr.setSourceRGBA(crR, crG, crB, 0.24);
                cr.rectangle(0, 0, fillW, h);
                cr.fill();
            }

            // Brilho especular superior sutil (efeito Liquid Glass)
            const sheen = new Cairo.LinearGradient(0, 0, 0, h * 0.55);
            sheen.addColorStopRGBA(0, 1, 1, 1, 0.14);
            sheen.addColorStopRGBA(1, 1, 1, 1, 0.0);
            cr.setSource(sheen);
            cr.rectangle(0, 0, w, h * 0.55);
            cr.fill();
            cr.restore();

            // Contorno fino adaptativo com a cor de destaque do modo ativo
            const inset = 0.75;
            const br = Math.max(1, r - inset);
            cr.newSubPath();
            cr.arc(w - r, r, br, -Math.PI / 2, Math.PI / 2);
            cr.arc(r, r, br, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
            cr.setSourceRGBA(crR, crG, crB, 0.34);
            cr.setLineWidth(1.1);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    _drawRing(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;
            const cx = w / 2;
            const cy = h / 2;
            const radius = Math.min(w, h) / 2 - 2;
            const [crR, crG, crB] = this._parseAccentRgb();

            // Trilho de fundo
            cr.setLineWidth(2.1);
            cr.setSourceRGBA(1, 1, 1, 0.18);
            cr.arc(cx, cy, radius, 0, Math.PI * 2);
            cr.stroke();

            // Arco de progresso (determinado ou giratório indeterminado)
            const isSpin = this._currentMode === 'download' ||
                (this._currentMode === 'task' && this._activeTask?.indeterminate);
            const startAngle = isSpin ? (this._phase - Math.PI / 2) : -Math.PI / 2;
            const sweep = isSpin ? (Math.PI * 1.15) : (Math.PI * 2 * Math.max(0.06, Math.min(1, this._progress)));
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setSourceRGBA(crR, crG, crB, 0.96);
            cr.arc(cx, cy, radius, startAngle, startAngle + sweep);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    _drawEq(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;
            const bars = 5;
            const bw = 2.2;
            const gap = (w - bars * bw) / (bars - 1);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(bw);
            for (let i = 0; i < bars; i++) {
                const amp = 0.22 + 0.72 * (0.5 + 0.5 * Math.sin(this._phase * 1.45 + i * 1.15));
                const bh = Math.max(3, (h - 2) * amp);
                const x = i * (bw + gap) + bw / 2;
                const y0 = (h - bh) / 2;
                const t = i / (bars - 1);
                cr.setSourceRGBA(0.66 + 0.18 * t, 0.42 + 0.22 * (1 - t), 0.98, 0.95);
                cr.moveTo(x, y0);
                cr.lineTo(x, y0 + bh);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    _startFotosSyncMonitor() {
        try {
            const path = getFotosSyncStatusPath();
            const dir = GLib.path_get_dirname(path);
            GLib.mkdir_with_parents(dir, 0o700);
            const gfile = Gio.File.new_for_path(path);
            this._fotosWasInFlight = false;
            this._fotosMonitor = gfile.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._fotosMonitorId = this._fotosMonitor.connect('changed', (_m, _f, _o, ev) => {
                if (this._destroyed)
                    return;
                if (ev !== Gio.FileMonitorEvent.CHANGES_DONE_HINT
                    && ev !== Gio.FileMonitorEvent.CREATED
                    && ev !== Gio.FileMonitorEvent.MOVED_IN)
                    return;
                this._syncFotosStatus();
            });
            this._syncFotosStatus();
        } catch (_e) {
            this._fotosMonitor = null;
        }
    }

    _syncFotosStatus() {
        if (this._destroyed)
            return;
        const st = readFotosSyncStatus();
        if (!st)
            return;
        const nowSec = Math.floor(Date.now() / 1000);
        const isStale = Boolean(st.updated_at && (nowSec - st.updated_at) > 300);
        if (st.in_flight && !isStale) {
            this._fotosWasInFlight = true;
            this.setTask?.('fotos-sync', {
                icon: 'emblem-synchronizing-symbolic',
                title: 'Fotos · Sincronizando',
                meta: st.message || 'Celular / Nuvem…',
                color: '#ff9f0a',
                indeterminate: true,
                onClick: () => openInFotos(null),
            });
        } else if (this._fotosWasInFlight || isStale) {
            const wasActive = this._fotosWasInFlight;
            this._fotosWasInFlight = false;
            this.clearTask?.('fotos-sync');
            if (wasActive && !isStale && st.last_summary)
                this.flash('image-x-generic-symbolic', 'Fotos · Backup concluído', st.last_summary, '#30d158', 5);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._fotosMonitor) {
            try {
                if (this._fotosMonitorId)
                    this._fotosMonitor.disconnect(this._fotosMonitorId);
                this._fotosMonitor.cancel();
            } catch (_e) {}
            this._fotosMonitor = null;
            this._fotosMonitorId = 0;
        }
        this._tasks.clear();
        this._activeTask = null;
        this._contextual = null;
        this._unsubGalaxy?.();
        this._unsubGalaxy = null;
        for (const k of ['_pollId', '_animId', '_flashTimer', '_layoutId', '_qtTimerId']) {
            if (this[k]) {
                GLib.source_remove(this[k]);
                this[k] = 0;
            }
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.panel.disconnectObject(this); } catch (_e) {}
        try { Main.panel._centerBox?.disconnectObject(this); } catch (_e) {}
        try { Main.panel._rightBox?.disconnectObject(this); } catch (_e) {}
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        if (this._wrap) {
            try { this._wrap.remove_all_transitions(); } catch (_e) {}
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }
}
