// FlowEngine: motor nativo Wayland (GNOME Shell / Mutter 51) do ShellDeck Flow.
// Suporta dois modos no mesmo fluxo contínuo de borda ("como se fosse outro monitor"):
//   1) 'kvm' (padrão): captura input local e transmite por UDP direto (<1ms) para o outro
//      Fedora com ShellDeck, onde Clutter.VirtualInputDevice injeta mouse, scroll e teclado.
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
const MAX_CLIPBOARD_BYTES = 40000;

function oppositeEdge(edge) {
    switch (edge) {
        case 'left': return 'right';
        case 'right': return 'left';
        case 'top': return 'bottom';
        case 'bottom': return 'top';
        default: return 'left';
    }
}

function getDesktopBounds() {
    const mons = Main.layoutManager?.monitors ?? [];
    if (!mons.length)
        return {minX: 0, minY: 0, maxX: 1920, maxY: 1080};
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of mons) {
        if (m.x < minX) minX = m.x;
        if (m.y < minY) minY = m.y;
        if (m.x + m.width > maxX) maxX = m.x + m.width;
        if (m.y + m.height > maxY) maxY = m.y + m.height;
    }
    return {minX, minY, maxX, maxY};
}

export class FlowEngine {
    constructor(settings, extensionDir) {
        this._settings = settings;
        this._extensionDir = extensionDir;
        this._helperPath = extensionDir.get_child('lib').get_child('shelldeck_flow.py').get_path();
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'flow']);
        this._statusPath = GLib.build_filenamev([this._cacheDir, 'status.json']);

        this._enabled = false;
        this._status = {running: false, peers: [], logitech: [], local_ips: []};
        this._listeners = new Set();

        // Rede UDP direta (baixa latência)
        this._sock = null;
        this._sockSource = null;

        // Estado Host (enviando input para PC remoto)
        this._capturing = false;
        this._captureActor = null;
        this._grab = null;
        this._captureConnId = 0;
        this._centerX = 0;
        this._centerY = 0;
        this._warping = false;
        this._activeTarget = null; // {ip, port, name, id}
        this._activeEdge = 'right';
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

        if (savedId) {
            const found = peers.find(p => p.id === savedId);
            if (found)
                return found;
        }
        if (peers.length === 1)
            return peers[0];
        if (manualIp) {
            const [ip, portStr] = manualIp.split(':');
            return {
                id: `manual:${ip}`,
                name: ip,
                ip,
                udp_port: Number(portStr) || DEFAULT_UDP_PORT,
                os: 'Manual',
                manual: true,
            };
        }
        if (peers.length > 0)
            return peers[0];
        return null;
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;

        this._watchStatusFile();
        this._loadStatusFile();

        if (this._settings.get_boolean('flow-autostart'))
            this.runHelper(['setup']);

        this._settings.connectObject(
            'changed::flow-enabled', () => this._syncRunning(),
            'changed::flow-mode', () => this._emitState(),
            'changed::flow-edge', () => this._emitState(),
            'changed::flow-edge-locked', () => this._emitState(),
            'changed::flow-target-peer-id', () => this._emitState(),
            'changed::flow-manual-ip', () => this._emitState(),
            this);

        this._bindShortcut();
        this._syncRunning();
    }

    disable() {
        this._enabled = false;
        this._settings?.disconnectObject(this);
        this._unbindShortcut();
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
                if (ok && out.trim().startsWith('{') && (args[0] === 'status' || args[0] === 'setup' || args[0] === 'stop' || args[0] === 'discover')) {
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
            } catch (_e) {
                // Arquivo ainda não criado
            }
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
            this._stopCapture(true);
            return;
        }
        this._triggerSwitchToPeer(0.5);
    }

    // ---- Socket UDP direto ----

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

    _sendPacket(ip, port, obj) {
        if (!this._sock || !ip)
            return false;
        try {
            const bytes = ENC.encode(JSON.stringify(obj));
            const inet = Gio.InetAddress.new_from_string(ip);
            if (!inet)
                return false;
            const dest = Gio.InetSocketAddress.new(inet, port || DEFAULT_UDP_PORT);
            this._sock.send_to(dest, bytes, null);
            return true;
        } catch (e) {
            return false;
        }
    }

    _drainSocket() {
        if (!this._sock)
            return;
        const buf = new Uint8Array(65535);
        for (let i = 0; i < 64; i++) {
            let n = 0;
            let fromAddr = null;
            try {
                const res = this._sock.receive_from(buf, null);
                // Em GJS, receive_from retorna [bytesRead, address]
                if (Array.isArray(res)) {
                    n = res[0];
                    fromAddr = res[1];
                } else {
                    n = res;
                }
            } catch (e) {
                break;
            }
            if (!n || n <= 0)
                break;
            const raw = DEC.decode(buf.subarray(0, n));
            let msg;
            try {
                msg = JSON.parse(raw);
            } catch (_e) {
                continue;
            }
            let senderIp = '';
            let senderPort = DEFAULT_UDP_PORT;
            if (fromAddr instanceof Gio.InetSocketAddress) {
                senderIp = fromAddr.get_address()?.to_string() ?? '';
                senderPort = fromAddr.get_port() || DEFAULT_UDP_PORT;
            }
            this._handlePacket(msg, senderIp, senderPort);
        }
    }

    // ---- Detecção de borda ("como um segundo monitor") ----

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
        if (this._capturing || this._receivingFrom)
            return;
        if (this._settings.get_boolean('flow-edge-locked')) {
            this._edgeHitSince = 0;
            return;
        }
        if (Main.sessionMode.isLocked) {
            this._edgeHitSince = 0;
            return;
        }
        const now = GLib.get_monotonic_time() / 1000;
        if (now < this._cooldownUntil) {
            this._edgeHitSince = 0;
            return;
        }
        // Pausa automática em janela tela cheia / jogos se habilitado
        if (this._settings.get_boolean('flow-pause-fullscreen')) {
            const fw = global.display.focus_window;
            if (fw && fw.is_fullscreen()) {
                this._edgeHitSince = 0;
                return;
            }
        }

        const peer = this.getActivePeer();
        const mode = this._settings.get_string('flow-mode') || 'kvm';
        if (mode === 'kvm' && !peer) {
            this._edgeHitSince = 0;
            return;
        }

        const [px, py, mods] = global.get_pointer();

        // Verifica modificador opcional (nenhum, ctrl ou super)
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
        const b = getDesktopBounds();
        let onEdge = false;
        let ratio = 0.5;

        if (edge === 'right' && px >= b.maxX - 1) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (py - b.minY) / Math.max(1, b.maxY - b.minY)));
        } else if (edge === 'left' && px <= b.minX) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (py - b.minY) / Math.max(1, b.maxY - b.minY)));
        } else if (edge === 'top' && py <= b.minY) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (px - b.minX) / Math.max(1, b.maxX - b.minX)));
        } else if (edge === 'bottom' && py >= b.maxY - 1) {
            onEdge = true;
            ratio = Math.max(0, Math.min(1, (px - b.minX) / Math.max(1, b.maxX - b.minX)));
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
            this._triggerSwitchToPeer(ratio);
        }
    }

    _readClipboardText(cb) {
        if (!this._settings.get_boolean('flow-sync-clipboard')) {
            cb('');
            return;
        }
        try {
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_clip, text) => {
                if (text && text.length <= MAX_CLIPBOARD_BYTES)
                    cb(text);
                else
                    cb('');
            });
        } catch (_e) {
            cb('');
        }
    }

    _writeClipboardText(text) {
        if (!text || !this._settings.get_boolean('flow-sync-clipboard'))
            return;
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        } catch (_e) {}
    }

    _triggerSwitchToPeer(ratio) {
        const mode = this._settings.get_string('flow-mode') || 'kvm';
        const edge = this._settings.get_string('flow-edge') || 'right';
        const peer = this.getActivePeer();
        const myName = this._status.device_name || GLib.get_host_name();

        if (mode === 'logitech') {
            const targetChan = this._settings.get_int('flow-logitech-remote-channel') || 2;
            this._cooldownUntil = (GLib.get_monotonic_time() / 1000) + 1200;
            this._readClipboardText(clipText => {
                if (peer) {
                    this._sendPacket(peer.ip, peer.udp_port, {
                        t: 'warp',
                        edge,
                        yr: Number(ratio.toFixed(4)),
                        from: myName,
                        cb: clipText || undefined,
                    });
                }
                this.runHelper(['switch-host', String(targetChan)], (ok, out) => {
                    if (ok) {
                        this._showEdgeGlow(edge, false);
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
        if (!peer) {
            this._showOsd('dialog-warning-symbolic', 'Nenhum outro PC ShellDeck encontrado');
            return;
        }
        this._readClipboardText(clipText => {
            this._startCapture(peer, edge, ratio, clipText);
        });
    }

    // ---- Modo KVM: Captura no Host ----

    _startCapture(peer, edge, ratio, clipText) {
        if (this._capturing)
            return;

        const mon = Main.layoutManager.primaryMonitor ?? Main.layoutManager.monitors[0];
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
        this._hostPressedKeys.clear();
        this._hostPressedBtns.clear();

        // Cria ator transparente modal para interceptar 100% do input
        const b = getDesktopBounds();
        this._captureActor = new St.Widget({
            reactive: true,
            can_focus: true,
            x: b.minX,
            y: b.minY,
            width: b.maxX - b.minX,
            height: b.maxY - b.minY,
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
            return;
        }

        this._capturing = true;
        this._lastAckMs = GLib.get_monotonic_time() / 1000;

        // Oculta o cursor local e centraliza para capturar deltas relativos infinitos
        try {
            global.display.get_cursor_tracker().inhibit_cursor_visibility();
        } catch (_e) {}

        this._warpToCenter();
        this._captureConnId = global.stage.connect('captured-event', (_stage, ev) => {
            return this._onHostCapturedEvent(ev);
        });

        // Avisa o PC remoto para posicionar o cursor na borda oposta
        const myName = this._status.device_name || GLib.get_host_name();
        this._sendPacket(this._activeTarget.ip, this._activeTarget.port, {
            t: 'enter',
            edge,
            yr: Number(ratio.toFixed(4)),
            from: myName,
            cb: clipText || undefined,
        });

        this._showEdgeGlow(edge, true);
        this._showOsd('network-transmit-receive-symbolic', `Controlando ${peer.name} (Ctrl+Alt+Esc volta)`);

        // Watchdog de heartbeat para nunca prender o usuário se a rede cair
        this._hbId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HEARTBEAT_MS, () => {
            if (!this._capturing || !this._activeTarget) {
                this._hbId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const now = GLib.get_monotonic_time() / 1000;
            if (now - this._lastAckMs > HEARTBEAT_TIMEOUT_MS) {
                this._showOsd('network-error-symbolic', `${this._activeTarget.name} sem resposta — foco restaurado`);
                this._stopCapture(false);
                return GLib.SOURCE_REMOVE;
            }
            this._sendPacket(this._activeTarget.ip, this._activeTarget.port, {t: 'hb'});
            return GLib.SOURCE_CONTINUE;
        });

        this._emitState();
    }

    _warpToCenter() {
        try {
            const seat = Clutter.get_default_backend().get_default_seat();
            this._warping = true;
            seat.warp_pointer(this._centerX, this._centerY);
        } catch (_e) {
            this._warping = false;
        }
    }

    _stopCapture(notifyRemote = true, returnRatio = null) {
        if (!this._capturing)
            return;

        const target = this._activeTarget;
        const edge = this._activeEdge;

        if (this._hbId) {
            GLib.source_remove(this._hbId);
            this._hbId = 0;
        }
        if (this._captureConnId) {
            global.stage.disconnect(this._captureConnId);
            this._captureConnId = 0;
        }

        // Solta teclas/botões que possam ter ficado pressionados no remoto
        if (target) {
            for (const kc of this._hostPressedKeys)
                this._sendPacket(target.ip, target.port, {t: 'k', kc, s: 0});
            for (const btn of this._hostPressedBtns)
                this._sendPacket(target.ip, target.port, {t: 'b', btn, s: 0});
            if (notifyRemote)
                this._sendPacket(target.ip, target.port, {t: 'cancel'});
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
            global.display.get_cursor_tracker().uninhibit_cursor_visibility();
        } catch (_e) {}

        this._capturing = false;
        this._activeTarget = null;
        this._cooldownUntil = (GLib.get_monotonic_time() / 1000) + REENTRY_COOLDOWN_MS;
        this._hideEdgeGlow();

        // Posiciona o cursor local exatamente na borda de retorno (como se voltasse de um 2º monitor)
        if (returnRatio !== null) {
            const b = getDesktopBounds();
            let rx = this._centerX;
            let ry = this._centerY;
            if (edge === 'right') {
                rx = b.maxX - 8;
                ry = Math.round(b.minY + returnRatio * (b.maxY - b.minY));
            } else if (edge === 'left') {
                rx = b.minX + 8;
                ry = Math.round(b.minY + returnRatio * (b.maxY - b.minY));
            } else if (edge === 'top') {
                rx = Math.round(b.minX + returnRatio * (b.maxX - b.minX));
                ry = b.minY + 8;
            } else if (edge === 'bottom') {
                rx = Math.round(b.minX + returnRatio * (b.maxX - b.minX));
                ry = b.maxY - 8;
            }
            try {
                Clutter.get_default_backend().get_default_seat().warp_pointer(rx, ry);
            } catch (_e) {}
        }

        this._emitState();
    }

    _onHostCapturedEvent(ev) {
        if (!this._capturing || !this._activeTarget)
            return Clutter.EVENT_PROPAGATE;

        const t = ev.type();
        const {ip, port} = this._activeTarget;

        if (t === Clutter.EventType.MOTION) {
            const [x, y] = ev.get_coords();
            const dx = x - this._centerX;
            const dy = y - this._centerY;
            if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) {
                this._warping = false;
                return Clutter.EVENT_STOP;
            }
            if (this._warping && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
                this._warping = false;
                return Clutter.EVENT_STOP;
            }
            this._warping = false;
            this._sendPacket(ip, port, {
                t: 'm',
                dx: Math.round(dx * 100) / 100,
                dy: Math.round(dy * 100) / 100,
            });
            this._warpToCenter();
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.BUTTON_PRESS || t === Clutter.EventType.BUTTON_RELEASE) {
            const btn = ev.get_button();
            const s = t === Clutter.EventType.BUTTON_PRESS ? 1 : 0;
            if (s)
                this._hostPressedBtns.add(btn);
            else
                this._hostPressedBtns.delete(btn);
            this._sendPacket(ip, port, {t: 'b', btn, s});
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.SCROLL) {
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
                    });
                }
            } else {
                this._sendPacket(ip, port, {t: 'sc', sm: 0, dir, src});
            }
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.KEY_PRESS || t === Clutter.EventType.KEY_RELEASE) {
            const sym = ev.get_key_symbol();
            const mods = ev.get_state ? ev.get_state() : 0;
            // Escape de emergência: Ctrl + Alt + Esc devolve o controle na hora
            if (t === Clutter.EventType.KEY_PRESS && sym === Clutter.KEY_Escape &&
                (mods & Clutter.ModifierType.CONTROL_MASK) &&
                (mods & Clutter.ModifierType.MOD1_MASK)) {
                this._showOsd('input-keyboard-symbolic', 'Foco retornado para este PC');
                this._stopCapture(true, 0.5);
                return Clutter.EVENT_STOP;
            }
            const rawCode = ev.get_key_code();
            const kc = rawCode >= 8 ? rawCode - 8 : rawCode;
            const s = t === Clutter.EventType.KEY_PRESS ? 1 : 0;
            if (s)
                this._hostPressedKeys.add(kc);
            else
                this._hostPressedKeys.delete(kc);
            this._sendPacket(ip, port, {t: 'k', kc, s});
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_STOP;
    }

    // ---- Recepção de Pacotes (Cliente & Respostas ao Host) ----

    _ensureVirtualDevices() {
        const seat = Clutter.get_default_backend().get_default_seat();
        if (!this._vPointer)
            this._vPointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        if (!this._vKeyboard)
            this._vKeyboard = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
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
        this._receivingFrom = null;
        this._returnPushAcc = 0;
    }

    _warpCursorToEntryEdge(hostEdge, ratio) {
        const entryEdge = oppositeEdge(hostEdge);
        const b = getDesktopBounds();
        const r = Math.max(0.01, Math.min(0.99, Number(ratio) || 0.5));
        let x = Math.round(b.minX + (b.maxX - b.minX) / 2);
        let y = Math.round(b.minY + (b.maxY - b.minY) / 2);

        if (entryEdge === 'left') {
            x = b.minX + 6;
            y = Math.round(b.minY + r * (b.maxY - b.minY));
        } else if (entryEdge === 'right') {
            x = b.maxX - 6;
            y = Math.round(b.minY + r * (b.maxY - b.minY));
        } else if (entryEdge === 'top') {
            x = Math.round(b.minX + r * (b.maxX - b.minX));
            y = b.minY + 6;
        } else if (entryEdge === 'bottom') {
            x = Math.round(b.minX + r * (b.maxX - b.minX));
            y = b.maxY - 6;
        }

        try {
            Clutter.get_default_backend().get_default_seat().warp_pointer(x, y);
        } catch (_e) {}
        this._showEdgeGlow(entryEdge, false);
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

    _handlePacket(msg, senderIp, senderPort) {
        const t = msg.t;

        // Respostas recebidas pelo Host
        if (t === 'hba') {
            if (this._capturing)
                this._lastAckMs = GLib.get_monotonic_time() / 1000;
            return;
        }
        if (t === 'leave') {
            if (this._capturing) {
                if (msg.cb)
                    this._writeClipboardText(msg.cb);
                this._stopCapture(false, Number(msg.yr ?? 0.5));
            }
            return;
        }

        // Pacotes recebidos pelo Cliente
        if (t === 'warp') {
            // Modo Logitech MX Easy-Switch: apenas posiciona o cursor e sincroniza clipboard
            if (msg.cb)
                this._writeClipboardText(msg.cb);
            this._warpCursorToEntryEdge(msg.edge || 'right', msg.yr ?? 0.5);
            this._showOsd('input-mouse-symbolic', `Foco recebido de ${msg.from || senderIp}`);
            return;
        }

        if (t === 'enter') {
            this._ensureVirtualDevices();
            this._receivingFrom = {
                ip: senderIp,
                port: senderPort,
                name: msg.from || senderIp,
                hostEdge: msg.edge || 'right',
            };
            this._returnPushAcc = 0;
            if (msg.cb)
                this._writeClipboardText(msg.cb);
            this._warpCursorToEntryEdge(this._receivingFrom.hostEdge, msg.yr ?? 0.5);
            this._sendPacket(senderIp, senderPort, {t: 'hba'});
            this._resetClientIdleTimer();
            this._emitState();
            return;
        }

        if (t === 'hb') {
            this._sendPacket(senderIp, senderPort, {t: 'hba'});
            if (this._receivingFrom)
                this._resetClientIdleTimer();
            return;
        }

        if (t === 'cancel') {
            this._releaseAllRemoteInputs();
            this._emitState();
            return;
        }

        if (!this._receivingFrom)
            return;

        const nowUs = GLib.get_monotonic_time();
        this._ensureVirtualDevices();

        if (t === 'm') {
            const dx = Number(msg.dx) || 0;
            const dy = Number(msg.dy) || 0;
            try {
                this._vPointer.notify_relative_motion(nowUs, dx, dy);
            } catch (_e) {}

            // Verifica se o usuário arrastou de volta pela borda de retorno
            const [px, py] = global.get_pointer();
            const b = getDesktopBounds();
            const retEdge = oppositeEdge(this._receivingFrom.hostEdge);
            let pushingBack = 0;
            let ratio = 0.5;

            if (retEdge === 'left' && px <= b.minX + 1 && dx < 0) {
                pushingBack = -dx;
                ratio = Math.max(0, Math.min(1, (py - b.minY) / Math.max(1, b.maxY - b.minY)));
            } else if (retEdge === 'right' && px >= b.maxX - 2 && dx > 0) {
                pushingBack = dx;
                ratio = Math.max(0, Math.min(1, (py - b.minY) / Math.max(1, b.maxY - b.minY)));
            } else if (retEdge === 'top' && py <= b.minY + 1 && dy < 0) {
                pushingBack = -dy;
                ratio = Math.max(0, Math.min(1, (px - b.minX) / Math.max(1, b.maxX - b.minX)));
            } else if (retEdge === 'bottom' && py >= b.maxY - 2 && dy > 0) {
                pushingBack = dy;
                ratio = Math.max(0, Math.min(1, (px - b.minX) / Math.max(1, b.maxX - b.minX)));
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
                        });
                    });
                    this._emitState();
                }
            }
            return;
        }

        if (t === 'b') {
            const btn = Number(msg.btn) || 1;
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
                        Number(msg.dx) || 0,
                        Number(msg.dy) || 0,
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

    _showEdgeGlow(edge, persistent) {
        this._destroyEdgeGlow();
        const b = getDesktopBounds();
        const thickness = 4;
        let x = b.minX, y = b.minY, w = thickness, h = b.maxY - b.minY;
        if (edge === 'right') {
            x = b.maxX - thickness;
        } else if (edge === 'left') {
            x = b.minX;
        } else if (edge === 'top') {
            y = b.minY;
            w = b.maxX - b.minX;
            h = thickness;
        } else if (edge === 'bottom') {
            y = b.maxY - thickness;
            w = b.maxX - b.minX;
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
