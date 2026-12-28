// Applet Reunião (Control Center Glass):
// - Atalhos para silenciar microfone e câmera no Microsoft Teams e Google Meet.
// - Espelho Rápido de Webcam ("Hand Mirror"): bolha flutuante em vidro no topo da tela
//   com câmera espelhada ao vivo + medidor de microfone para checar antes da chamada.
// - Acesso rápido ao Keycaster (Modo Apresentação) e à Webcam 4K do Galaxy S26 Ultra.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {RoundedBlur} from './blur.js';
import {MenuCard} from './card.js';
import {CameraTest, MicTest, listCamerasAsync, playSpeaker} from './deviceTest.js';
import {getHwProfile} from './hwProfile.js';

const K = Clutter;
const APPS = [
    {
        id: 'teams', name: 'Microsoft Teams',
        match: w => /teams/i.test(w.get_wm_class() ?? '') || /teams_for_linux/i.test(w.get_gtk_application_id() ?? '') ||
            /Microsoft Teams/i.test(w.get_title() ?? ''),
        keys: {mic: [K.KEY_Control_L, K.KEY_Shift_L, K.KEY_m], cam: [K.KEY_Control_L, K.KEY_Shift_L, K.KEY_o],
            hang: [K.KEY_Control_L, K.KEY_Shift_L, K.KEY_h]},
    },
    {
        id: 'meet', name: 'Google Meet',
        match: w => /^Meet\b|Google Meet|meet\.google/i.test(w.get_title() ?? ''),
        keys: {mic: [K.KEY_Control_L, K.KEY_d], cam: [K.KEY_Control_L, K.KEY_e]},
    },
];

// Bolha flutuante "Hand Mirror" (espelho rápido da webcam + nível de microfone)
export class HandMirrorOverlay {
    constructor() {
        this._wrap = null;
        this._blur = null;
        this._capId = 0;
        this._blurIdleId = 0;
        this._autoCloseId = 0;
        this._camera = null;
        this._mic = null;
        this._cams = [];
        this._camIdx = 0;
        this._camListCanc = null;
        this._micOn = false;
        this._peak = 0;
    }

    get isOpen() {
        return Boolean(this._wrap);
    }

    toggle() {
        if (this._wrap) this.close();
        else this.open();
    }

