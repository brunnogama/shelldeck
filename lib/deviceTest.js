// Teste de câmera, microfone e alto-falantes antes de entrar numa reunião.
//  - câmera: pipeline GStreamer que manda quadros JPEG pequenos (uns 6 por segundo) para o Meny;
//  - microfone: lê o áudio de entrada com `parec` e calcula o nível (nada é gravado nem enviado);
//  - alto-falantes: toca os sons de teste esquerdo/direito do tema de sons.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {imageContent} from './imageUtil.js';

// ---------------- câmeras (nós de captura do V4L2) ----------------
export function listCameras() {
    const out = [];
    try {
        const dir = Gio.File.new_for_path('/sys/class/video4linux');
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null))) {
            const node = info.get_name();
            if (!/^video\d+$/.test(node))
                continue;
            const read = f => {
                try {
                    return new TextDecoder().decode(GLib.file_get_contents(`/sys/class/video4linux/${node}/${f}`)[1]).trim();
                } catch (_e) {
                    return '';
                }
            };
            if (read('index') !== '0')
                continue; // só o nó principal de cada câmera (os demais são metadados)
            const name = read('name').split(':')[0] || node;
            if (/\b(IR|infrared|infravermelho)\b/i.test(name))
                continue;
            out.push({node: `/dev/${node}`, name});
        }
        en.close(null);
    } catch (_e) { /* sem câmeras */ }
    return out.sort((a, b) => a.node.localeCompare(b.node));
}

// Lê a saída de um subprocesso em pedaços
function pump(proc, onChunk, onEnd) {
    const stream = proc.get_stdout_pipe();
    const loop = () => stream.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, null, (s, res) => {
        let bytes;
        try {
            bytes = s.read_bytes_finish(res);
        } catch (_e) {
            onEnd();
            return;
        }
        if (!bytes || bytes.get_size() === 0) {
            onEnd();
            return;
        }
        onChunk(bytes.toArray());
        loop();
    });
    loop();
}

export class CameraTest {
    constructor(onFrame, onStop) {
        this._onFrame = onFrame;
        this._onStop = onStop;
        this._proc = null;
        this._buf = new Uint8Array(0);
    }

    get running() {
        return !!this._proc;
    }

    start(device, {mirror = false, width = 320, height = 180} = {}) {
        this.stop();
        if (!device || !/^\/dev\/video\d+$/.test(device)) {
            this._onStop('Dispositivo de câmera inválido.');
            return;
        }
        const argv = ['gst-launch-1.0', '-q', 'v4l2src', `device=${device}`, '!', 'videoconvert'];
        if (mirror)
            argv.push('!', 'videoflip', 'method=horizontal-flip');
        argv.push(
            '!', 'videoscale', 'add-borders=true', '!',
            `video/x-raw,width=${width},height=${height}`, '!', 'videorate', '!', 'video/x-raw,framerate=10/1', '!',
            'jpegenc', 'quality=75', '!', 'fdsink', 'fd=1'
        );
        try {
            this._proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._onStop(`Não foi possível abrir a câmera: ${e.message}`);
            return;
        }
        const proc = this._proc;
        this._buf = new Uint8Array(0);
        this._gotFrame = false;
        pump(proc, chunk => { if (this._proc === proc) this._feed(chunk); }, () => {
            if (this._proc !== proc)
                return;
            this._proc = null;
            this._onStop(this._gotFrame ? null : 'A câmera não respondeu (pode estar em uso por outro app).');
        });
    }

    _feed(chunk) {
        const merged = new Uint8Array(this._buf.length + chunk.length);
        merged.set(this._buf, 0);
        merged.set(chunk, this._buf.length);
        this._buf = merged;
        // quadros JPEG: começam em FF D8 e terminam em FF D9
        for (;;) {
            let s = -1;
            for (let i = 0; i < this._buf.length - 1; i++) {
                if (this._buf[i] === 0xFF && this._buf[i + 1] === 0xD8) {
                    s = i;
                    break;
                }
            }
            if (s < 0) {
                this._buf = this._buf.slice(Math.max(0, this._buf.length - 1));
                return;
            }
            let e = -1;
            for (let i = s + 2; i < this._buf.length - 1; i++) {
                if (this._buf[i] === 0xFF && this._buf[i + 1] === 0xD9) {
                    e = i + 2;
                    break;
                }
            }
            if (e < 0) {
                this._buf = this._buf.slice(s);
                return;
            }
            const frame = this._buf.slice(s, e);
            this._buf = this._buf.slice(e);
            this._gotFrame = true;
            try {
                this._onFrame(imageContent(new GLib.Bytes(frame)));
            } catch (_e) { /* quadro ruim: ignora */ }
        }
    }

    stop() {
        const p = this._proc;
        this._proc = null;
        if (p) {
            try {
                p.force_exit();
            } catch (_e) { /* já saiu */ }
        }
    }
}

// ---------------- microfone ----------------
export class MicTest {
    constructor(onLevel, onStop) {
        this._onLevel = onLevel;
        this._onStop = onStop;
        this._proc = null;
        this._carry = new Uint8Array(0);
    }

    get running() {
        return !!this._proc;
    }

    start() {
        this.stop();
        const argv = ['parec', '--format=s16le', '--rate=16000', '--channels=1', '--latency-msec=60'];
        try {
            this._proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            this._onStop(`Não foi possível abrir o microfone: ${e.message}`);
            return;
        }
        const proc = this._proc;
        this._got = false;
        pump(proc, chunk => { if (this._proc === proc) this._feed(chunk); }, () => {
            if (this._proc !== proc)
                return;
            this._proc = null;
            this._onStop(this._got ? null : 'O microfone não respondeu.');
        });
    }

    _feed(chunk) {
        const data = new Uint8Array(this._carry.length + chunk.length);
        data.set(this._carry, 0);
        data.set(chunk, this._carry.length);
        const n = Math.floor(data.length / 2);
        this._carry = data.slice(n * 2);
        if (!n)
            return;
        const view = new DataView(data.buffer, data.byteOffset, n * 2);
        let sum = 0;
        for (let i = 0; i < n; i++) {
            const v = view.getInt16(i * 2, true);
            sum += v * v;
        }
        const rms = Math.sqrt(sum / n) / 32768;
        const db = rms > 0 ? 20 * Math.log10(rms) : -90;
        this._got = true;
        this._onLevel(Math.max(0, Math.min(1, (db + 60) / 60)));
    }

    stop() {
        const p = this._proc;
        this._proc = null;
        if (p) {
            try {
                p.force_exit();
            } catch (_e) { /* já saiu */ }
        }
    }
}

// ---------------- alto-falantes ----------------
export function playSpeaker(side) {
    const name = side === 'left' ? 'audio-channel-front-left' : side === 'right' ? 'audio-channel-front-right' : 'audio-test-signal';
    try {
        global.display.get_sound_player().play_from_theme(name, 'Teste de som', null);
        return true;
    } catch (e) {
        console.error(`[meny] teste de som: ${e.message}`);
        return false;
    }
}
