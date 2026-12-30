// FlowEngine: motor nativo Wayland (GNOME Shell / Mutter 51) do ShellDeck Flow.
// Suporta dois modos no mesmo fluxo contínuo de borda ("como se fosse outro monitor"):
//   1) 'kvm' (padrão): captura input local e transmite por UDP autenticado (HMAC-SHA256)
//      para o outro Fedora com ShellDeck, onde Clutter.VirtualInputDevice injeta mouse,
//      scroll e teclado.
//   2) 'logitech': envia comando HID++ 2.0 (Change Host) para trocar MX Master 3 + MX Keys
//      juntos de canal Easy-Switch, enquanto posiciona o cursor e sincroniza clipboard via LAN.
//
// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ENC = new TextEncoder();
const DEC = new TextDecoder();

const DEFAULT_UDP_PORT = 53320;
const EDGE_POLL_MS = 35;
const HEARTBEAT_MS = 500;
const HEARTBEAT_TIMEOUT_MS = 2800;
const REENTRY_COOLDOWN_MS = 450;
const RETURN_PUSH_THRESHOLD = 14;
const MAX_CLIPBOARD_BYTES = 16384;
const REPLAY_WINDOW_MS = 15000;
const REPLAY_SEQ_WINDOW = 64;
const MIN_SHARED_KEY_LEN = 16;
const SMOOTH_SCROLL_SCALE = 10;

const SECRET_MIMES = new Set([
    'x-kde-passwordManagerHint',
    'application/x-gnome-password',
    'text/x-password',
]);

function oppositeEdge(edge) {
    switch (edge) {
        case 'left': return 'right';
        case 'right': return 'left';
        case 'top': return 'bottom';
        case 'bottom': return 'top';
        default: return 'left';
    }
}

function getMonitorAt(x, y) {
    const mons = Main.layoutManager?.monitors ?? [];
    for (const m of mons) {
        if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
            return m;
    }
    return Main.layoutManager?.primaryMonitor ?? mons[0] ?? {x: 0, y: 0, width: 1920, height: 1080};
}

function hasAdjacentMonitor(mon, edge) {
    const mons = Main.layoutManager?.monitors ?? [];
    for (const other of mons) {
        if (other === mon)
            continue;
        if (edge === 'right' && other.x >= mon.x + mon.width - 2 &&
            other.y < mon.y + mon.height && other.y + other.height > mon.y)
            return true;
        if (edge === 'left' && other.x + other.width <= mon.x + 2 &&
            other.y < mon.y + mon.height && other.y + other.height > mon.y)
            return true;
        if (edge === 'bottom' && other.y >= mon.y + mon.height - 2 &&
            other.x < mon.x + mon.width && other.x + other.width > mon.x)
            return true;
        if (edge === 'top' && other.y + other.height <= mon.y + 2 &&
            other.x < mon.x + mon.width && other.x + other.width > mon.x)
            return true;
    }
    return false;
}

function getOuterMonitorForEdge(edge) {
    const mons = Main.layoutManager?.monitors ?? [];
    if (!mons.length)
        return {x: 0, y: 0, width: 1920, height: 1080};
    let best = mons[0];
    for (const m of mons) {
        if (edge === 'left' && m.x < best.x) best = m;
        else if (edge === 'right' && (m.x + m.width) > (best.x + best.width)) best = m;
        else if (edge === 'top' && m.y < best.y) best = m;
        else if (edge === 'bottom' && (m.y + m.height) > (best.y + best.height)) best = m;
    }
    return best;
}

function constantTimeEquals(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length)
        return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++)
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

function truncateUtf8(str, maxBytes) {
    if (!str)
        return '';
    const encoded = ENC.encode(str);
    if (encoded.length <= maxBytes)
        return str;
    // Recorta sem quebrar caractere UTF-8 no meio
    let end = maxBytes;
    while (end > 0 && (encoded[end] & 0xC0) === 0x80)
        end--;
    return DEC.decode(encoded.subarray(0, end));
}