    open() {
        if (this._wrap || Main.sessionMode.isLocked)
            return;
        this._cams = [];
        this._camIdx = 0;

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-mirror-card',
            reactive: true,
        });

        // Cabeçalho compacto
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-mirror-hdr'});
        hdr.add_child(new St.Icon({icon_name: 'camera-web-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER}));
        const titleLbl = new St.Label({
            text: 'Espelho Rápido',
            style_class: 'sd-cc-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(titleLbl);

        const swapBtn = new St.Button({
            style_class: 'button sd-pip-btn',
            can_focus: false,
            visible: false,
            accessible_name: 'Trocar câmera',
            child: new St.Icon({icon_name: 'object-flip-horizontal-symbolic', icon_size: 13}),
        });
        hdr.add_child(swapBtn);

        const micBtn = new St.Button({
            style_class: 'button sd-pip-btn',
            can_focus: false,
            accessible_name: 'Ligar/desligar medidor de microfone',
            child: new St.Icon({icon_name: 'audio-input-microphone-symbolic', icon_size: 13}),
        });
        hdr.add_child(micBtn);

        const closeBtn = new St.Button({
            style_class: 'button sd-pip-btn',
            can_focus: false,
            accessible_name: 'Fechar espelho',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        closeBtn.connect('clicked', () => this.close());
        hdr.add_child(closeBtn);
        wrap.add_child(hdr);

        // Moldura arredondada do vídeo espelhado (RESIZE_ASPECT — enum válido no Clutter 16)
        const frame = new St.Widget({
            style_class: 'sd-mirror-frame',
            width: 280,
            height: 210,
            clip_to_allocation: true,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        const statusLbl = new St.Label({
            text: 'Abrindo câmera…',
            style_class: 'sd-mirror-status',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const viewStack = new St.Bin({
            style_class: 'sd-mirror-stage',
            width: 280,
            height: 210,
            child: frame,
        });
        wrap.add_child(viewStack);
        wrap.add_child(statusLbl);

        // Barra de nível do microfone
        const micTrack = new St.Widget({
            style_class: 'sd-mirror-mic-track',
            x_expand: true,
            height: 6,
        });
        const micFill = new St.Widget({
            style_class: 'sd-mirror-mic-fill',
            height: 6,
            width: 0,
        });
        micTrack.add_child(micFill);
        wrap.add_child(micTrack);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 304;
        wrap.width = w;
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 480;
        const y = mon ? mon.y + 42 : 42;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 24, {blurRadius: 28, brightness: 0.88});
        } catch (_e) {}
        const syncBlur = () => {
            if (!wrap.get_stage()) return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) this._blur?.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        wrap.set({opacity: 0, scale_x: 0.92, scale_y: 0.92});
        wrap.set_pivot_point(0.5, 0);
        wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
            onComplete: syncBlur,
        });

        this._camera = new CameraTest(
            content => {
                if (!this._wrap) return;
                frame.content = content;
                statusLbl.visible = false;
            },
            msg => {
                if (!this._wrap) return;
                statusLbl.text = msg || 'Câmera encerrada';
                statusLbl.visible = true;
            }
        );

        this._mic = new MicTest(
            level => {
                if (!this._wrap || !micTrack.width) return;
                this._peak = Math.max(level, this._peak * 0.86);
                micFill.width = Math.round(micTrack.width * this._peak);
                micFill.style = `background-color: ${this._peak > 0.85 ? '#ff453a' : this._peak > 0.55 ? '#ffd60a' : '#30d158'};`;
            },
            () => {}
        );

        swapBtn.connect('clicked', () => {
            if (this._cams.length < 2) return;
            this._camIdx = (this._camIdx + 1) % this._cams.length;
            const cam = this._cams[this._camIdx];
            titleLbl.text = cam?.name || 'Espelho Rápido';
            statusLbl.text = 'Alternando câmera…';
            statusLbl.visible = true;
            this._camera.start(cam.node, {pwId: cam.pwId, mirror: true, width: 320, height: 240});
        });

        this._micOn = false;
        micBtn.connect('clicked', () => {
            this._micOn = !this._micOn;
            if (this._micOn) {
                micBtn.add_style_class_name('sd-card-ico-btn-on');
                this._mic.start();
            } else {
                micBtn.remove_style_class_name('sd-card-ico-btn-on');
                this._mic.stop();
                micFill.width = 0;
            }
        });

        const canc = new Gio.Cancellable();
        this._camListCanc = canc;
        listCamerasAsync(canc).then(cams => {
            if (!this._wrap || canc.is_cancelled()) return;
            this._cams = cams;
            this._camIdx = 0;
            if (!cams.length) {
                statusLbl.text = 'Nenhuma câmera encontrada.';
                statusLbl.visible = true;
                return;
            }
            const cam = cams[0];
            titleLbl.text = cam.name || 'Espelho Rápido';
            swapBtn.visible = cams.length > 1;
            this._camera?.start(cam.node, {pwId: cam.pwId, mirror: true, width: 320, height: 240});
        }).catch(() => {});

        // Fecha automaticamente após 2 min caso o usuário esqueça aberto
        this._autoCloseId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 120, () => {
            this._autoCloseId = 0;
            this.close();
            return GLib.SOURCE_REMOVE;
        });

        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._wrap) return Clutter.EVENT_PROPAGATE;
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [mx, my] = ev.get_coords();
                const [px, py] = wrap.get_transformed_position();
                const [pw, ph] = wrap.get_transformed_size();
                if (mx < px || mx > px + pw || my < py || my > py + ph) {
                    this.close();
                    return Clutter.EVENT_PROPAGATE;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._blurIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._blurIdleId = 0;
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });
    }

    close() {
        if (this._autoCloseId) {
            GLib.source_remove(this._autoCloseId);
            this._autoCloseId = 0;
        }
        if (this._blurIdleId) {
            GLib.source_remove(this._blurIdleId);
            this._blurIdleId = 0;
        }
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        try { this._camListCanc?.cancel(); } catch (_e) {}
        this._camListCanc = null;
        try { this._camera?.stop(); } catch (_e) {}
        this._camera = null;
        try { this._mic?.stop(); } catch (_e) {}
        this._mic = null;
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }

    destroy() {
        this.close();
    }
}

export const ReuniaoApplet = GObject.registerClass(
class ReuniaoApplet extends Applet {
    _init(ctx) {
        super._init('reuniao', 'Reunião');
        this._settings = ctx.settings;
        this._liveDot = new St.Widget({
            style_class: 'sd-reuniao-live-dot',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._iconBox.add_child(this._liveDot);
        this._icon = new St.Icon({icon_name: 'camera-video-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);
        this._pillLbl = new St.Label({
            text: 'Reunião',
            style_class: 'sd-reuniao-pill-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._iconBox.add_child(this._pillLbl);
        this._card = this.addWidget(new MenuCard({iconName: 'camera-video-symbolic', title: 'Reunião', detail: ''}));

        // Botões circulares Control Center Glass no Hero Card
        this._card.addAction('camera-web-symbolic', 'Espelho Rápido (Hand Mirror)', () => {
            this.menu.close(false);
            global._shelldeck?.toggleHandMirror?.();
        });
        this._kcBtn = this._card.addAction('input-keyboard-symbolic', 'Modo Apresentação (Keycaster)', () => {
            const next = !this._settings.get_boolean('keycaster-enabled');
            this._settings.set_boolean('keycaster-enabled', next);
            this._syncKeycasterBtn();
        });
        this._settings.connectObject('changed::keycaster-enabled', () => this._syncKeycasterBtn(), this);
        this._syncKeycasterBtn();

        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-list'});
        this.addWidget(this._body);
        this._buildTests();
        const seat = global.stage.context.get_backend().get_default_seat();
        this._kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._tracker = Shell.WindowTracker.get_default();
        this._cameraActive = false;
        this._micActive = false;
        this._camChecking = false;
        this._destroyed = false;
        global.display.connectObject('window-created', () => this._queue(), 'notify::focus-window', () => this._queue(), this);
        global.window_manager.connectObject('destroy', () => this._queue(), this);
        this._scan();
        this._checkCamera();
        this._scheduleCamPoll();
    }

    _scheduleCamPoll() {
        if (this._camPollId) {
            GLib.source_remove(this._camPollId);
            this._camPollId = 0;
        }
        if (this._destroyed)
            return;
        const active = this._hasActiveCall();
        const secs = active ? 4 : (getHwProfile().reuniaoIdlePollSec ?? 15);
        this._camPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._camPollId = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._checkCamera();
            this._scheduleCamPoll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncKeycasterBtn() {
        if (!this._kcBtn || !this._settings) return;
        if (this._settings.get_boolean('keycaster-enabled'))
            this._kcBtn.add_style_class_name('sd-card-ico-btn-on');
        else
            this._kcBtn.remove_style_class_name('sd-card-ico-btn-on');
    }

    // ---------------- teste de dispositivos (antes de entrar na reunião) ----------------
    _buildTests() {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-box'});
        box.add_child(new St.Label({text: 'Testar antes de entrar', style_class: 'sd-clima-sec-lbl'}));

        // Botão de destaque para abrir o Espelho Rápido flutuante
        const mirrorBtn = new St.Button({
            label: 'Abrir Espelho Rápido (Webcam + Mic)',
            style_class: 'button sd-cc-pill sd-cc-pill-on',
            can_focus: true,
            x_expand: true,
        });
        mirrorBtn.connect('clicked', () => {
            this.menu.close(false);
            global._shelldeck?.toggleHandMirror?.();
        });
        box.add_child(mirrorBtn);

        // câmera embutida no menu
        this._camBtn = new St.Button({label: 'Testar câmera', style_class: 'button sd-cc-pill', can_focus: true, x_expand: true});
        this._camBtn.connect('clicked', () => this._toggleCamera());
        this._camSwap = new St.Button({label: 'Trocar', style_class: 'button sd-cc-pill', can_focus: true, visible: false});
        this._camSwap.connect('clicked', () => {
            this._camIndex = (this._camIndex + 1) % this._cams.length;
            this._startCamera();
        });
        const camRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
        camRow.add_child(this._camBtn);
        camRow.add_child(this._camSwap);
        box.add_child(camRow);
        this._camView = new St.Widget({
            style_class: 'casa-camera',
            width: 280,
            height: 170,
            clip_to_allocation: true,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
        });
        this._camFrame = new St.Bin({
            style_class: 'sd-mirror-stage',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
            child: this._camView,
        });
        box.add_child(this._camFrame);
        this._camMsg = new St.Label({style_class: 'sd-cc-sub', visible: false});
        box.add_child(this._camMsg);

        // microfone
        this._micBtn = new St.Button({label: 'Testar microfone', style_class: 'button sd-cc-pill', can_focus: true, x_expand: true});
        this._micBtn.connect('clicked', () => this._toggleMic());
        box.add_child(this._micBtn);
        this._level = new St.Widget({style_class: 'reuniao-level', x_expand: true, visible: false, height: 8});
        this._levelFill = new St.Widget({style_class: 'reuniao-level-fill', height: 8, width: 0});
        this._level.add_child(this._levelFill);
        box.add_child(this._level);
        this._micMsg = new St.Label({style_class: 'sd-cc-sub', visible: false});
        box.add_child(this._micMsg);

        // alto-falantes
        const spRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
        spRow.layout_manager.homogeneous = true;
        for (const [label, side] of [['Som Esquerdo', 'left'], ['Som Direito', 'right']]) {
            const b = new St.Button({label, style_class: 'button sd-cc-pill', can_focus: true, x_expand: true});
            b.connect('clicked', () => playSpeaker(side));
            spRow.add_child(b);
        }
        box.add_child(spRow);
        this.addWidget(box);

        this._camera = new CameraTest(content => {
            if (this._destroyed || !this._camView) return;
            this._camView.content = content;
            if (this._camFrame) this._camFrame.visible = true;
            if (this._camMsg) this._camMsg.visible = false;
        }, msg => {
            if (this._destroyed || !this._camView)
                return;
            this._camBtn.label = 'Testar câmera';
            if (this._camFrame) this._camFrame.visible = false;
            this._camMsg.text = msg ?? '';
            this._camMsg.visible = Boolean(msg);
        });
        this._mic = new MicTest(level => {
            if (!this._level)
                return;
            this._peak = Math.max(level, (this._peak ?? 0) * 0.9);
            const w = this._level.width * this._peak;
            this._levelFill.width = Math.round(w);
            this._levelFill.style = `background-color: ${this._peak > 0.85 ? '#ff453a' : this._peak > 0.6 ? '#ffcc00' : '#30d158'};`;
        }, msg => {
            if (!this._level)
                return;
            this._micBtn.label = 'Testar microfone';
            this._level.visible = false;
            this._micMsg.text = msg ?? '';
            this._micMsg.visible = !!msg;
        });
    }

    _toggleCamera() {
        if (this._camera.running) {
            this._stopCamera();
            return;
        }
        try { this._menuCamCanc?.cancel(); } catch (_e) {}
        const canc = new Gio.Cancellable();
        this._menuCamCanc = canc;
        this._camBtn.label = 'Abrindo…';
        this._camMsg.text = 'Procurando câmeras…';
        this._camMsg.visible = true;
        listCamerasAsync(canc).then(cams => {
            if (this._destroyed || canc.is_cancelled() || !this.menu.isOpen) return;
            this._cams = cams;
            this._camIndex = 0;
            if (!this._cams.length) {
                this._camBtn.label = 'Testar câmera';
                this._camMsg.text = 'Nenhuma câmera encontrada.';
                this._camMsg.visible = true;
                return;
            }
            this._startCamera();
        }).catch(() => {
            if (!this._destroyed && this._camBtn)
                this._camBtn.label = 'Testar câmera';
        });
    }

    _startCamera() {
        const cam = this._cams[this._camIndex];
        this._camBtn.label = 'Parar câmera';
        this._camSwap.visible = this._cams.length > 1;
        if (this._camFrame) this._camFrame.visible = true;
        this._camMsg.text = cam ? `Abrindo ${cam.name}…` : 'Abrindo câmera…';
        this._camMsg.visible = true;
        this._camera.start(cam?.node, {pwId: cam?.pwId, mirror: true, width: 320, height: 180});
    }

    _stopCamera() {
        try { this._menuCamCanc?.cancel(); } catch (_e) {}
        this._menuCamCanc = null;
        this._camera?.stop();
        if (this._camBtn) this._camBtn.label = 'Testar câmera';
        if (this._camFrame) this._camFrame.visible = false;
        if (this._camSwap) this._camSwap.visible = false;
        if (this._camMsg) this._camMsg.visible = false;
    }

    _toggleMic() {
        if (this._mic.running) {
            this._stopMic();
            return;
        }
        this._peak = 0;
        this._micBtn.label = 'Parar microfone';
        this._level.visible = true;
        this._micMsg.text = 'Fale algo: a barra deve se mexer.';
        this._micMsg.visible = true;
        this._mic.start();
    }

    _stopMic() {
        this._mic.stop();
        this._micBtn.label = 'Testar microfone';
        this._level.visible = false;
        this._micMsg.visible = false;
    }

    _onOpenChanged(isOpen) {
        if (this._destroyed) return;
        super._onOpenChanged(isOpen);
        if (!isOpen) {
            this._stopCamera();
            this._stopMic();
            this._syncVisible();
        }
    }

    afterPlace() {
        this._syncVisible();
    }

    _queue() {
        if (this._destroyed || this._q)
            return;
        this._q = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._q = 0;
            if (!this._destroyed)
                this._scan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _windows() {
        const wins = global.get_window_actors().map(a => a.meta_window).filter(w => !w.is_skip_taskbar());
        return APPS.map(app => ({app, wins: wins.filter(w => app.match(w))})).filter(x => x.wins.length);
    }

    _hasActiveMeetingWindow() {
        if (!this._found?.length)
            return false;
        for (const {app, wins} of this._found) {
            if (app.id === 'meet') {
                if (wins.some(w => {
                    const t = w.get_title?.() ?? '';
                    return /^Meet\s*[–-]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(t) ||
                        /meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(t);
                }))
                    return true;
            } else if (app.id === 'zoom') {
                if (wins.some(w => /zoom\s+(meeting|webinar)/i.test(w.get_title?.() ?? '')))
                    return true;
            } else if (app.id === 'teams') {
                if (wins.some(w => {
                    const t = w.get_title?.() ?? '';
                    return /\b(meeting|reuni[aã]o|call with|chamada com|chamada em andamento)\b/i.test(t);
                }))
                    return true;
            }
        }
        return false;
    }

    _hasActiveCall() {
        return Boolean(this._cameraActive || this._micActive || this._hasActiveMeetingWindow());
    }

    _checkCamera() {
        if (this._destroyed || this._camChecking)
            return;
        // Ignora a própria câmera/mic do Hand Mirror ou do teste do applet para não disparar Modo Foco/Reunião
        if (this._camera?.running || this._mic?.running || global._shelldeck?.isHandMirrorOpen?.())
            return;
        this._camChecking = true;

        const finish = (camActive, micActive) => {
            this._camChecking = false;
            if (this._destroyed)
                return;
            const changed = this._cameraActive !== camActive || this._micActive !== micActive;
            if (changed) {
                const prevCall = this._hasActiveCall();
                this._cameraActive = camActive;
                this._micActive = micActive;
                const nextCall = this._hasActiveCall();
                if (prevCall !== nextCall)
                    global._shelldeck?.galaxy?.setEcosystemFocus?.(nextCall, 'reuniao');
                if (nextCall)
                    this._scan();
                else
                    this._syncVisible();
            }
        };

        const checkPipeWire = (fuserCam = false) => {
            try {
                const proc = Gio.Subprocess.new(['pw-dump', 'Node'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
                const tId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                    try { proc.force_exit(); } catch (_e) {}
                    return GLib.SOURCE_REMOVE;
                });
                proc.communicate_utf8_async(null, null, (p, res) => {
                    GLib.source_remove(tId);
                    try {
                        const [, out] = p.communicate_utf8_finish(res);
                        const nodes = JSON.parse(out || '[]');
                        const camRunning = fuserCam || nodes.some(n =>
                            String(n?.info?.props?.['media.class'] || '').startsWith('Video/Source') &&
                            n?.info?.state === 'running'
                        );
                        const hasMeetingApp = (this._found?.length ?? 0) > 0;
                        const micRunning = nodes.some(n => {
                            const props = n?.info?.props ?? {};
                            if (String(props['media.class'] || '') !== 'Stream/Input/Audio')
                                return false;
                            if (n?.info?.state !== 'running')
                                return false;
                            // Ignora captura de monitor de saída (ex.: visualizadores de áudio)
                            if (props['stream.capture.sink'] === true || props['stream.capture.sink'] === 'true')
                                return false;
                            const appHint = `${props['application.name'] || ''} ${props['application.process.binary'] || ''} ${props['node.name'] || ''}`.toLowerCase();
                            // Apps dedicados de reunião contam sempre
                            if (/teams|zoom|webex|slack|jitsi|skype/.test(appHint))
                                return true;
                            // Navegadores/WebRTC só contam como reunião se houver aba/janela de reunião aberta
                            if (hasMeetingApp && /chrom|firefox|brave|vivaldi|edge|opera|zen|webrtc/.test(appHint))
                                return true;
                            return false;
                        });
                        finish(camRunning, micRunning);
                    } catch (_e) {
                        finish(fuserCam, false);
                    }
                });
            } catch (_e) {
                finish(fuserCam, false);
            }
        };

        const devDir = Gio.File.new_for_path('/dev');
        devDir.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (d, res) => {
                const devs = [];
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(256, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            for (const info of infos) {
                                const n = info.get_name();
                                if (/^video\d+$/.test(n))
                                    devs.push(`/dev/${n}`);
                            }
                        } catch (_e2) {}
                        if (devs.length) {
                            try {
                                const proc = Gio.Subprocess.new(['fuser', ...devs],
                                    Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
                                const fTid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
                                    try { proc.force_exit(); } catch (_e) {}
                                    return GLib.SOURCE_REMOVE;
                                });
                                proc.wait_check_async(null, (p, r3) => {
                                    GLib.source_remove(fTid);
                                    try {
                                        p.wait_check_finish(r3);
                                        checkPipeWire(true);
                                    } catch (_e3) {
                                        checkPipeWire(false);
                                    }
                                });
                                return;
                            } catch (_e4) {}
                        }
                        checkPipeWire(false);
                    });
                } catch (_e) {
                    checkPipeWire(false);
                }
            });
    }

    _syncVisible() {
        if (this._destroyed || !this.container)
            return;
        const inCall = this._hasActiveCall();
        const show = inCall || Boolean(this.menu?.isOpen);
        if (this._liveDot)
            this._liveDot.visible = this._cameraActive || this._micActive;
        if (this._pillLbl) {
            this._pillLbl.text = this._cameraActive ? 'Ao vivo' : (this._micActive ? 'Mic' : (inCall ? 'Reunião' : ''));
            this._pillLbl.visible = inCall;
        }
        this.container.visible = show;
        this.visible = show;
    }

    _scan() {
        if (this._destroyed || !this._body)
            return;
        this._found = this._windows();
        this._body.destroy_all_children();
        const inCall = this._hasActiveCall();
        this._card.setActive(inCall);
        this._card.setDetail(this._cameraActive
            ? 'Câmera em uso'
            : (this._micActive
                ? 'Microfone em uso'
                : (this._found.length ? this._found.map(f => f.app.name).join(' · ') : 'Nenhuma reunião ativa')));

        for (const {app, wins} of this._found) {
            const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-box'});
            box.add_child(new St.Label({text: app.name, style_class: 'sd-clima-sec-lbl'}));
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
            row.layout_manager.homogeneous = true;
            const btn = (label, icon, action) => {
                const b = new St.Button({
                    style_class: 'button sd-cc-pill',
                    can_focus: true,
                    x_expand: true,
                    child: new St.BoxLayout({style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER}),
                });
                b.child.add_child(new St.Icon({icon_name: icon, icon_size: 14}));
                b.child.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
                b.connect('clicked', () => this.send(wins[0], app.keys[action]));
                return b;
            };
            row.add_child(btn('Mudo', 'microphone-sensitivity-muted-symbolic', 'mic'));
            row.add_child(btn('Câmera', 'camera-video-symbolic', 'cam'));
            if (app.keys.hang)
                row.add_child(btn('Sair', 'call-stop-symbolic', 'hang'));
            box.add_child(row);
            this._body.add_child(box);
        }
        if (!this._found.length) {
            const l = new St.Label({text: 'Abra o Teams ou uma reunião do Meet para usar os atalhos.', style_class: 'sd-devports-empty'});
            l.clutter_text.line_wrap = true;
            this._body.add_child(l);
        }
        const hub = global._shelldeck?.galaxy;
        if (hub) {
            const camOn = !!hub.state?.s26?.camRunning;
            const s26Btn = new St.Button({
                style_class: camOn ? 'button sd-cc-pill sd-cc-pill-on' : 'button sd-cc-pill',
                can_focus: true,
                x_expand: true,
                child: new St.BoxLayout({style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER}),
            });
            s26Btn.child.add_child(new St.Icon({icon_name: 'phone-symbolic', icon_size: 14}));
            const devName = hub.state?.s26?.name || 'Smartphone';
            s26Btn.child.add_child(new St.Label({
                text: camOn ? `Parar Webcam ${devName}` : `Usar ${devName} como Webcam 4K`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            s26Btn.connect('clicked', () => {
                this.menu.close(false);
                hub.toggleWebcam();
            });
            this._body.add_child(s26Btn);
        }
        this._syncVisible();
    }

    send(win, keys) {
        const prev = global.display.get_focus_window();
        this.menu.close(false);
        Main.activateWindow(win);
        this._clearSendTimers();
        let tries = 0;
        this._sendWaitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
            tries++;
            if (!win.has_focus()) {
                if (tries < 20)
                    return GLib.SOURCE_CONTINUE;
                this._sendWaitId = 0;
                Main.notify('Reunião', 'A janela da reunião não recebeu foco — atalho cancelado por segurança.');
                return GLib.SOURCE_REMOVE;
            }
            this._sendWaitId = 0;
            this._press(keys);
            this._sendRestoreId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 260, () => {
                this._sendRestoreId = 0;
                if (prev && prev !== win)
                    Main.activateWindow(prev);
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
        return this._sendWaitId;
    }

    _clearSendTimers() {
        for (const k of ['_sendWaitId', '_sendRestoreId']) {
            if (this[k]) {
                GLib.source_remove(this[k]);
                this[k] = 0;
            }
        }
    }

    _press(keys) {
        const t = () => GLib.get_monotonic_time();
        const pressed = [];
        try {
            for (const k of keys) {
                this._kbd.notify_keyval(t(), k, Clutter.KeyState.PRESSED);
                pressed.push(k);
            }
        } finally {
            for (const k of [...pressed].reverse()) {
                try { this._kbd.notify_keyval(t(), k, Clutter.KeyState.RELEASED); } catch (_e) {}
            }
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._camPollId) {
            GLib.source_remove(this._camPollId);
            this._camPollId = 0;
        }
        if (this._q)
            GLib.source_remove(this._q);
        this._q = 0;
        this._clearSendTimers();
        try { this._menuCamCanc?.cancel(); } catch (_e) {}
        this._menuCamCanc = null;
        global._shelldeck?.galaxy?.setEcosystemFocus?.(false, 'reuniao');
        this._camera?.stop();
        this._mic?.stop();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        this._body = null;
        this._camView = this._camFrame = this._level = null;
        super.destroy();
    }
});
