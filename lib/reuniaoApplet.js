// Applet Reunião: atalhos para silenciar o microfone e ligar/desligar a câmera no Microsoft Teams e no Google Meet.
// Funciona enviando o atalho de teclado do próprio app (leva a janela ao foco por um instante e devolve o foco).
// O Meny NÃO consegue ler se o microfone está mudo: os botões apenas alternam.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {CameraTest, MicTest, listCameras, playSpeaker} from './deviceTest.js';

const K = Clutter;
// atalhos publicados por cada produto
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

export const ReuniaoApplet = GObject.registerClass(
class ReuniaoApplet extends Applet {
    _init(_ctx) {
        super._init('reuniao', 'Reunião');
        this._icon = new St.Icon({icon_name: 'camera-video-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);
        this._card = this.addWidget(new MenuCard({iconName: 'camera-video-symbolic', title: 'Reunião', detail: ''}));
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        this.addWidget(this._body);
        this._buildTests();
        const seat = global.stage.context.get_backend().get_default_seat();
        this._kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        this._tracker = Shell.WindowTracker.get_default();
        this._cameraActive = false;
        this._camChecking = false;
        this._camTick = 0;
        this._destroyed = false;
        global.display.connectObject('window-created', () => this._queue(), 'notify::focus-window', () => this._queue(), this);
        global.window_manager.connectObject('destroy', () => this._queue(), this);
        this._scan();
        this._checkCamera();
        this._camPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            if (this._destroyed) {
                this._camPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._checkCamera();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ---------------- teste de dispositivos (antes de entrar na reunião) ----------------
    _buildTests() {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        box.add_child(new St.Label({text: 'Testar antes de entrar', style_class: 'agenda-day'}));

        // câmera
        this._camBtn = new St.Button({label: 'Testar câmera', style_class: 'button casa-pill', can_focus: true, x_expand: true});
        this._camBtn.connect('clicked', () => this._toggleCamera());
        this._camSwap = new St.Button({label: 'Trocar', style_class: 'button casa-pill', can_focus: true, visible: false});
        this._camSwap.connect('clicked', () => {
            this._camIndex = (this._camIndex + 1) % this._cams.length;
            this._startCamera();
        });
        const camRow = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
        camRow.add_child(this._camBtn);
        camRow.add_child(this._camSwap);
        box.add_child(camRow);
        this._camView = new St.Widget({style_class: 'casa-camera', x_expand: true, height: 170, visible: false,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT});
        box.add_child(this._camView);
        this._camMsg = new St.Label({style_class: 'agenda-when', visible: false});
        box.add_child(this._camMsg);

        // microfone
        this._micBtn = new St.Button({label: 'Testar microfone', style_class: 'button casa-pill', can_focus: true, x_expand: true});
        this._micBtn.connect('clicked', () => this._toggleMic());
        const micRow = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
        micRow.add_child(this._micBtn);
        box.add_child(micRow);
        this._level = new St.Widget({style_class: 'reuniao-level', x_expand: true, visible: false, height: 10});
        this._levelFill = new St.Widget({style_class: 'reuniao-level-fill', height: 10, width: 0});
        this._level.add_child(this._levelFill);
        box.add_child(this._level);
        this._micMsg = new St.Label({style_class: 'agenda-when', visible: false});
        box.add_child(this._micMsg);

        // alto-falantes
        const spRow = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
        for (const [label, side] of [['Esquerdo', 'left'], ['Direito', 'right']]) {
            const b = new St.Button({label: `Som ${label}`, style_class: 'button casa-pill', can_focus: true, x_expand: true});
            b.connect('clicked', () => playSpeaker(side));
            spRow.add_child(b);
        }
        box.add_child(spRow);
        this.addWidget(box);

        this._camera = new CameraTest(content => {
            if (this._camView) {
                this._camView.content = content;
                this._camMsg.visible = false;
            }
        }, msg => {
            if (!this._camView)
                return;
            this._camBtn.label = 'Testar câmera';
            this._camView.visible = false;
            this._camMsg.text = msg ?? '';
            this._camMsg.visible = !!msg;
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
        this._cams = listCameras();
        this._camIndex = 0;
        if (!this._cams.length) {
            this._camMsg.text = 'Nenhuma câmera encontrada.';
            this._camMsg.visible = true;
            return;
        }
        this._startCamera();
    }

    _startCamera() {
        const cam = this._cams[this._camIndex];
        this._camBtn.label = 'Parar câmera';
        this._camSwap.visible = this._cams.length > 1;
        this._camView.visible = true;
        this._camMsg.text = cam ? `Câmera: ${cam.name}` : 'Câmera de teste';
        this._camMsg.visible = true;
        this._camera.start(cam?.node);
    }

    _stopCamera() {
        this._camera.stop();
        this._camBtn.label = 'Testar câmera';
        this._camView.visible = false;
        this._camSwap.visible = false;
        this._camMsg.visible = false;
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
        if (this._q)
            return;
        this._q = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._q = 0;
            this._scan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _windows() {
        const wins = global.get_window_actors().map(a => a.meta_window).filter(w => !w.is_skip_taskbar());
        return APPS.map(app => ({app, wins: wins.filter(w => app.match(w))})).filter(x => x.wins.length);
    }

    _checkCamera() {
        if (this._destroyed || this._camChecking)
            return;
        this._camChecking = true;
        this._camTick = (this._camTick + 1) % 3;

        const finish = active => {
            this._camChecking = false;
            if (this._destroyed)
                return;
            if (this._cameraActive !== active) {
                this._cameraActive = active;
                global._shelldeck?.galaxy?.setEcosystemFocus?.(active, 'reuniao');
                if (active)
                    this._scan();
                else
                    this._syncVisible();
            }
        };

        const checkPipeWire = () => {
            // Evita rodar pw-dump em todo ciclo quando não há app de reunião aberto e não é o ciclo periódico
            if (!this._found?.length && !this._cameraActive && this._camTick !== 0) {
                finish(false);
                return;
            }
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
                        const running = nodes.some(n =>
                            n?.info?.props?.['media.class'] === 'Video/Source' &&
                            n?.info?.state === 'running'
                        );
                        finish(running);
                    } catch (_e) {
                        finish(false);
                    }
                });
            } catch (_e) {
                finish(false);
            }
        };

        // Enumera /dev/video* de forma 100% assíncrona (sem travar a main thread)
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
                                        finish(true);
                                    } catch (_e3) {
                                        checkPipeWire();
                                    }
                                });
                                return;
                            } catch (_e4) {}
                        }
                        checkPipeWire();
                    });
                } catch (_e) {
                    checkPipeWire();
                }
            });
    }

    _syncVisible() {
        const show = this._cameraActive || this.menu.isOpen;
        this.container.visible = show;
        this.visible = show;
    }

    _scan() {
        if (!this._body)
            return;
        this._found = this._windows();
        this._body.destroy_all_children();
        this._card.setDetail(this._found.length ? this._found.map(f => f.app.name).join(' · ') : 'Nenhuma reunião aberta');
        for (const {app, wins} of this._found) {
            this._body.add_child(new St.Label({text: app.name, style_class: 'agenda-day'}));
            const row = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
            const btn = (label, icon, action) => {
                const b = new St.Button({style_class: 'button casa-pill', can_focus: true, x_expand: true,
                    child: new St.BoxLayout({style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER})});
                b.child.add_child(new St.Icon({icon_name: icon, icon_size: 16}));
                b.child.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
                b.connect('clicked', () => this.send(wins[0], app.keys[action]));
                return b;
            };
            row.add_child(btn('Mudo', 'microphone-sensitivity-muted-symbolic', 'mic'));
            row.add_child(btn('Câmera', 'camera-video-symbolic', 'cam'));
            if (app.keys.hang)
                row.add_child(btn('Sair', 'call-stop-symbolic', 'hang'));
            this._body.add_child(row);
        }
        if (!this._found.length) {
            const l = new St.Label({text: 'Abra o Teams ou uma reunião do Meet para usar os atalhos.', style_class: 'agenda-empty'});
            l.clutter_text.line_wrap = true;
            this._body.add_child(l);
        }
        const hub = global._shelldeck?.galaxy;
        if (hub) {
            const camOn = !!hub.state?.s26?.camRunning;
            const s26Btn = new St.Button({
                style_class: camOn ? 'button casa-pill casa-pill-on' : 'button casa-pill',
                can_focus: true,
                x_expand: true,
                child: new St.BoxLayout({style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER}),
            });
            s26Btn.child.add_child(new St.Icon({icon_name: 'phone-symbolic', icon_size: 15}));
            s26Btn.child.add_child(new St.Label({
                text: camOn ? 'Parar Webcam S26 Ultra' : 'Usar S26 Ultra como Webcam 4K',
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

    /** Leva a janela ao foco, envia o atalho e devolve o foco à janela anterior. */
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
                // Nunca envia Ctrl+D / Ctrl+Shift+H se a janela alvo não ganhou foco!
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
        global._shelldeck?.galaxy?.setEcosystemFocus?.(false, 'reuniao');
        this._camera?.stop();
        this._mic?.stop();
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        this._body = null;
        this._camView = this._level = null;
        super.destroy();
    }
});
