// Teste de câmera, microfone e alto-falantes antes de entrar numa reunião.
//  - câmera: pipeline GStreamer via PipeWire (permite compartilhar a webcam mesmo com outro app aberto)
//    com fallback automático para v4l2src, enviando quadros JPEG (~10 fps) para o ShellDeck;
//  - microfone: lê o áudio de entrada com `parec` e calcula o nível (nada é gravado nem enviado);
//  - alto-falantes: toca os sons de teste esquerdo/direito do tema de sons.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {imageContent} from './imageUtil.js';

const DEC = new TextDecoder();
const MAX_BUF_BYTES = 2 * 1024 * 1024; // teto de segurança contra stream corrompido

function readPwVideoNodesAsync(cancellable = null) {
    return new Promise(resolve => {
        try {
            const proc = Gio.Subprocess.new(['pw-dump', 'Node'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            let done = false;
            let tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
                tid = 0;
                if (!done) {
                    try { proc.force_exit(); } catch (_e) {}
                }
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, cancellable, (p, res) => {
                done = true;
                if (tid) {
                    try { GLib.source_remove(tid); } catch (_e) {}
                    tid = 0;
                }
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    const nodes = JSON.parse(out || '[]');
                    const cams = [];
                    for (const n of nodes) {
                        const props = n?.info?.props;
                        if (!props) continue;
                        const mclass = String(props['media.class'] || '');
                        if (!mclass.startsWith('Video/Source')) continue;
                        const id = String(n.id ?? '');
                        if (!/^\d+$/.test(id)) continue;
                        const name = String(props['node.nick'] || props['node.description'] || props['api.v4l2.cap.card'] || `Câmera ${id}`)
                            .split(':')[0].trim();
                        if (/\b(IR|infrared|infravermelho)\b/i.test(name)) continue;
                        const v4l2Path = typeof props['api.v4l2.path'] === 'string' && /^\/dev\/video\d+$/.test(props['api.v4l2.path'])
                            ? props['api.v4l2.path'] : null;
                        cams.push({pwId: id, node: v4l2Path, name});
                    }
                    resolve(cams);
                } catch (_e) {
                    resolve([]);
                }
            });
        } catch (_e) {
            resolve([]);
        }
    });
}

// ---------------- câmeras (PipeWire + nós de captura V4L2) ----------------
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
                    return DEC.decode(GLib.file_get_contents(`/sys/class/video4linux/${node}/${f}`)[1]).trim();
                } catch (_e) {
                    return '';
                }
            };
            if (read('index') !== '0')
                continue; // só o nó principal de cada câmera (os demais são metadados)
            const name = read('name').split(':')[0].trim() || node;
            if (/\b(IR|infrared|infravermelho)\b/i.test(name))
                continue;
            out.push({node: `/dev/${node}`, pwId: null, name});
        }
        en.close(null);
    } catch (_e) { /* sem câmeras */ }
    return out.sort((a, b) => a.node.localeCompare(b.node));
}

export async function listCamerasAsync(cancellable = null) {
    const [pwCams, v4lCams] = await Promise.all([
        readPwVideoNodesAsync(cancellable),
        Promise.resolve(listCameras()),
    ]);
    const merged = [];
    const seenNodes = new Set();

    // Primeiro os nós V4L2 enriquecidos com seu pwId do PipeWire (permite uso compartilhado)
    for (const v of v4lCams) {
        const match = pwCams.find(p => p.node === v.node);
        merged.push({
            node: v.node,
            pwId: match?.pwId ?? null,
            name: match?.name || v.name,
        });
        seenNodes.add(v.node);
    }
    // Depois câmeras somente-PipeWire (ex.: libcamera / webcam virtual / S26)
    for (const p of pwCams) {
        if (p.node && seenNodes.has(p.node)) continue;
        merged.push({node: p.node, pwId: p.pwId, name: p.name});
    }
    return merged;
}

// Lê a saída de um subprocesso em pedaços com cancelamento limpo
function pump(proc, cancellable, onChunk, onEnd) {
    const stream = proc.get_stdout_pipe();
    const loop = () => {
        if (cancellable?.is_cancelled?.()) {
            onEnd();
            return;
        }
        stream.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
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
    };
    loop();
}

function buildPipelineArgv(sourceArgs, {mirror = false, width = 320, height = 180} = {}) {
    const w = Math.max(120, Math.min(640, Math.round(width)));
    const h = Math.max(90, Math.min(480, Math.round(height)));
    const argv = ['gst-launch-1.0', '-q', ...sourceArgs, '!', 'videoconvert'];
    if (mirror)
        argv.push('!', 'videoflip', 'method=horizontal-flip');
    argv.push(
        '!', 'videoscale', 'add-borders=true',
        '!', `video/x-raw,width=${w},height=${h}`,
        '!', 'videorate', 'drop-only=true', 'max-rate=10',
        '!', 'jpegenc', 'quality=75',
        '!', 'fdsink', 'fd=1'
    );
    return argv;
}

export class CameraTest {
    constructor(onFrame, onStop) {
        this._onFrame = onFrame;
        this._onStop = onStop;
        this._proc = null;
        this._cancellable = null;
        this._watchdogId = 0;
        this._buf = new Uint8Array(0);
        this._gen = 0;
    }

    get running() {
        return Boolean(this._proc);
    }