export class FlowEngine {
    constructor(settings, extensionDir) {
        this._settings = settings;
        this._extensionDir = extensionDir;
        this._helperPath = extensionDir.get_child('lib').get_child('shelldeck_flow.py').get_path();
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'flow']);
        this._statusPath = GLib.build_filenamev([this._cacheDir, 'status.json']);

        this._enabled = false;
        this._locked = false;
        this._status = {running: false, peers: [], logitech: [], local_ips: []};
        this._listeners = new Set();

        // Sessão criptográfica / anti-replay (indexado por sid com janela deslizante)
        this._sessionId = GLib.uuid_string_random().slice(0, 12);
        this._txSeq = 0;
        this._rxReplay = new Map(); // sid -> {maxSeq, seen: Set<number>, lastMs}

        // Rede UDP direta (baixa latência)
        this._sock = null;
        this._sockSource = null;

        // Estado Host (enviando input para PC remoto)
        this._capturing = false;
        this._handshakeAcked = false;
        this._captureActor = null;
        this._grab = null;
        this._captureConnId = 0;
        this._centerX = 0;
        this._centerY = 0;
        this._activeTarget = null; // {ip, port, name, id}
        this._activeEdge = 'right';
        this._activeMonitor = null;
        this._lastAckMs = 0;
        this._hbId = 0;
        this._hostPressedKeys = new Set();
        this._hostPressedBtns = new Set();

        // Estado Cliente (recebendo input de outro PC)
        this._receivingFrom = null; // {ip, port, name, hostEdge}
        this._vPointer = null;
        this._vKeyboard = null;
        this._remotePressedKeys = new Set();
        this._remotePressedBtns = new Set();
        this._remoteKeySeq = new Map();
        this._remoteBtnSeq = new Map();
        this._returnPushAcc = 0;
        this._clientIdleId = 0;

        // Detecção de borda
        this._edgePollId = 0;
        this._edgeHitSince = 0;
        this._cooldownUntil = 0;

        // Feedback visual na borda
        this._edgeGlow = null;
        this._edgeGlowHideId = 0;

        // Monitor do status.json do daemon Python
        this._statusMonitor = null;
        this._reloadDebounceId = 0;

        // Sincronização bidirecional de área de transferência (texto)
        this._selectionConnId = 0;
        this._clipDebounceId = 0;
        this._lastReceivedClip = null;
    }

    _getSeat() {
        try {
            return global.stage?.context?.get_backend?.()?.get_default_seat?.()
                ?? global.backend?.get_default_seat?.()
                ?? null;
        } catch (_e) {
            return null;
        }
    }

    _getCursorTracker() {
        try {
            return global.backend?.get_cursor_tracker?.() ?? null;
        } catch (_e) {
            return null;
        }
    }

    _getSharedKey() {
        return (this._settings.get_string('flow-shared-key') || '').trim();
    }

    hasSharedKey() {
        return this._getSharedKey().length >= MIN_SHARED_KEY_LEN;
    }

    onStateChanged(cb) {
        this._listeners.add(cb);
        return () => this._listeners.delete(cb);
    }

    _emitState() {
        for (const cb of this._listeners) {
            try {
                cb(this.getState());
            } catch (e) {
                console.error(`[meny] flowEngine listener: ${e.message}`);
            }
        }
    }

    getState() {
        const peer = this.getActivePeer();
        return {
            enabled: this._settings.get_boolean('flow-enabled'),
            hasKey: this.hasSharedKey(),
            mode: this._settings.get_string('flow-mode') || 'kvm',
            edge: this._settings.get_string('flow-edge') || 'right',
            edgeLocked: this._settings.get_boolean('flow-edge-locked'),
            capturing: this._capturing,
            receiving: Boolean(this._receivingFrom),
            activeTarget: this._capturing ? this._activeTarget : null,
            receivingFrom: this._receivingFrom,
            selectedPeer: peer,
            status: this._status,
        };
    }

    getActivePeer() {
        const manualIp = (this._settings.get_string('flow-manual-ip') || '').trim();
        const peers = Array.isArray(this._status.peers) ? this._status.peers : [];
        const savedId = (this._settings.get_string('flow-target-peer-id') || '').trim();

        // Se o usuário escolheu explicitamente um peer, nunca cai em outro desconhecido se ele sumir
        if (savedId && !savedId.startsWith('manual:')) {
            return peers.find(p => p.id === savedId) ?? null;
        }
        // IP manual tem prioridade quando preenchido
        if (manualIp) {
            const [ip, portStr] = manualIp.split(':');
            return {
                id: `manual:${ip}`,
                name: ip,
                ip,
                udp_port: Number(portStr) || (this._settings.get_int('flow-udp-port') || DEFAULT_UDP_PORT),
                os: 'Manual',
                manual: true,
            };
        }
        // Sem seleção explícita, só auto-seleciona se houver exatamente 1 peer na LAN
        if (peers.length === 1)
            return peers[0];
        return null;
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._stopCapture(false);
            this._releaseAllRemoteInputs();
            this._emitState();
        }
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._locked = Boolean(Main.sessionMode.isLocked);

        this._watchStatusFile();
        this._loadStatusFile();

        if (this._settings.get_boolean('flow-autostart'))
            this.runHelper(['setup']);

        this._settings.connectObject(
            'changed::flow-enabled', () => this._syncRunning(),
            'changed::flow-autostart', () => {
                if (this._settings.get_boolean('flow-autostart'))
                    this.runHelper(['setup']);
                else
                    this.runHelper(['stop']);
            },
            'changed::flow-udp-port', () => {
                const port = this._settings.get_int('flow-udp-port') || DEFAULT_UDP_PORT;
                this.runHelper(['set-port', String(port)]);
                if (this._settings.get_boolean('flow-enabled')) {
                    this._closeSocket();
                    this._openSocket();
                }
            },
            'changed::flow-shared-key', () => {
                this._rxReplay.clear();
                this._emitState();
            },
            'changed::flow-mode', () => this._emitState(),
            'changed::flow-edge', () => this._emitState(),
            'changed::flow-edge-locked', () => this._emitState(),
            'changed::flow-target-peer-id', () => this._emitState(),
            'changed::flow-manual-ip', () => this._emitState(),
            this);

        this._bindShortcut();
        this._watchClipboard();
        this._syncRunning();
    }

    disable() {
        this._enabled = false;
        this._settings?.disconnectObject(this);
        this._unbindShortcut();
        this._unwatchClipboard();
        this._stopCapture(false);
        this._releaseAllRemoteInputs();
        this._stopEdgePoll();
        this._closeSocket();
        this._destroyEdgeGlow();

        if (this._clientIdleId) {
            GLib.source_remove(this._clientIdleId);
            this._clientIdleId = 0;
        }
        if (this._reloadDebounceId) {
            GLib.source_remove(this._reloadDebounceId);
            this._reloadDebounceId = 0;
        }
        if (this._statusMonitor) {
            this._statusMonitor.cancel();
            this._statusMonitor = null;
        }
        this._vPointer = null;
        this._vKeyboard = null;
        this._rxReplay.clear();
        this._listeners.clear();
    }

    _syncRunning() {
        const active = this._enabled && this._settings.get_boolean('flow-enabled');
        if (active) {
            this._openSocket();
            this._startEdgePoll();
        } else {
            this._stopCapture(false);
            this._releaseAllRemoteInputs();
            this._stopEdgePoll();
            this._closeSocket();
        }
        this._emitState();
    }

    // ---- Daemon helper & status.json ----

    runHelper(args, onDone = null) {
        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._helperPath, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                let ok = false, out = '', err = '';
                try {
                    [, out, err] = p.communicate_utf8_finish(res);
                    ok = p.get_successful();
                } catch (e) {
                    err = e.message;
                }
                if (this._enabled && ok && out.trim().startsWith('{') &&
                    ['status', 'setup', 'stop', 'discover', 'set-port'].includes(args[0])) {
                    try {
                        this._status = JSON.parse(out);
                        this._emitState();
                    } catch (_e) {}
                }
                onDone?.(ok, out ?? '', err ?? '');
            });
        } catch (e) {
            onDone?.(false, '', e.message);
        }
    }

    _watchStatusFile() {
        try {
            GLib.mkdir_with_parents(this._cacheDir, 0o755);
            const dir = Gio.File.new_for_path(this._cacheDir);
            this._statusMonitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._statusMonitor.connect('changed', (_mon, file) => {
                if (file?.get_basename() !== 'status.json')
                    return;
                if (this._reloadDebounceId)
                    GLib.source_remove(this._reloadDebounceId);
                this._reloadDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                    this._reloadDebounceId = 0;
                    this._loadStatusFile();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.error(`[meny] flowEngine watchStatus: ${e.message}`);
        }
    }

    _loadStatusFile() {
        const file = Gio.File.new_for_path(this._statusPath);
        file.load_contents_async(null, (f, res) => {
            if (!this._enabled)
                return;
            try {
                const [, bytes] = f.load_contents_finish(res);
                this._status = JSON.parse(DEC.decode(bytes));
                this._emitState();
            } catch (_e) {}
        });
    }

    // ---- Atalho global ----

    _bindShortcut() {
        try {
            Main.wm.addKeybinding(
                'flow-toggle-shortcut',
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.SYSTEM_MODAL,
                () => this.toggleSwitchNow());
        } catch (e) {
            console.error(`[meny] flowEngine shortcut: ${e.message}`);
        }
    }

    _unbindShortcut() {
        try {
            Main.wm.removeKeybinding('flow-toggle-shortcut');
        } catch (_e) {}
    }

    toggleSwitchNow() {
        if (!this._settings.get_boolean('flow-enabled')) {
            this._showOsd('network-transmit-receive-symbolic', 'ShellDeck Flow desativado');
            return;
        }
        if (this._capturing) {
            this._stopCapture(true, 0.5);
            return;
        }
        const mon = Main.layoutManager.primaryMonitor ?? Main.layoutManager.monitors[0];
        this._triggerSwitchToPeer(0.5, mon);
    }

    // ---- Socket UDP direto com autenticação HMAC-SHA256 ----

    _openSocket() {
        if (this._sock)
            return;
        try {
            const port = this._settings.get_int('flow-udp-port') || DEFAULT_UDP_PORT;
            const sock = Gio.Socket.new(
                Gio.SocketFamily.IPV4,
                Gio.SocketType.DATAGRAM,
                Gio.SocketProtocol.UDP);
            sock.set_blocking(false);
            try {
                sock.set_option(1 /* SOL_SOCKET */, 2 /* SO_REUSEADDR */, 1);
            } catch (_e) {}
            const addr = Gio.InetSocketAddress.new(
                Gio.InetAddress.new_any(Gio.SocketFamily.IPV4),
                port);
            sock.bind(addr, true);

            const src = sock.create_source(GLib.IOCondition.IN, null);
            src.set_callback(() => {
                this._drainSocket();
                return GLib.SOURCE_CONTINUE;
            });
            src.attach(null);

            this._sock = sock;
            this._sockSource = src;
        } catch (e) {
            console.error(`[meny] flowEngine openSocket: ${e.message}`);
        }
    }

    _closeSocket() {
        if (this._sockSource) {
            this._sockSource.destroy();
            this._sockSource = null;
        }
        if (this._sock) {
            try {
                this._sock.close();
            } catch (_e) {}
            this._sock = null;
        }
    }

    _getMyIdentifiers() {
        const ids = new Set(['127.0.0.1']);
        if (this._status?.device_id)
            ids.add(String(this._status.device_id));
        if (Array.isArray(this._status?.local_ips)) {
            for (const ip of this._status.local_ips)
                ids.add(String(ip));
        }
        return ids;
    }

    _signEnvelope(payload, dst) {
        const key = this._getSharedKey();
        if (key.length < MIN_SHARED_KEY_LEN || !dst)
            return null;
        const seq = ++this._txSeq;
        const ts = Date.now();
        const pStr = JSON.stringify(payload);
        const body = `${this._sessionId}:${dst}:${seq}:${ts}:${pStr}`;
        const h = GLib.compute_hmac_for_string(
            GLib.ChecksumType.SHA256,
            ENC.encode(key),
            body,
            -1);
        return JSON.stringify({sid: this._sessionId, dst, s: seq, ts, p: payload, h});
    }

    _verifyEnvelope(raw) {
        const key = this._getSharedKey();
        if (key.length < MIN_SHARED_KEY_LEN)
            return null;
        let env;
        try {
            env = JSON.parse(raw);
        } catch (_e) {
            return null;
        }
        if (!env || typeof env !== 'object' || !env.p || typeof env.p !== 'object')
            return null;
        const {sid, dst, s, ts, p, h} = env;
        if (typeof sid !== 'string' || typeof dst !== 'string' ||
            typeof s !== 'number' || !Number.isInteger(s) || s <= 0 ||
            typeof ts !== 'number' || typeof h !== 'string')
            return null;

        // Rejeita pacotes que não são destinados a este computador
        if (!this._getMyIdentifiers().has(dst))
            return null;

        // Janela temporal anti-replay (15s)
        const nowMs = Date.now();
        if (Math.abs(nowMs - ts) > REPLAY_WINDOW_MS)
            return null;

        // Verifica assinatura HMAC-SHA256 (inclui destinatário)
        const body = `${sid}:${dst}:${s}:${ts}:${JSON.stringify(p)}`;
        const expected = GLib.compute_hmac_for_string(
            GLib.ChecksumType.SHA256,
            ENC.encode(key),
            body,
            -1);
        if (!constantTimeEquals(h, expected))
            return null;

        // Limpa sessões expiradas periodicamente
        if (this._rxReplay.size > 32) {
            for (const [oldSid, st] of this._rxReplay) {
                if (nowMs - st.lastMs > 60000)
                    this._rxReplay.delete(oldSid);
            }
        }

        // Anti-replay indexado por sid (independente de IP) com janela deslizante de 64 seqs
        let st = this._rxReplay.get(sid);
        if (!st) {
            st = {maxSeq: s, seen: new Set([s]), lastMs: nowMs};
            this._rxReplay.set(sid, st);
            return {payload: p, seq: s};
        }
        if (s <= st.maxSeq - REPLAY_SEQ_WINDOW)
            return null;
        if (st.seen.has(s))
            return null;
        if (s > st.maxSeq) {
            st.maxSeq = s;
            const cutoff = st.maxSeq - REPLAY_SEQ_WINDOW;
            for (const old of st.seen) {
                if (old <= cutoff)
                    st.seen.delete(old);
            }
        }
        st.seen.add(s);
        st.lastMs = nowMs;
        return {payload: p, seq: s};
    }

    _sendPacket(ip, port, payload, dstId = null) {
        if (!this._sock || !ip)
            return false;
        const dst = (dstId && !String(dstId).startsWith('manual:')) ? String(dstId) : String(ip);
        const signed = this._signEnvelope(payload, dst);
        if (!signed)
            return false;
        try {
            const bytes = ENC.encode(signed);
            if (bytes.length > 60000)
                return false;
            const inet = Gio.InetAddress.new_from_string(ip);
            if (!inet)
                return false;
            const dest = Gio.InetSocketAddress.new(inet, port || DEFAULT_UDP_PORT);
            this._sock.send_to(dest, bytes, null);
            return true;
        } catch (_e) {
            return false;
        }
    }

    _drainSocket() {
        if (!this._sock)
            return;
        for (let i = 0; i < 64; i++) {
            let bytes = null;
            let fromAddr = null;
            try {
                [bytes, fromAddr] = this._sock.receive_bytes_from(65535, 0, null);
            } catch (_e) {
                break;
            }
            if (!bytes || bytes.get_size() <= 0)
                break;

            let senderIp = '';
            let senderPort = DEFAULT_UDP_PORT;
            if (fromAddr instanceof Gio.InetSocketAddress) {
                senderIp = fromAddr.get_address()?.to_string() ?? '';
                senderPort = fromAddr.get_port() || DEFAULT_UDP_PORT;
            }
            if (!senderIp)
                continue;

            const raw = DEC.decode(bytes.toArray());
            const verified = this._verifyEnvelope(raw);
            if (!verified)
                continue;
            this._handlePacket(verified.payload, senderIp, senderPort, verified.seq);
        }
    }

    // ---- Detecção de borda multi-monitor ----

    _startEdgePoll() {
        if (this._edgePollId)
            return;
        this._edgePollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, EDGE_POLL_MS, () => {
            if (!this._enabled || !this._settings.get_boolean('flow-enabled')) {
                this._edgePollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._checkEdge();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopEdgePoll() {
        if (this._edgePollId) {
            GLib.source_remove(this._edgePollId);
            this._edgePollId = 0;
        }
        this._edgeHitSince = 0;
    }

    _checkEdge() {
        if (this._capturing || this._receivingFrom || this._locked || Main.sessionMode.isLocked)
            return;
        if (this._settings.get_boolean('flow-edge-locked')) {
            this._edgeHitSince = 0;
            return;
        }
        const now = GLib.get_monotonic_time() / 1000;
        if (now < this._cooldownUntil) {
            this._edgeHitSince = 0;
            return;
        }
        if (this._settings.get_boolean('flow-pause-fullscreen')) {
            const fw = global.display.focus_window;
            if (fw && fw.is_fullscreen()) {
                this._edgeHitSince = 0;
                return;
            }
        }

        const peer = this.getActivePeer();
        const mode = this._settings.get_string('flow-mode') || 'kvm';
        if (mode === 'kvm' && (!peer || !this.hasSharedKey())) {
            this._edgeHitSince = 0;
            return;
        }

        const [px, py, mods] = global.get_pointer();

        const reqMod = this._settings.get_string('flow-edge-modifier') || 'none';
        if (reqMod === 'ctrl' && !(mods & Clutter.ModifierType.CONTROL_MASK)) {
            this._edgeHitSince = 0;
            return;
        }
        if (reqMod === 'super' && !(mods & Clutter.ModifierType.SUPER_MASK)) {
            this._edgeHitSince = 0;
            return;
        }

        const edge = this._settings.get_string('flow-edge') || 'right';
        const mon = getMonitorAt(px, py);
        // Se existe outro monitor local nessa direção, não é borda externa
        if (hasAdjacentMonitor(mon, edge)) {
            this._edgeHitSince = 0;
            return;
        }

        let onEdge = false;
        let ratio = 0.5;
        if (edge === 'right' && px >= mon.x + mon.width - 1) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (py - mon.y) / Math.max(1, mon.height)));
        } else if (edge === 'left' && px <= mon.x) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (py - mon.y) / Math.max(1, mon.height)));
        } else if (edge === 'top' && py <= mon.y) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (px - mon.x) / Math.max(1, mon.width)));
        } else if (edge === 'bottom' && py >= mon.y + mon.height - 1) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (px - mon.x) / Math.max(1, mon.width)));
        }

        if (!onEdge) {
            this._edgeHitSince = 0;
            return;
        }

        const delayMs = this._settings.get_int('flow-edge-delay-ms');
        if (this._edgeHitSince === 0)
            this._edgeHitSince = now;

        if (now - this._edgeHitSince >= Math.max(0, delayMs)) {
            this._edgeHitSince = 0;
            this._triggerSwitchToPeer(ratio, mon);
        }
    }

    _readClipboardText(cb) {
        if (!this._settings.get_boolean('flow-sync-clipboard')) {
            cb('');
            return;
        }
        try {
            const clip = St.Clipboard.get_default();
            const mimes = clip.get_mimetypes ? clip.get_mimetypes(St.ClipboardType.CLIPBOARD) : [];
            if (Array.isArray(mimes) && mimes.some(m => SECRET_MIMES.has(m))) {
                cb('');
                return;
            }
            clip.get_text(St.ClipboardType.CLIPBOARD, (_c, text) => {
                if (!this._enabled) {
                    cb('');
                    return;
                }
                cb(truncateUtf8(text || '', MAX_CLIPBOARD_BYTES));
            });
        } catch (_e) {
            cb('');
        }
    }

    _writeClipboardText(text) {
        if (!text || !this._settings.get_boolean('flow-sync-clipboard'))
            return;
        try {
            // Marca o texto exato recém-recebido para suprimir apenas o eco do próprio set_text()
            this._lastReceivedClip = text;
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        } catch (_e) {}
    }

    _watchClipboard() {
        if (this._selectionConnId)
            return;
        try {
            const sel = global.display.get_selection();
            if (!sel)
                return;
            this._selectionConnId = sel.connect('owner-changed', (_s, selType) => {
                if (selType !== Meta.SelectionType.SELECTION_CLIPBOARD)
                    return;
                if (!this._enabled || this._locked || Main.sessionMode.isLocked)
                    return;
                if (!this._settings.get_boolean('flow-enabled') || !this._settings.get_boolean('flow-sync-clipboard'))
                    return;
                if (this._clipDebounceId)
                    GLib.source_remove(this._clipDebounceId);
                this._clipDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                    this._clipDebounceId = 0;
                    this._pushClipboardToPeer();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.error(`[meny] flowEngine watchClipboard: ${e.message}`);
        }
    }

    _unwatchClipboard() {
        if (this._clipDebounceId) {
            GLib.source_remove(this._clipDebounceId);
            this._clipDebounceId = 0;
        }
        if (this._selectionConnId) {
            try {
                global.display.get_selection()?.disconnect(this._selectionConnId);
            } catch (_e) {}
            this._selectionConnId = 0;
        }
    }

    _pushClipboardToPeer() {
        if (!this._enabled || this._locked || Main.sessionMode.isLocked || !this.hasSharedKey())
            return;
        const dst = this._receivingFrom
            ? {ip: this._receivingFrom.ip, port: this._receivingFrom.port, id: this._receivingFrom.id}
            : (() => {
                const p = this.getActivePeer();
                return p ? {ip: p.ip, port: p.udp_port || DEFAULT_UDP_PORT, id: p.id} : null;
            })();
        if (!dst)
            return;
        this._readClipboardText(text => {
            if (!text)
                return;
            // Suprime apenas o eco imediato de um texto recém-gravado pelo outro PC;
            // cópias seguintes (inclusive do mesmo texto se o usuário copiar de novo) são enviadas.
            if (this._lastReceivedClip !== null && text === this._lastReceivedClip) {
                this._lastReceivedClip = null;
                return;
            }
            this._lastReceivedClip = null;
            this._sendPacket(dst.ip, dst.port, {t: 'cb', text}, dst.id);
        });
    }

    _triggerSwitchToPeer(ratio, monitor) {
        if (!this._enabled || this._locked || Main.sessionMode.isLocked)
            return;
        const mode = this._settings.get_string('flow-mode') || 'kvm';
        const edge = this._settings.get_string('flow-edge') || 'right';
        const peer = this.getActivePeer();
        const myName = this._status.device_name || GLib.get_host_name();

        if (mode === 'logitech') {
            const targetChan = this._settings.get_int('flow-logitech-remote-channel') || 2;
            this._cooldownUntil = (GLib.get_monotonic_time() / 1000) + 1200;
            this._readClipboardText(clipText => {
                if (!this._enabled || this._locked || Main.sessionMode.isLocked)
                    return;
                if (peer && this.hasSharedKey()) {
                    this._sendPacket(peer.ip, peer.udp_port, {
                        t: 'warp',
                        edge,
                        yr: Number(ratio.toFixed(4)),
                        from: myName,
                        fromId: this._status.device_id || undefined,
                        cb: clipText || undefined,
                    }, peer.id);
                }
                this.runHelper(['switch-host', String(targetChan)], (ok, out) => {
                    if (!this._enabled)
                        return;
                    if (ok) {
                        this._showEdgeGlow(edge, monitor, false);
                        this._showOsd('input-mouse-symbolic',
                            `Logitech MX → ${peer ? peer.name : `Canal ${targetChan}`}`);
                    } else {
                        console.error(`[meny] flowEngine switch-host falhou: ${out}`);
                        this._showOsd('dialog-warning-symbolic', 'Não foi possível trocar canal MX');
                    }
                });
            });
            return;
        }

        // Modo KVM (padrão)
        if (!this.hasSharedKey()) {
            this._showOsd('dialog-password-symbolic', 'Defina a chave pareada nos dois PCs para usar o Flow');
            return;
        }
        if (!peer) {
            this._showOsd('dialog-warning-symbolic', 'Nenhum outro PC ShellDeck encontrado');
            return;
        }
        this._readClipboardText(clipText => {
            if (!this._enabled || this._locked || Main.sessionMode.isLocked || !this._settings.get_boolean('flow-enabled'))
                return;
            this._startCapture(peer, edge, ratio, monitor, clipText);
        });
    }

    // ---- Modo KVM: Captura no Host ----

    _startCapture(peer, edge, ratio, monitor, clipText) {
        if (this._capturing || !this._enabled || this._locked || Main.sessionMode.isLocked)
            return;

        const mon = monitor ?? Main.layoutManager.primaryMonitor ?? Main.layoutManager.monitors[0];
        if (!mon)
            return;

        this._centerX = Math.round(mon.x + mon.width / 2);
        this._centerY = Math.round(mon.y + mon.height / 2);
        this._activeTarget = {
            id: peer.id,
            name: peer.name,
            ip: peer.ip,
            port: peer.udp_port || DEFAULT_UDP_PORT,
        };
        this._activeEdge = edge;
        this._activeMonitor = mon;
        this._hostPressedKeys.clear();
        this._hostPressedBtns.clear();

        // Ator modal invisível cobrindo todo o stage para capturar 100% do input
        const stageW = global.stage.width || (mon.x + mon.width);
        const stageH = global.stage.height || (mon.y + mon.height);
        this._captureActor = new St.Widget({
            reactive: true,
            can_focus: true,
            x: 0,
            y: 0,
            width: stageW,
            height: stageH,
            opacity: 0,
        });
        Main.uiGroup.add_child(this._captureActor);

        try {
            this._grab = Main.pushModal(this._captureActor, {
                actionMode: Shell.ActionMode.SYSTEM_MODAL,
            });
        } catch (e) {
            console.error(`[meny] flowEngine pushModal: ${e.message}`);
            this._captureActor.destroy();
            this._captureActor = null;
            this._activeTarget = null;
            return;
        }

        this._capturing = true;
        this._handshakeAcked = false;
        this._lastAckMs = GLib.get_monotonic_time() / 1000;

        try {
            this._getSeat()?.inhibit_unfocus();
        } catch (_e) {}
        try {
            this._getCursorTracker()?.inhibit_cursor_visibility();
        } catch (_e) {}

        this._warpToCenter();
        this._captureConnId = this._captureActor.connect('captured-event', (_actor, ev) => {
            return this._onHostCapturedEvent(ev);
        });

        const myName = this._status.device_name || GLib.get_host_name();
        const sent = this._sendPacket(this._activeTarget.ip, this._activeTarget.port, {
            t: 'enter',
            edge,
            yr: Number(ratio.toFixed(4)),
            from: myName,
            fromId: this._status.device_id || undefined,
            cb: clipText || undefined,
        }, this._activeTarget.id);
        if (!sent) {
            this._stopCapture(false);
            this._showOsd('network-error-symbolic', `Falha ao enviar para ${peer.name}`);
            return;
        }

        this._showEdgeGlow(edge, mon, true);
        this._showOsd('network-transmit-receive-symbolic', `Controlando ${peer.name} (Ctrl+Alt+Esc volta)`);

        this._hbId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HEARTBEAT_MS, () => {
            if (!this._capturing || !this._activeTarget) {
                this._hbId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const now = GLib.get_monotonic_time() / 1000;
            if (now - this._lastAckMs > HEARTBEAT_TIMEOUT_MS) {
                this._showOsd('network-error-symbolic', `${this._activeTarget.name} sem resposta — foco restaurado`);
                this._stopCapture(false, 0.5);
                return GLib.SOURCE_REMOVE;
            }
            this._sendPacket(this._activeTarget.ip, this._activeTarget.port, {t: 'hb'}, this._activeTarget.id);
            return GLib.SOURCE_CONTINUE;
        });

        this._emitState();
    }

    _warpToCenter() {
        try {
            this._getSeat()?.warp_pointer(this._centerX, this._centerY);
        } catch (_e) {}
    }

    _stopCapture(notifyRemote = true, returnRatio = null) {
        if (!this._capturing)
            return;

        const target = this._activeTarget;
        const edge = this._activeEdge;
        const mon = this._activeMonitor ?? getOuterMonitorForEdge(edge);

        if (this._hbId) {
            GLib.source_remove(this._hbId);
            this._hbId = 0;
        }
        if (this._captureConnId && this._captureActor) {
            try {
                this._captureActor.disconnect(this._captureConnId);
            } catch (_e) {}
            this._captureConnId = 0;
        }

        if (target) {
            for (const kc of this._hostPressedKeys)
                this._sendPacket(target.ip, target.port, {t: 'k', kc, s: 0}, target.id);
            for (const btn of this._hostPressedBtns)
                this._sendPacket(target.ip, target.port, {t: 'b', btn, s: 0}, target.id);
            if (notifyRemote)
                this._sendPacket(target.ip, target.port, {t: 'cancel'}, target.id);
        }
        this._hostPressedKeys.clear();
        this._hostPressedBtns.clear();

        if (this._grab) {
            try {
                Main.popModal(this._grab);
            } catch (_e) {}
            this._grab = null;
        }
        if (this._captureActor) {
            this._captureActor.destroy();
            this._captureActor = null;
        }
        try {
            this._getCursorTracker()?.uninhibit_cursor_visibility();
        } catch (_e) {}
        try {
            this._getSeat()?.uninhibit_unfocus();
        } catch (_e) {}

        this._capturing = false;
        this._handshakeAcked = false;
        this._activeTarget = null;
        this._activeMonitor = null;
        this._cooldownUntil = (GLib.get_monotonic_time() / 1000) + REENTRY_COOLDOWN_MS;
        this._hideEdgeGlow();

        if (returnRatio !== null && mon) {
            const r = Math.max(0.02, Math.min(0.98, Number(returnRatio) || 0.5));
            let rx = this._centerX;
            let ry = this._centerY;
            if (edge === 'right') {
                rx = mon.x + mon.width - 8;
                ry = Math.round(mon.y + r * mon.height);
            } else if (edge === 'left') {
                rx = mon.x + 8;
                ry = Math.round(mon.y + r * mon.height);
            } else if (edge === 'top') {
                rx = Math.round(mon.x + r * mon.width);
                ry = mon.y + 8;
            } else if (edge === 'bottom') {
                rx = Math.round(mon.x + r * mon.width);
                ry = mon.y + mon.height - 8;
            }
            try {
                this._getSeat()?.warp_pointer(rx, ry);
            } catch (_e) {}
        }

        this._emitState();
    }

    _onHostCapturedEvent(ev) {
        if (!this._capturing || !this._activeTarget)
            return Clutter.EVENT_PROPAGATE;

        const t = ev.type();
        const flags = ev.get_flags ? ev.get_flags() : 0;
        const {ip, port, id} = this._activeTarget;

        if (t === Clutter.EventType.MOTION) {
            const [x, y] = ev.get_coords();
            const dx = x - this._centerX;
            const dy = y - this._centerY;
            if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05)
                return Clutter.EVENT_STOP;

            if (this._handshakeAcked) {
                this._sendPacket(ip, port, {
                    t: 'm',
                    dx: Math.round(dx * 100) / 100,
                    dy: Math.round(dy * 100) / 100,
                }, id);
            }
            this._warpToCenter();
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.BUTTON_PRESS || t === Clutter.EventType.BUTTON_RELEASE) {
            if (!this._handshakeAcked)
                return Clutter.EVENT_STOP;
            const btn = ev.get_button();
            const s = t === Clutter.EventType.BUTTON_PRESS ? 1 : 0;
            if (s)
                this._hostPressedBtns.add(btn);
            else
                this._hostPressedBtns.delete(btn);
            this._sendPacket(ip, port, {t: 'b', btn, s}, id);
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.SCROLL) {
            if (flags & Clutter.EventFlags.FLAG_POINTER_EMULATED)
                return Clutter.EVENT_STOP;
            if (!this._handshakeAcked)
                return Clutter.EVENT_STOP;
            const dir = ev.get_scroll_direction();
            const src = ev.get_scroll_source ? ev.get_scroll_source() : Clutter.ScrollSource.WHEEL;
            if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [dx, dy] = ev.get_scroll_delta();
                if (dx !== 0 || dy !== 0) {
                    this._sendPacket(ip, port, {
                        t: 'sc',
                        sm: 1,
                        dx: Math.round(dx * 1000) / 1000,
                        dy: Math.round(dy * 1000) / 1000,
                        src,
                    }, id);
                }
            } else {
                this._sendPacket(ip, port, {t: 'sc', sm: 0, dir, src}, id);
            }
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.KEY_PRESS || t === Clutter.EventType.KEY_RELEASE) {
            const sym = ev.get_key_symbol();
            const mods = ev.get_state ? ev.get_state() : 0;
            if (t === Clutter.EventType.KEY_PRESS && sym === Clutter.KEY_Escape &&
                (mods & Clutter.ModifierType.CONTROL_MASK) &&
                (mods & Clutter.ModifierType.MOD1_MASK)) {
                this._showOsd('input-keyboard-symbolic', 'Foco retornado para este PC');
                this._stopCapture(true, 0.5);
                return Clutter.EVENT_STOP;
            }
            // Só envia teclas depois que o outro PC provou possuir a mesma chave (hba autenticado)
            if (!this._handshakeAcked)
                return Clutter.EVENT_STOP;
            const rawCode = ev.get_key_code();
            const kc = rawCode >= 8 ? rawCode - 8 : rawCode;
            const s = t === Clutter.EventType.KEY_PRESS ? 1 : 0;
            if (s)
                this._hostPressedKeys.add(kc);
            else
                this._hostPressedKeys.delete(kc);
            this._sendPacket(ip, port, {t: 'k', kc, s}, id);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_STOP;
    }

    // ---- Recepção de Pacotes (Cliente & Respostas ao Host) ----

    _ensureVirtualDevices() {
        const seat = this._getSeat();
        if (!seat)
            return false;
        try {
            if (!this._vPointer)
                this._vPointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            if (!this._vKeyboard)
                this._vKeyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            return Boolean(this._vPointer && this._vKeyboard);
        } catch (e) {
            console.error(`[meny] flowEngine create_virtual_device: ${e.message}`);
            return false;
        }
    }

    _releaseAllRemoteInputs() {
        const nowUs = GLib.get_monotonic_time();
        if (this._vKeyboard) {
            for (const kc of this._remotePressedKeys) {
                try {
                    this._vKeyboard.notify_key(nowUs, kc, Clutter.KeyState.RELEASED);
                } catch (_e) {}
            }
        }
        if (this._vPointer) {
            for (const btn of this._remotePressedBtns) {
                try {
                    this._vPointer.notify_button(nowUs, btn, Clutter.ButtonState.RELEASED);
                } catch (_e) {}
            }
        }
        this._remotePressedKeys.clear();
        this._remotePressedBtns.clear();
        this._remoteKeySeq.clear();
        this._remoteBtnSeq.clear();
        this._receivingFrom = null;
        this._returnPushAcc = 0;
    }

    _warpCursorToEntryEdge(hostEdge, ratio) {
        const entryEdge = oppositeEdge(hostEdge);
        const mon = getOuterMonitorForEdge(entryEdge);
        const r = Math.max(0.02, Math.min(0.98, Number(ratio) || 0.5));
        let x = Math.round(mon.x + mon.width / 2);
        let y = Math.round(mon.y + mon.height / 2);

        if (entryEdge === 'left') {
            x = mon.x + 6;
            y = Math.round(mon.y + r * mon.height);
        } else if (entryEdge === 'right') {
            x = mon.x + mon.width - 6;
            y = Math.round(mon.y + r * mon.height);
        } else if (entryEdge === 'top') {
            x = Math.round(mon.x + r * mon.width);
            y = mon.y + 6;
        } else if (entryEdge === 'bottom') {
            x = Math.round(mon.x + r * mon.width);
            y = mon.y + mon.height - 6;
        }

        try {
            this._getSeat()?.warp_pointer(x, y);
        } catch (_e) {}
        this._showEdgeGlow(entryEdge, mon, false);
    }

    _resetClientIdleTimer() {
        if (this._clientIdleId)
            GLib.source_remove(this._clientIdleId);
        this._clientIdleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4000, () => {
            this._clientIdleId = 0;
            if (this._receivingFrom) {
                this._releaseAllRemoteInputs();
                this._emitState();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _handlePacket(msg, senderIp, senderPort, seq = 0) {
        if (!this._enabled || this._locked || Main.sessionMode.isLocked)
            return;

        const t = msg.t;

        // Respostas recebidas pelo Host — somente do alvo atualmente ativo
        if (t === 'hba') {
            if (this._capturing && this._activeTarget && senderIp === this._activeTarget.ip) {
                this._handshakeAcked = true;
                this._lastAckMs = GLib.get_monotonic_time() / 1000;
            }
            return;
        }
        if (t === 'leave') {
            if (this._capturing && this._activeTarget && senderIp === this._activeTarget.ip) {
                if (msg.cb)
                    this._writeClipboardText(msg.cb);
                this._stopCapture(false, Number(msg.yr ?? 0.5));
            }
            return;
        }

        // Pacotes recebidos pelo Cliente
        if (t === 'cb') {
            if (typeof msg.text === 'string' && msg.text.length > 0)
                this._writeClipboardText(msg.text);
            return;
        }

        if (t === 'warp') {
            if (msg.cb)
                this._writeClipboardText(msg.cb);
            this._warpCursorToEntryEdge(msg.edge || 'right', msg.yr ?? 0.5);
            this._showOsd('input-mouse-symbolic', `Foco recebido de ${msg.from || senderIp}`);
            return;
        }

        if (t === 'enter') {
            // Nunca aceita ser controlado enquanto já está controlando outro PC
            if (this._capturing) {
                this._sendPacket(senderIp, senderPort, {t: 'leave', yr: 0.5}, msg.fromId || senderIp);
                return;
            }
            // Se outro host já estava segurando teclas/botões, solta tudo antes de trocar
            if (this._receivingFrom)
                this._releaseAllRemoteInputs();
            if (!this._ensureVirtualDevices())
                return;
            this._receivingFrom = {
                ip: senderIp,
                port: senderPort,
                id: msg.fromId || senderIp,
                name: msg.from || senderIp,
                hostEdge: msg.edge || 'right',
            };
            this._returnPushAcc = 0;
            if (msg.cb)
                this._writeClipboardText(msg.cb);
            this._warpCursorToEntryEdge(this._receivingFrom.hostEdge, msg.yr ?? 0.5);
            this._sendPacket(senderIp, senderPort, {t: 'hba'}, this._receivingFrom.id);
            this._resetClientIdleTimer();
            this._emitState();
            return;
        }

        // Heartbeat: só confirma se estamos realmente recebendo deste IP;
        // caso contrário envia 'leave' para destravar o Host imediatamente.
        if (t === 'hb') {
            if (this._receivingFrom && senderIp === this._receivingFrom.ip) {
                this._sendPacket(senderIp, senderPort, {t: 'hba'}, this._receivingFrom.id);
                this._resetClientIdleTimer();
            } else {
                this._sendPacket(senderIp, senderPort, {t: 'leave', yr: 0.5}, senderIp);
            }
            return;
        }

        if (t === 'cancel') {
            if (this._receivingFrom && senderIp === this._receivingFrom.ip) {
                this._releaseAllRemoteInputs();
                this._emitState();
            }
            return;
        }

        // Eventos de input só são aceitos do Host autenticado da sessão ativa
        if (!this._receivingFrom || senderIp !== this._receivingFrom.ip)
            return;

        if (!this._ensureVirtualDevices())
            return;

        const nowUs = GLib.get_monotonic_time();

        if (t === 'm') {
            const dx = Number(msg.dx) || 0;
            const dy = Number(msg.dy) || 0;
            try {
                this._vPointer.notify_relative_motion(nowUs, dx, dy);
            } catch (_e) {}

            const [px, py] = global.get_pointer();
            const mon = getMonitorAt(px, py);
            const retEdge = oppositeEdge(this._receivingFrom.hostEdge);
            let pushingBack = 0;
            let ratio = 0.5;

            if (!hasAdjacentMonitor(mon, retEdge)) {
                if (retEdge === 'left' && px <= mon.x + 1 && dx < 0) {
                    pushingBack = -dx;
                    ratio = Math.max(0, Math.min(1, (py - mon.y) / Math.max(1, mon.height)));
                } else if (retEdge === 'right' && px >= mon.x + mon.width - 2 && dx > 0) {
                    pushingBack = dx;
                    ratio = Math.max(0, Math.min(1, (py - mon.y) / Math.max(1, mon.height)));
                } else if (retEdge === 'top' && py <= mon.y + 1 && dy < 0) {
                    pushingBack = -dy;
                    ratio = Math.max(0, Math.min(1, (px - mon.x) / Math.max(1, mon.width)));
                } else if (retEdge === 'bottom' && py >= mon.y + mon.height - 2 && dy > 0) {
                    pushingBack = dy;
                    ratio = Math.max(0, Math.min(1, (px - mon.x) / Math.max(1, mon.width)));
                } else {
                    this._returnPushAcc = 0;
                }
            } else {
                this._returnPushAcc = 0;
            }

            if (pushingBack > 0) {
                this._returnPushAcc += pushingBack;
                if (this._returnPushAcc >= RETURN_PUSH_THRESHOLD) {
                    const host = this._receivingFrom;
                    this._releaseAllRemoteInputs();
                    this._cooldownUntil = (GLib.get_monotonic_time() / 1000) + REENTRY_COOLDOWN_MS;
                    this._readClipboardText(clipText => {
                        this._sendPacket(host.ip, host.port, {
                            t: 'leave',
                            yr: Number(ratio.toFixed(4)),
                            cb: clipText || undefined,
                        }, host.id);
                    });
                    this._emitState();
                }
            }
            return;
        }

        if (t === 'b') {
            const btn = Number(msg.btn) || 1;
            const prevSeq = this._remoteBtnSeq.get(btn) ?? 0;
            if (seq > 0 && seq < prevSeq)
                return;
            if (seq > 0)
                this._remoteBtnSeq.set(btn, seq);
            const pressed = Boolean(msg.s);
            if (pressed)
                this._remotePressedBtns.add(btn);
            else
                this._remotePressedBtns.delete(btn);
            try {
                this._vPointer.notify_button(
                    nowUs,
                    btn,
                    pressed ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
            } catch (_e) {}
            return;
        }

        if (t === 'sc') {
            try {
                if (msg.sm) {
                    this._vPointer.notify_scroll_continuous(
                        nowUs,
                        (Number(msg.dx) || 0) * SMOOTH_SCROLL_SCALE,
                        (Number(msg.dy) || 0) * SMOOTH_SCROLL_SCALE,
                        msg.src ?? Clutter.ScrollSource.WHEEL,
                        Clutter.ScrollFinishFlags.NONE);
                } else {
                    this._vPointer.notify_discrete_scroll(
                        nowUs,
                        msg.dir ?? Clutter.ScrollDirection.DOWN,
                        msg.src ?? Clutter.ScrollSource.WHEEL);
                }
            } catch (_e) {}
            return;
        }

        if (t === 'k') {
            const kc = Number(msg.kc) || 0;
            const prevSeq = this._remoteKeySeq.get(kc) ?? 0;
            if (seq > 0 && seq < prevSeq)
                return;
            if (seq > 0)
                this._remoteKeySeq.set(kc, seq);
            const pressed = Boolean(msg.s);
            if (pressed)
                this._remotePressedKeys.add(kc);
            else
                this._remotePressedKeys.delete(kc);
            try {
                this._vKeyboard.notify_key(
                    nowUs,
                    kc,
                    pressed ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
            } catch (_e) {}
        }
    }

    // ---- Feedback visual (OSD + brilho sutil na borda) ----

    _showOsd(iconName, label) {
        try {
            const gicon = Gio.ThemedIcon.new(iconName);
            Main.osdWindowManager.show(-1, gicon, label, null, null);
        } catch (_e) {}
    }

    _showEdgeGlow(edge, monitor, persistent) {
        this._destroyEdgeGlow();
        const mon = monitor ?? getOuterMonitorForEdge(edge);
        const thickness = 4;
        let x = mon.x, y = mon.y, w = thickness, h = mon.height;
        if (edge === 'right') {
            x = mon.x + mon.width - thickness;
        } else if (edge === 'left') {
            x = mon.x;
        } else if (edge === 'top') {
            y = mon.y;
            w = mon.width;
            h = thickness;
        } else if (edge === 'bottom') {
            y = mon.y + mon.height - thickness;
            w = mon.width;
            h = thickness;
        }

        this._edgeGlow = new St.Widget({
            style_class: 'sd-flow-edge-glow',
            reactive: false,
            x,
            y,
            width: w,
            height: h,
        });
        Main.layoutManager.addTopChrome(this._edgeGlow, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        if (!persistent) {
            this._edgeGlowHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 650, () => {
                this._edgeGlowHideId = 0;
                this._destroyEdgeGlow();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _hideEdgeGlow() {
        this._destroyEdgeGlow();
    }

    _destroyEdgeGlow() {
        if (this._edgeGlowHideId) {
            GLib.source_remove(this._edgeGlowHideId);
            this._edgeGlowHideId = 0;
        }
        if (this._edgeGlow) {
            this._edgeGlow.destroy();
            this._edgeGlow = null;
        }
    }
}