    start(device, {pwId = null, mirror = false, width = 320, height = 180} = {}) {
        this.stop();
        const gen = ++this._gen;
        const validDev = typeof device === 'string' && /^\/dev\/video\d+$/.test(device) ? device : null;
        const validPw = pwId !== null && pwId !== undefined && /^\d+$/.test(String(pwId)) ? String(pwId) : null;

        if (!validDev && !validPw) {
            this._onStop('Nenhuma câmera válida encontrada.');
            return;
        }

        const startWithCandidates = resolvedPwId => {
            if (gen !== this._gen)
                return;
            const candidates = [];
            // 1) PipeWire MJPG (compartilhável com outros apps como Teams/Meet/Câmera!)
            if (resolvedPwId) {
                candidates.push(buildPipelineArgv(
                    ['pipewiresrc', `path=${resolvedPwId}`, '!', 'image/jpeg', '!', 'jpegdec'],
                    {mirror, width, height}
                ));
                // 2) PipeWire Raw (câmeras que expõem YUY2/NV12 no PipeWire)
                candidates.push(buildPipelineArgv(
                    ['pipewiresrc', `path=${resolvedPwId}`, '!', 'video/x-raw'],
                    {mirror, width, height}
                ));
            }
            // 3) Fallback direto V4L2
            if (validDev) {
                candidates.push(buildPipelineArgv(
                    ['v4l2src', `device=${validDev}`],
                    {mirror, width, height}
                ));
            }
            this._tryCandidates(candidates, 0, gen);
        };

        if (validPw) {
            startWithCandidates(validPw);
        } else {
            const canc = new Gio.Cancellable();
            this._cancellable = canc;
            readPwVideoNodesAsync(canc).then(nodes => {
                if (gen !== this._gen) return;
                const found = nodes.find(n => n.node === validDev);
                startWithCandidates(found?.pwId ?? null);
            }).catch(() => {
                if (gen === this._gen)
                    startWithCandidates(null);
            });
        }
    }

    _tryCandidates(candidates, idx, gen) {
        if (gen !== this._gen)
            return;
        if (idx >= candidates.length) {
            this._proc = null;
            this._onStop('A câmera não respondeu (verifique se está conectada ou bloqueada).');
            return;
        }
        const argv = candidates[idx];
        let proc;
        try {
            proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            if (idx + 1 < candidates.length) {
                this._tryCandidates(candidates, idx + 1, gen);
            } else {
                this._onStop(`Não foi possível abrir a câmera: ${e.message}`);
            }
            return;
        }
        const canc = new Gio.Cancellable();
        this._proc = proc;
        this._cancellable = canc;
        this._buf = new Uint8Array(0);
        this._gotFrame = false;

        // Watchdog: se o candidato não entregar o 1º quadro em 3,5 s, encerra e avança para o próximo
        this._clearWatchdog();
        this._watchdogId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3500, () => {
            this._watchdogId = 0;
            if (this._proc === proc && gen === this._gen && !this._gotFrame) {
                try { canc.cancel(); } catch (_e) {}
                try { proc.force_exit(); } catch (_e) {}
            }
            return GLib.SOURCE_REMOVE;
        });

        pump(proc, canc, chunk => {
            if (this._proc === proc && gen === this._gen)
                this._feed(chunk);
        }, () => {
            if (this._proc !== proc || gen !== this._gen)
                return;
            this._clearWatchdog();
            this._proc = null;
            try { proc.force_exit(); } catch (_e) {}
            if (!this._gotFrame && idx + 1 < candidates.length) {
                this._tryCandidates(candidates, idx + 1, gen);
                return;
            }
            this._onStop(this._gotFrame ? null : 'A câmera não respondeu (pode estar em uso exclusivo por outro app).');
        });
    }

    _clearWatchdog() {
        if (this._watchdogId) {
            try { GLib.source_remove(this._watchdogId); } catch (_e) {}
            this._watchdogId = 0;
        }
    }

    _feed(chunk) {
        const merged = new Uint8Array(this._buf.length + chunk.length);
        merged.set(this._buf, 0);
        merged.set(chunk, this._buf.length);
        this._buf = merged.length > MAX_BUF_BYTES ? merged.slice(merged.length - MAX_BUF_BYTES) : merged;

        // quadros JPEG: começam em FF D8 e terminam em FF D9
        let latest = null;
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
                break;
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
                break;
            }
            latest = this._buf.slice(s, e);
            this._buf = this._buf.slice(e);
        }
        // Decodifica apenas o quadro mais recente deste lote (evita fila/latência no compositor)
        if (latest) {
            if (!this._gotFrame) {
                this._gotFrame = true;
                this._clearWatchdog();
            }
            try {
                this._onFrame(imageContent(new GLib.Bytes(latest)));
            } catch (_e) { /* quadro ruim: ignora */ }
        }
    }

    stop() {
        this._gen++;
        this._clearWatchdog();
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        const p = this._proc;
        this._proc = null;
        this._buf = new Uint8Array(0);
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
        this._cancellable = null;
        this._carry = new Uint8Array(0);
    }

    get running() {
        return Boolean(this._proc);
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
        const canc = new Gio.Cancellable();
        this._cancellable = canc;
        this._got = false;
        pump(proc, canc, chunk => { if (this._proc === proc) this._feed(chunk); }, () => {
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
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        const p = this._proc;
        this._proc = null;
        this._carry = new Uint8Array(0);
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
