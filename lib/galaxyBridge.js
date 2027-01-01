// Ponte Galaxy Book ↔ GSConnect/KDE Connect + Quick Share (GSConnect/Taildrop)
// + Notificações/Chamadas/Auto-OTP (2FA) + Área de Transferência Universal.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {detectBrand, extractOtpCode, friendlyDeviceModel, looksLikeSecret} from './galaxyConfig.js';

const GSCONNECT_BUS = 'org.gnome.Shell.Extensions.GSConnect';
const GSCONNECT_PATH = '/org/gnome/Shell/Extensions/GSConnect';
const GSCONNECT_DEV_IFACE = 'org.gnome.Shell.Extensions.GSConnect.Device';

const PORTAL_BUS = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const PORTAL_FC_IFACE = 'org.freedesktop.portal.FileChooser';
const PORTAL_REQ_IFACE = 'org.freedesktop.portal.Request';

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;
const MAX_URI_LEN = 2048;

function fnv1aHash(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
}

function sanitizeLabel(str, maxLen = 64) {
    const clean = String(str ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function runSubprocess(argv, timeoutMs = 8000, cancellable = null) {
    return new Promise(resolve => {
        let tid = 0;
        let done = false;
        const finish = r => {
            if (done) return;
            done = true;
            if (tid) {
                GLib.source_remove(tid);
                tid = 0;
            }
            resolve(r);
        };
        try {
            const p = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            if (timeoutMs > 0) {
                tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    tid = 0;
                    try { p.force_exit(); } catch (_e) {}
                    finish({ok: false, out: '', err: 'timeout'});
                    return GLib.SOURCE_REMOVE;
                });
            }
            p.communicate_utf8_async(null, cancellable, (proc, res) => {
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    finish({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    try { proc.force_exit(); } catch (_e2) {}
                    finish({ok: false, out: '', err: e.message});
                }
            });
        } catch (e) {
            finish({ok: false, out: '', err: e.message});
        }
    });
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getDropDir() {
    const dl = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD)
        || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
    return GLib.build_filenamev([dl, 'Galaxy Drop']);
}

function getDownloadsDir() {
    return GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD)
        || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
}

function listRegularFilesAsync(dirPath, cancellable = null) {
    return new Promise(resolve => {
        const names = new Set();
        if (!dirPath || !GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
            resolve(names);
            return;
        }
        const dir = Gio.File.new_for_path(dirPath);
        dir.enumerate_children_async(
            'standard::name,standard::type,standard::is-hidden',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_DEFAULT_IDLE,
            cancellable,
            (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(200, GLib.PRIORITY_DEFAULT_IDLE, cancellable, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            try { e.close(null); } catch (_e) {}
                            for (const info of infos) {
                                if (!info.get_is_hidden() && info.get_file_type() === Gio.FileType.REGULAR)
                                    names.add(info.get_name());
                            }
                            resolve(names);
                        } catch (_e2) {
                            try { e.close(null); } catch (_e) {}
                            resolve(names);
                        }
                    });
                } catch (_e) { resolve(names); }
            }
        );
    });
}

// Extrai remoteId e replyId reais das notificações GTK geradas pelo GSConnect
function extractGsconnectNotifIds(notif, activeDeviceId) {
    let remoteId = null;
    let replyId = null;
    try {
        const rawId = typeof notif?._id === 'string' ? notif._id : '';
        if (rawId) {
            const pipeIdx = rawId.indexOf('|');
            if (pipeIdx > 0) {
                const devPart = rawId.slice(0, pipeIdx);
                const rest = rawId.slice(pipeIdx + 1);
                if (rest && (!activeDeviceId || devPart === activeDeviceId))
                    remoteId = rest;
            }
        }
        // Inspeciona target da ação padrão/botões do GSConnect: app.device('(ssbv)')
        const inspectTarget = target => {
            if (!target || replyId) return;
            try {
                const unpacked = target.deepUnpack?.();
                if (!Array.isArray(unpacked) || unpacked.length < 4) return;
                const [, actionName, hasParam, innerVar] = unpacked;
                if (actionName === 'replyNotification' && hasParam && innerVar) {
                    const inner = innerVar.deepUnpack?.() ?? innerVar;
                    if (Array.isArray(inner) && typeof inner[0] === 'string' && inner[0])
                        replyId = inner[0];
                }
            } catch (_e) {}
        };
        inspectTarget(notif?._defaultActionTarget);
        if (!replyId && Array.isArray(notif?._actions)) {
            for (const act of notif._actions)
                inspectTarget(act?.target);
        }
    } catch (_e) {}
    return {remoteId, replyId};
}

export class GalaxyBridge {
    constructor(settings, hub) {
        this._settings = settings;
        this._hub = hub;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();

        // Estado GSConnect
        this._dbusSubIds = [];
        this._refreshDebId = 0;
        this._devices = new Map(); // objectPath -> {id, name, type, connected, paired}
        this._activePath = null;
        this._actionGroup = null;
        this._actionSigs = [];
        this._sftpPendingTimer = 0;
        this._sftpVolMon = null;
        this._waitingSftpOpen = false;

        // Tray / Notificações / Chamadas / Auto-OTP
        this._traySigId = 0;
        this._trackedSources = new Set();
        this._trackedNotifs = new Set();
        this._seenNotifKeys = new Map(); // hash -> timestamp (máx. 40)
        this._lastAutoOtp = '';
        this._lastAutoOtpAt = 0;
        this._otpClearTimerId = 0;

        // Taildrop Quick Share receptor
        this._taildropTimer = 0;
        this._taildropBusy = false;
        this._hasTailscale = !!GLib.find_program_in_path('tailscale');

        // Universal Clipboard (anti-echo + filtro de segredos)
        this._clipSigId = 0;
        this._clipDebounceId = 0;
        this._pullSyncTimerId = 0;
        this._lastSyncedClip = '';
        this._lastLocalSetAt = 0;
        this._lastPullAt = 0;
        this._lastPushAt = 0;

        // Pop-ups flutuantes One UI (Quick Share + Chamada Recebida)
        this._qsSeq = 0;
        this._qsPopup = null;
        this._qsBlur = null;
        this._qsTimer = 0;
        this._qsCapId = 0;
        this._qsHover = false;

        this._callPopup = null;
        this._callBlur = null;
        this._callCapId = 0;
        this._callTimer = 0;
    }

    enable() {
        if (this._destroyed) return;

        this._settings.connectObject(
            'changed::galaxy-gsconnect-enabled', () => this._syncGsconnect(),
            'changed::galaxy-gsconnect-device-id', () => this._selectBestDevice(),
            'changed::galaxy-quickshare-taildrop', () => this._syncTaildropTimer(),
            'changed::galaxy-clipboard-autosync', () => this._syncClipboardMonitor(),
            this
        );

        this._syncGsconnect();
        this._attachMessageTray();
        this._syncTaildropTimer();
        this._syncClipboardMonitor();
    }

    setLocked(locked) {
        if (locked) {
            this._qsSeq++;
            this._closeQuickSharePopup();
            this._closeCallPopup();
            if (this._clipDebounceId) {
                GLib.source_remove(this._clipDebounceId);
                this._clipDebounceId = 0;
            }
            if (this._pullSyncTimerId) {
                GLib.source_remove(this._pullSyncTimerId);
                this._pullSyncTimerId = 0;
            }
            // Limpa notificações sensíveis / OTPs da memória e UI ao bloquear a tela (B3)
            for (const notif of this._trackedNotifs) {
                try { notif.disconnectObject(this); } catch (_e) {}
            }
            this._trackedNotifs.clear();
            this._lastAutoOtp = '';
            this._lastSyncedClip = '';
            if (this._hub?.state?.s26) {
                this._hub.state.s26.recentNotifications = [];
                this._hub.state.s26.incomingCall = null;
                this._hub._emit();
            }
        }
    }

    // ── 1) Descoberta & D-Bus do GSConnect ───────────────────────────────
    _scheduleRefreshDevices() {
        if (this._destroyed || !this._settings.get_boolean('galaxy-gsconnect-enabled'))
            return;
        if (this._refreshDebId)
            return;
        this._refreshDebId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._refreshDebId = 0;
            this.refreshDevices();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncGsconnect() {
        this._clearGsconnectSubs();
        if (this._refreshDebId) {
            GLib.source_remove(this._refreshDebId);
            this._refreshDebId = 0;
        }
        if (!this._settings.get_boolean('galaxy-gsconnect-enabled')) {
            this._devices.clear();
            this._detachActionGroup();
            this._updateHubGsconnectState();
            return;
        }
        try {
            const bus = Gio.DBus.session;
            this._dbusSubIds.push(bus.signal_subscribe(
                GSCONNECT_BUS,
                'org.freedesktop.DBus.ObjectManager',
                'InterfacesAdded',
                GSCONNECT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                () => this._scheduleRefreshDevices()
            ));
            this._dbusSubIds.push(bus.signal_subscribe(
                GSCONNECT_BUS,
                'org.freedesktop.DBus.ObjectManager',
                'InterfacesRemoved',
                GSCONNECT_PATH,
                null,
                Gio.DBusSignalFlags.NONE,
                () => this._scheduleRefreshDevices()
            ));
            this._dbusSubIds.push(bus.signal_subscribe(
                GSCONNECT_BUS,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                GSCONNECT_DEV_IFACE,
                Gio.DBusSignalFlags.NONE,
                () => this._scheduleRefreshDevices()
            ));
        } catch (e) {
            console.error(`[meny] galaxy gsconnect subscribe: ${e.message}`);
        }
        this.refreshDevices();
    }

    _clearGsconnectSubs() {
        for (const id of this._dbusSubIds) {
            try { Gio.DBus.session.signal_unsubscribe(id); } catch (_e) {}
        }
        this._dbusSubIds = [];
    }

    refreshDevices() {
        if (this._destroyed || !this._settings.get_boolean('galaxy-gsconnect-enabled'))
            return Promise.resolve();
        return new Promise(resolve => {
            try {
                Gio.DBus.session.call(
                    GSCONNECT_BUS,
                    GSCONNECT_PATH,
                    'org.freedesktop.DBus.ObjectManager',
                    'GetManagedObjects',
                    null,
                    new GLib.VariantType('(a{oa{sa{sv}}})'),
                    Gio.DBusCallFlags.NO_AUTO_START,
                    3000,
                    this._cancellable,
                    (conn, res) => {
                        // Recheca estado após o retorno assíncrono (B5)
                        if (this._destroyed || !this._settings.get_boolean('galaxy-gsconnect-enabled')) {
                            resolve();
                            return;
                        }
                        try {
                            const out = conn.call_finish(res);
                            const [objects] = out.recursiveUnpack();
                            this._devices.clear();
                            for (const [objPath, ifaces] of Object.entries(objects ?? {})) {
                                const dev = ifaces?.[GSCONNECT_DEV_IFACE];
                                if (!dev) continue;
                                const id = objPath.split('/').pop() || objPath;
                                this._devices.set(objPath, {
                                    path: objPath,
                                    id,
                                    name: String(dev.Name ?? 'Celular'),
                                    type: String(dev.Type ?? 'phone'),
                                    connected: Boolean(dev.Connected),
                                    paired: Boolean(dev.Paired),
                                });
                            }
                            this._selectBestDevice();
                        } catch (_e) {
                            this._devices.clear();
                            this._detachActionGroup();
                            this._updateHubGsconnectState();
                        }
                        resolve();
                    }
                );
            } catch (_e) {
                resolve();
            }
        });
    }

    _selectBestDevice() {
        const prefId = (this._settings.get_string('galaxy-gsconnect-device-id') || '').trim();
        const list = [...this._devices.values()];
        let chosen = null;

        if (prefId)
            chosen = list.find(d => d.id === prefId || d.name.toLowerCase() === prefId.toLowerCase()) ?? null;
        if (!chosen) {
            chosen = list.find(d => d.paired && d.connected && /galaxy|s26|samsung|sm-/i.test(d.name))
                ?? list.find(d => d.paired && d.connected && d.type === 'phone')
                ?? list.find(d => d.paired && /galaxy|s26|samsung|sm-/i.test(d.name))
                ?? list.find(d => d.paired && d.type === 'phone')
                ?? null;
        }

        const nextPath = chosen?.path ?? null;
        if (nextPath !== this._activePath) {
            this._detachActionGroup();
            this._activePath = nextPath;
            if (nextPath)
                this._attachActionGroup(nextPath);
        }
        this._updateHubGsconnectState(chosen);
    }

    _attachActionGroup(objPath) {
        try {
            const ag = Gio.DBusActionGroup.get(Gio.DBus.session, GSCONNECT_BUS, objPath);
            this._actionGroup = ag;
            this._actionSigs.push(ag.connect('action-state-changed', (_g, name, state) => {
                if (name === 'battery')
                    this._applyBatteryVariant(state);
            }));
            this._actionSigs.push(ag.connect('action-added', (_g, name) => {
                if (name === 'battery')
                    this._readBatteryAction();
            }));
            try { ag.list_actions(); } catch (_e) {}
            this._readBatteryAction();
        } catch (e) {
            console.error(`[meny] galaxy action group: ${e.message}`);
            this._actionGroup = null;
        }
    }

    _detachActionGroup() {
        if (this._actionGroup) {
            for (const id of this._actionSigs) {
                try { this._actionGroup.disconnect(id); } catch (_e) {}
            }
            this._actionSigs = [];
            this._actionGroup = null;
        }
        this._activePath = null;
    }

    _readBatteryAction() {
        if (!this._actionGroup) return;
        try {
            const st = this._actionGroup.get_action_state('battery');
            if (st) this._applyBatteryVariant(st);
        } catch (_e) {}
    }

    _applyBatteryVariant(variant) {
        if (!variant || this._destroyed) return;
        try {
            const unpacked = variant.deepUnpack();
            if (!Array.isArray(unpacked) || unpacked.length < 3) return;
            const [charging, , level] = unpacked;
            if (typeof level === 'number' && level >= 0 && level <= 100) {
                const s = this._hub.state.s26;
                if (s.battery === null || !s.adbSerial) {
                    s.battery = level;
                    s.charging = Boolean(charging);
                }
                this._hub._emit();
            }
        } catch (_e) {}
    }

    _updateHubGsconnectState(chosen = null) {
        const dev = chosen ?? (this._activePath ? this._devices.get(this._activePath) : null);
        const s = this._hub.state.s26;
        s.gsconnectAvailable = this._devices.size > 0;
        s.gsconnectConnected = Boolean(dev?.connected);
        s.gsconnectDeviceId = dev?.id ?? null;
        s.gsconnectName = dev?.name ?? null;
        if (dev?.connected && dev?.name) {
            const b = detectBrand(dev.name);
            if (!s.adbSerial || s.name === 'Smartphone' || s.name === 'Galaxy S26 Ultra')
                s.name = friendlyDeviceModel(dev.name, 'phone');
            if (b !== 'generic' || s.brand === 'generic')
                s.brand = b;
        }
        s.connected = Boolean(s.adbSerial || s.gsconnectConnected || s.haPrefix);
        s.sftpMounted = Boolean(this._findSftpMountUri());
        this._hub._emit();
    }

    _hasAction(name) {
        if (!this._actionGroup || !this._hub.state.s26.gsconnectConnected)
            return false;
        try {
            return this._actionGroup.has_action(name) && this._actionGroup.get_action_enabled(name);
        } catch (_e) {
            return false;
        }
    }

    // ── 2) Ações GSConnect (Quick Share, Links, SFTP, Clipboard, Chamada) ─
    shareFile(path, open = false) {
        if (!path || !GLib.path_is_absolute(path) || path.startsWith('-') || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            return false;
        if (this._hasAction('shareFile')) {
            try {
                const uri = Gio.File.new_for_path(path).get_uri();
                this._actionGroup.activate_action('shareFile', new GLib.Variant('(sb)', [uri, Boolean(open)]));
                return true;
            } catch (e) {
                console.error(`[meny] galaxy shareFile: ${e.message}`);
            }
        }
        return false;
    }

    shareUri(rawUrl) {
        const clean = (rawUrl ?? '').trim();
        if (!clean || clean.length > MAX_URI_LEN || !/^https?:\/\/\S+$/i.test(clean) || /[\r\n\0]/.test(clean))
            return false;
        let safeUrl = null;
        try {
            const parsed = GLib.Uri.parse(clean, GLib.UriFlags.NONE);
            const scheme = parsed?.get_scheme?.()?.toLowerCase();
            if (scheme === 'http' || scheme === 'https')
                safeUrl = parsed.to_string();
        } catch (_e) {}
        if (!safeUrl || safeUrl.length > MAX_URI_LEN) return false;
        if (this._hasAction('shareUri')) {
            try {
                this._actionGroup.activate_action('shareUri', new GLib.Variant('s', safeUrl));
                return true;
            } catch (e) {
                console.error(`[meny] galaxy shareUri: ${e.message}`);
            }
        }
        return false;
    }

    async pickAndShareFile() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        const paths = await this._openPortalFileChooser();
        if (!paths.length || this._destroyed) return;
        await this.sendFilesToS26(paths);
    }

    async sendFilesToS26(paths) {
        // Exige caminhos absolutos, arquivos regulares e sem hífen inicial (B11)
        const valid = (paths ?? []).filter(
            p => typeof p === 'string'
                && GLib.path_is_absolute(p)
                && !p.startsWith('-')
                && GLib.file_test(p, GLib.FileTest.IS_REGULAR)
        );
        if (!valid.length) return;

        // 1) Via GSConnect (instantâneo no Wi-Fi)
        if (this._hasAction('shareFile')) {
            let sent = 0;
            for (const p of valid) {
                if (this.shareFile(p, false))
                    sent++;
            }
            if (sent > 0) {
                const devName = this._hub.state.s26.name || 'Smartphone';
                this._hub.notifyDevice(
                    's26',
                    `Quick Share → ${devName}`,
                    sent === 1
                        ? `Enviando "${GLib.path_get_basename(valid[0])}" via GSConnect.`
                        : `Enviando ${sent} arquivos via GSConnect.`
                );
                return;
            }
        }

        // 2) Fallback ADB push para /sdcard/Download/ (caminhos absolutos já validados sem '-')
        const serial = this._hub.state.s26.adbSerial;
        if (serial && /^[a-zA-Z0-9._:-]{1,128}$/.test(serial)) {
            const devName = this._hub.state.s26.name || 'Smartphone';
            let okCount = 0;
            for (const p of valid) {
                const res = await runSubprocess(['adb', '-s', serial, 'push', p, '/sdcard/Download/'], 60_000, this._cancellable);
                if (res.ok) okCount++;
            }
            this._hub.notifyDevice(
                's26',
                `Quick Share → ${devName}`,
                okCount > 0
                    ? `${okCount} arquivo(s) salvo(s) em Downloads de ${devName} (ADB).`
                    : 'Falha ao enviar arquivo via ADB.'
            );
            return;
        }

        // 3) Fallback Taildrop: restringe estritamente ao mesmo usuário da tailnet (B7)
        if (this._hasTailscale) {
            const stRes = await runSubprocess(['tailscale', 'status', '--json'], 6000, this._cancellable);
            if (stRes.ok && stRes.out.trim()) {
                try {
                    const st = JSON.parse(stRes.out);
                    const selfUid = st.Self?.UserID;
                    const peers = Object.values(st.Peer ?? {});
                    const phone = peers.find(
                        p => p.Online
                            && /^android$/i.test(p.OS ?? '')
                            && selfUid && p.UserID === selfUid
                            && p.TailscaleIPs?.length > 0
                    );
                    const targetIp = phone?.TailscaleIPs?.[0];
                    if (targetIp && /^[0-9a-fA-F.:]+$/.test(targetIp)) {
                        const res = await runSubprocess(
                            ['tailscale', 'file', 'cp', '--', ...valid, `${targetIp}:`],
                            60_000,
                            this._cancellable
                        );
                        const devName = this._hub.state.s26.name || 'Smartphone';
                        this._hub.notifyDevice(
                            's26',
                            `Quick Share → ${devName}`,
                            res.ok
                                ? `${valid.length} arquivo(s) enviado(s) para ${phone.HostName || targetIp} via Taildrop.`
                                : `Erro Taildrop: ${res.err.trim().slice(0, 100)}`
                        );
                        return;
                    }
                } catch (_e) {}
            }
        }

        const devName = this._hub.state.s26.name || 'Smartphone';
        this._hub.notifyDevice('s26', `Quick Share · ${devName}`, `Conecte ${devName} via GSConnect (KDE Connect), ADB ou Tailscale para enviar arquivos.`);
    }

    _openPortalFileChooser() {
        return new Promise(resolve => {
            try {
                const token = `sd_qs_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
                const sender = Gio.DBus.session.get_unique_name().replace(/^:/, '').replace(/\./g, '_');
                const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
                let finished = false;
                let subId = 0;
                let tid = 0;

                const done = list => {
                    if (finished) return;
                    finished = true;
                    if (subId) {
                        try { Gio.DBus.session.signal_unsubscribe(subId); } catch (_e) {}
                        subId = 0;
                    }
                    if (tid) {
                        GLib.source_remove(tid);
                        tid = 0;
                    }
                    resolve(list);
                };

                tid = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 120, () => {
                    tid = 0;
                    done([]);
                    return GLib.SOURCE_REMOVE;
                });

                subId = Gio.DBus.session.signal_subscribe(
                    PORTAL_BUS,
                    PORTAL_REQ_IFACE,
                    'Response',
                    reqPath,
                    null,
                    Gio.DBusSignalFlags.NONE,
                    (_conn, _sender, _path, _iface, _sig, params) => {
                        try {
                            const [response, results] = params.recursiveUnpack();
                            if (response === 0 && Array.isArray(results?.uris)) {
                                const paths = results.uris
                                    .map(u => {
                                        try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                                    })
                                    .filter(Boolean);
                                done(paths);
                                return;
                            }
                        } catch (_e) {}
                        done([]);
                    }
                );

                const devName = this._hub.state.s26.name || 'Celular';
                const opts = {
                    handle_token: new GLib.Variant('s', token),
                    multiple: new GLib.Variant('b', true),
                    accept_label: new GLib.Variant('s', `Enviar p/ ${devName}`),
                };
                Gio.DBus.session.call(
                    PORTAL_BUS,
                    PORTAL_PATH,
                    PORTAL_FC_IFACE,
                    'OpenFile',
                    new GLib.Variant('(ssa{sv})', ['', `Quick Share — Escolher arquivos para ${devName}`, opts]),
                    new GLib.VariantType('(o)'),
                    Gio.DBusCallFlags.NONE,
                    5000,
                    this._cancellable,
                    (conn, res) => {
                        try { conn.call_finish(res); } catch (_e) { done([]); }
                    }
                );
            } catch (_e) {
                resolve([]);
            }
        });
    }

    pushClipboard() {
        if (this._hasAction('clipboardPush')) {
            try {
                this._lastPushAt = Date.now();
                this._actionGroup.activate_action('clipboardPush', null);
                return true;
            } catch (_e) {}
        }
        return false;
    }

    pullClipboard() {
        if (this._hasAction('clipboardPull')) {
            try {
                // Bloqueia eco de volta ao celular e grava texto puxado em _lastSyncedClip (B2)
                this._lastPullAt = Date.now();
                this._actionGroup.activate_action('clipboardPull', null);
                this._scheduleCapturePulledClipboard();
                return true;
            } catch (_e) {}
        }
        return false;
    }

    _scheduleCapturePulledClipboard() {
        if (this._pullSyncTimerId) {
            GLib.source_remove(this._pullSyncTimerId);
            this._pullSyncTimerId = 0;
        }
        this._pullSyncTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
            this._pullSyncTimerId = 0;
            if (this._destroyed || Main.sessionMode.isLocked) return GLib.SOURCE_REMOVE;
            try {
                St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
                    if (this._destroyed || Main.sessionMode.isLocked) return;
                    const clean = (text ?? '').trim();
                    if (clean) this._lastSyncedClip = clean;
                });
            } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    copyOtpCode(code) {
        const clean = String(code ?? '').trim();
        if (!clean || this._destroyed || Main.sessionMode.isLocked) return false;
        const now = Date.now();
        this._lastAutoOtp = clean;
        this._lastAutoOtpAt = now;
        this._lastSyncedClip = clean;
        this._lastLocalSetAt = now;
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean);
            this._scheduleOtpClipboardClear(clean);
            return true;
        } catch (_e) {
            return false;
        }
    }

    ring() {
        if (this._hasAction('ring')) {
            try {
                this._actionGroup.activate_action('ring', null);
                return true;
            } catch (_e) {}
        }
        return false;
    }

    muteCall() {
        let ok = false;
        if (this._hasAction('muteCall')) {
            try {
                this._actionGroup.activate_action('muteCall', null);
                ok = true;
            } catch (_e) {}
        }
        this._closeCallPopup();
        this._hub.state.s26.incomingCall = null;
        this._hub._emit();
        return ok;
    }

    _findSftpMountUri() {
        try {
            const mon = Gio.VolumeMonitor.get();
            for (const m of mon.get_mounts()) {
                const uri = m.get_root()?.get_uri?.() ?? '';
                if (/^sftp:\/\/[^/]+:(1739|17[4-5]\d|176[0-4])\//i.test(uri))
                    return uri;
            }
        } catch (_e) {}
        return null;
    }

    _findMtpMountUri() {
        try {
            const mon = Gio.VolumeMonitor.get();
            for (const m of mon.get_mounts()) {
                const uri = m.get_root()?.get_uri?.() ?? '';
                const name = m.get_name?.() ?? '';
                if (uri.startsWith('mtp://') && /samsung|galaxy|s26/i.test(`${name} ${uri}`))
                    return uri;
            }
        } catch (_e) {}
        return null;
    }

    openSftpFiles() {
        const existing = this._findSftpMountUri();
        if (existing) {
            try { Gio.AppInfo.launch_default_for_uri(existing, null); } catch (_e) {}
            return true;
        }
        if (this._hasAction('mount')) {
            try {
                const devName = this._hub.state.s26.name || 'Smartphone';
                this._actionGroup.activate_action('mount', null);
                this._hub.notifyDevice('s26', `Arquivos · ${devName}`, `Montando armazenamento de ${devName} no Arquivos (Nautilus)…`);
                this._waitForSftpMount();
                return true;
            } catch (e) {
                console.error(`[meny] galaxy sftp mount: ${e.message}`);
            }
        }
        const mtp = this._findMtpMountUri();
        if (mtp) {
            try { Gio.AppInfo.launch_default_for_uri(mtp, null); } catch (_e) {}
            return true;
        }
        const gal = this._hub.getGalleryDir();
        try {
            GLib.mkdir_with_parents(gal, 0o700);
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(gal).get_uri(), null);
        } catch (_e) {}
        this._hub.notifyDevice('s26', `Arquivos · ${this._hub.state.s26.name || 'Smartphone'}`, 'GSConnect SFTP não conectado; abrimos a pasta local sincronizada.');
        return false;
    }

    _waitForSftpMount() {
        this._clearSftpWait();
        this._waitingSftpOpen = true;
        try {
            this._sftpVolMon = Gio.VolumeMonitor.get();
            this._sftpVolMon.connectObject('mount-added', (_m, mount) => {
                if (!this._waitingSftpOpen || this._destroyed) return;
                const uri = mount?.get_root?.()?.get_uri?.() ?? '';
                if (/^sftp:\/\/[^/]+:(1739|17[4-5]\d|176[0-4])\//i.test(uri)) {
                    this._clearSftpWait();
                    this._hub.state.s26.sftpMounted = true;
                    this._hub._emit();
                    try { Gio.AppInfo.launch_default_for_uri(uri, null); } catch (_e) {}
                }
            }, this);
        } catch (_e) {}

        this._sftpPendingTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
            this._sftpPendingTimer = 0;
            this._clearSftpWait();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearSftpWait() {
        this._waitingSftpOpen = false;
        if (this._sftpPendingTimer) {
            GLib.source_remove(this._sftpPendingTimer);
            this._sftpPendingTimer = 0;
        }
        if (this._sftpVolMon) {
            try { this._sftpVolMon.disconnectObject(this); } catch (_e) {}
            this._sftpVolMon = null;
        }
    }

    dismissNotification(item) {
        if (!item) return;
        const list = this._hub.state.s26.recentNotifications;
        const idx = list.indexOf(item);
        if (idx >= 0) list.splice(idx, 1);
        if (item.notifRef) {
            try { item.notifRef.disconnectObject(this); } catch (_e) {}
            this._trackedNotifs.delete(item.notifRef);
            try { item.notifRef.destroy?.(); } catch (_e) {}
        }
        if (item.remoteId && this._hasAction('closeNotification')) {
            try {
                this._actionGroup.activate_action('closeNotification', new GLib.Variant('s', item.remoteId));
            } catch (_e) {}
        }
        this._hub._emit();
    }

    replyToNotification(item, text) {
        const msg = (text ?? '').trim();
        if (!item) return false;
        if (msg && item.replyId && this._hasAction('replyNotification')) {
            try {
                this._actionGroup.activate_action(
                    'replyNotification',
                    new GLib.Variant('(ssa{ss})', [item.replyId, msg, {}])
                );
                this.dismissNotification(item);
                return true;
            } catch (e) {
                console.error(`[meny] galaxy replyNotification: ${e.message}`);
            }
        }
        // Fallback funcional: abre o diálogo nativo de resposta do GSConnect via activate()
        if (item.notifRef) {
            try {
                item.notifRef.activate?.();
                return true;
            } catch (_e) {}
        }
        return false;
    }

    // ── 3) Interceptação do MessageTray (Notificações, Chamadas, OTP, Quick Share) ─
    _attachMessageTray() {
        try {
            const tray = Main.messageTray;
            if (!tray) return;
            for (const src of tray.getSources?.() ?? [])
                this._watchSource(src);
            this._traySigId = tray.connect('source-added', (_t, src) => this._watchSource(src));
        } catch (e) {
            console.error(`[meny] galaxy messageTray: ${e.message}`);
        }
    }

    _classifySource(source) {
        if (!source || source._shelldeckOwn) return null;
        const appId = String(source._appId ?? source.app?.get_id?.() ?? '');
        if (appId === GSCONNECT_BUS || appId.includes('GSConnect') || appId.includes('kdeconnect'))
            return 'gsconnect-app';
        const devName = this._hub.state.s26.gsconnectName;
        if (devName && source.title && source.title.toLowerCase() === devName.toLowerCase())
            return 'device-name';
        return null;
    }

    _watchSource(source) {
        if (!source || this._trackedSources.has(source)) return;
        const kind = this._classifySource(source);
        if (!kind) return;
        this._trackedSources.add(source);

        source.connectObject(
            'notification-added', (_s, notif) => this._onGsconnectNotification(notif, kind === 'gsconnect-app'),
            'destroy', () => this._trackedSources.delete(source),
            this
        );
    }

    _recordSeenHash(hash, now) {
        this._seenNotifKeys.set(hash, now);
        // Poda rígida em 40 entradas (B10 — nunca guarda texto puro de OTP)
        while (this._seenNotifKeys.size > 40) {
            const oldestKey = this._seenNotifKeys.keys().next().value;
            if (oldestKey === undefined) break;
            this._seenNotifKeys.delete(oldestKey);
        }
    }

    _scheduleOtpClipboardClear(otpCode) {
        if (this._otpClearTimerId) {
            GLib.source_remove(this._otpClearTimerId);
            this._otpClearTimerId = 0;
        }
        // Limpa automaticamente após 60 s se o clipboard ainda contiver o mesmo código (B3)
        this._otpClearTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._otpClearTimerId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            try {
                St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, cur) => {
                    if (this._destroyed) return;
                    if ((cur ?? '').trim() === otpCode) {
                        this._lastLocalSetAt = Date.now();
                        try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, ''); } catch (_e) {}
                    }
                });
            } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    _onGsconnectNotification(notif, isTrustedGsconnectApp) {
        if (this._destroyed || !notif) return;
        const title = String(notif.title ?? '').trim();
        const body = String(notif.body ?? '').trim();
        if (!title && !body) return;

        const now = Date.now();
        const hash = fnv1aHash(`${title}|${body}`);
        const prevTs = this._seenNotifKeys.get(hash) ?? 0;
        if (now - prevTs < 3000) return;
        this._recordSeenHash(hash, now);

        // Eventos de sistema do GSConnect só são aceitos de sources genuínos do app GSConnect (B12)
        if (isTrustedGsconnectApp) {
            // A) Transferência de arquivo concluída via GSConnect → Pop-up Quick Share One UI
            if (/^(transfer successful|transferência concluída)$/i.test(title)
                || /^received [“"]/i.test(body)) {
                this._handleGsconnectFileReceived(body);
                return;
            }

            // B) Chamada recebida / em andamento
            if (/^(incoming call|chamada recebida)\.?$/i.test(body) && this._hasAction('muteCall')) {
                const devName = this._hub.state.s26.name || 'Smartphone';
                const caller = sanitizeLabel(title || `Chamada em ${devName}`, 64);
                this._hub.state.s26.incomingCall = {caller, ts: now};
                this._hub._emit();
                try { this._hub._continuity?.onIncomingCall?.(); } catch (_e) {}
                if (this._settings.get_boolean('galaxy-call-popup') && !Main.sessionMode.isLocked)
                    this._showCallPopup(caller);

                this._trackedNotifs.add(notif);
                notif.connectObject('destroy', () => {
                    this._trackedNotifs.delete(notif);
                    if (this._destroyed) return;
                    if (this._hub.state.s26.incomingCall?.caller === caller) {
                        this._hub.state.s26.incomingCall = null;
                        this._closeCallPopup();
                        this._hub._emit();
                    }
                }, this);
                return;
            }
            if (/^(ongoing call|chamada em andamento)\.?$/i.test(body)) {
                this._closeCallPopup();
                return;
            }

            // C) Ignora notificações técnicas internas do próprio GSConnect
            if (/^(transferring file|transferindo arquivo|battery low|bateria fraca)$/i.test(title))
                return;
        }

        // D) Auto-OTP (2FA) — nunca expõe o código na notificação e expira do clipboard em 60 s (B3)
        const otpCode = extractOtpCode(title, body);
        if (otpCode && this._settings.get_boolean('galaxy-otp-autocopy') && !Main.sessionMode.isLocked) {
            if (otpCode !== this._lastAutoOtp || now - this._lastAutoOtpAt > 20_000) {
                if (this.copyOtpCode(otpCode))
                    this._hub.notifyDevice('s26', `Código 2FA (${this._hub.state.s26.name || 'Celular'}) copiado`, 'Pronto no Ctrl+V (removido automaticamente em 60 s).');
            }
        }

        // E) Extrai IDs reais do GSConnect (B6) e armazena na lista recente do painel Galaxy
        const {remoteId, replyId} = extractGsconnectNotifIds(notif, this._hub.state.s26.gsconnectDeviceId);
        const item = {
            id: `n_${now}_${Math.floor(Math.random() * 1000)}`,
            title: sanitizeLabel(title, 80),
            body: sanitizeLabel(body, 200),
            otpCode,
            time: GLib.DateTime.new_now_local().format('%H:%M'),
            notifRef: notif,
            remoteId,
            replyId,
            canActivate: typeof notif.activate === 'function',
        };
        const list = this._hub.state.s26.recentNotifications;
        list.unshift(item);
        while (list.length > 12) {
            const removed = list.pop();
            if (removed?.notifRef) {
                try { removed.notifRef.disconnectObject(this); } catch (_e) {}
                this._trackedNotifs.delete(removed.notifRef);
            }
        }

        this._trackedNotifs.add(notif);
        notif.connectObject('destroy', () => {
            this._trackedNotifs.delete(notif);
            if (this._destroyed) return;
            const i = list.indexOf(item);
            if (i >= 0) {
                list.splice(i, 1);
                this._hub._emit();
            }
        }, this);

        this._hub._emit();
    }

    async _handleGsconnectFileReceived(body) {
        if (this._destroyed || !this._settings.get_boolean('galaxy-quickshare-popup') || Main.sessionMode.isLocked)
            return;
        const m = body.match(/[“"]([^”"]+)[”"]/);
        const hintName = m ? GLib.path_get_basename(m[1]) : null;
        const dlDir = getDownloadsDir();
        if (hintName && !hintName.includes('..') && !hintName.startsWith('.')) {
            const direct = GLib.build_filenamev([dlDir, hintName]);
            if (GLib.file_test(direct, GLib.FileTest.IS_REGULAR)) {
                this._showQuickSharePopup(direct, 'GSConnect');
                return;
            }
        }
        const newest = await this._findNewestFile(dlDir, 15);
        if (newest && !this._destroyed && !Main.sessionMode.isLocked)
            this._showQuickSharePopup(newest, 'GSConnect');
    }

    _findNewestFile(dirPath, maxAgeSec = 15) {
        return new Promise(resolve => {
            if (!dirPath || !GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
                resolve(null);
                return;
            }
            const dir = Gio.File.new_for_path(dirPath);
            dir.enumerate_children_async(
                'standard::name,standard::type,time::modified,standard::is-hidden',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                GLib.PRIORITY_DEFAULT,
                this._cancellable,
                (d, res) => {
                    try {
                        const en = d.enumerate_children_finish(res);
                        en.next_files_async(60, GLib.PRIORITY_DEFAULT, this._cancellable, (e, r2) => {
                            try {
                                const infos = e.next_files_finish(r2) ?? [];
                                try { e.close(null); } catch (_e) {}
                                const nowSec = Math.floor(Date.now() / 1000);
                                let best = null;
                                let bestMtime = 0;
                                for (const info of infos) {
                                    if (info.get_is_hidden() || info.get_file_type() !== Gio.FileType.REGULAR)
                                        continue;
                                    const mt = info.get_modification_date_time()?.to_unix() ?? 0;
                                    if (nowSec - mt <= maxAgeSec && mt > bestMtime) {
                                        bestMtime = mt;
                                        best = GLib.build_filenamev([dirPath, info.get_name()]);
                                    }
                                }
                                resolve(best);
                            } catch (_e2) { resolve(null); }
                        });
                    } catch (_e) { resolve(null); }
                }
            );
        });
    }

    // ── 4) Receptor Taildrop (Quick Share via Tailscale) ─────────────────
    _syncTaildropTimer() {
        if (this._taildropTimer) {
            GLib.source_remove(this._taildropTimer);
            this._taildropTimer = 0;
        }
        if (this._destroyed || !this._hasTailscale || !this._settings.get_boolean('galaxy-quickshare-taildrop'))
            return;
        this._taildropTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 25, () => {
            this._pollTaildrop();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _pollTaildrop() {
        if (this._destroyed || this._taildropBusy || Main.sessionMode.isLocked)
            return;
        this._taildropBusy = true;
        try {
            const dropDir = getDropDir();
            try { GLib.mkdir_with_parents(dropDir, 0o700); } catch (_e) {}

            // Snapshot antes/depois para não depender apenas do formato textual de saída do tailscale (B8)
            const before = await listRegularFilesAsync(dropDir, this._cancellable);
            if (this._destroyed || Main.sessionMode.isLocked) return;

            const res = await runSubprocess(
                ['tailscale', 'file', 'get', '--conflict=rename', '--verbose', dropDir],
                6000,
                this._cancellable
            );
            if (!res.ok || this._destroyed || Main.sessionMode.isLocked) return;

            const after = await listRegularFilesAsync(dropDir, this._cancellable);
            const received = [];
            for (const name of after) {
                if (!before.has(name)) {
                    const full = GLib.build_filenamev([dropDir, name]);
                    if (GLib.file_test(full, GLib.FileTest.IS_REGULAR))
                        received.push(full);
                }
            }
            if (received.length && this._settings.get_boolean('galaxy-quickshare-popup'))
                this._showQuickSharePopup(received[received.length - 1], 'Taildrop', received);
        } finally {
            this._taildropBusy = false;
        }
    }

    // ── 5) Área de Transferência Universal Automática (B1 + B2) ──────────
    _syncClipboardMonitor() {
        if (this._clipSigId) {
            try { global.display.get_selection().disconnect(this._clipSigId); } catch (_e) {}
            this._clipSigId = 0;
        }
        if (this._clipDebounceId) {
            GLib.source_remove(this._clipDebounceId);
            this._clipDebounceId = 0;
        }
        const on = this._settings.get_boolean('galaxy-clipboard-autosync');
        this._hub.state.s26.clipboardAutoSync = on;
        this._hub._emit();
        if (!on || this._destroyed) return;

        try {
            const sel = global.display.get_selection();
            this._clipSigId = sel.connect('owner-changed', (_s, selType) => {
                if (selType !== Meta.SelectionType.SELECTION_CLIPBOARD) return;
                if (this._destroyed || Main.sessionMode.isLocked) return;
                if (!this._hub.state.s26.gsconnectConnected) return;
                const now = Date.now();
                if (now - this._lastLocalSetAt < 3000) return;
                if (now - this._lastPullAt < 5000) {
                    // Captura o texto vindo do pull para nunca reenviá-lo depois dos 5 s (B2)
                    this._scheduleCapturePulledClipboard();
                    return;
                }

                if (this._clipDebounceId)
                    GLib.source_remove(this._clipDebounceId);
                this._clipDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                    this._clipDebounceId = 0;
                    this._maybeAutoPushClipboard();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            console.error(`[meny] galaxy clipboard monitor: ${e.message}`);
        }
    }

    _hasPasswordManagerHint() {
        try {
            const mimes = global.display.get_selection().get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ?? [];
            return mimes.some(m => /x-kde-passwordManagerHint|password|secret/i.test(String(m)));
        } catch (_e) {
            return false;
        }
    }

    _maybeAutoPushClipboard() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        if (!this._settings.get_boolean('galaxy-clipboard-autosync')) return;
        if (!this._hasAction('clipboardPush')) return;

        const now = Date.now();
        if (now - this._lastPullAt < 5000) return;
        if (now - this._lastLocalSetAt < 3000) return;
        if (now - this._lastPushAt < 2000) return;

        // Respeita hint de gerenciadores de senha (KeePassXC, Bitwarden, 1Password, Secrets) (B1)
        if (this._hasPasswordManagerHint()) return;

        St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
            if (this._destroyed || Main.sessionMode.isLocked) return;
            const tNow = Date.now();
            if (tNow - this._lastPullAt < 5000 || tNow - this._lastLocalSetAt < 3000) return;
            if (this._hasPasswordManagerHint()) return;

            const clean = (text ?? '').trim();
            if (!clean || clean === this._lastSyncedClip) return;
            if (looksLikeSecret(clean)) return;
            this._lastSyncedClip = clean;
            this.pushClipboard();
        });
    }

    // ── 6) Pop-up Quick Share (estilo One UI — protegido contra corrida B4) ─
    async _showQuickSharePopup(filePath, viaLabel = 'Quick Share', allPaths = null) {
        if (this._destroyed || Main.sessionMode.isLocked || !filePath) return;
        const seq = ++this._qsSeq;
        this._closeQuickSharePopup();

        const paths = allPaths?.length ? allPaths : [filePath];
        const file = Gio.File.new_for_path(filePath);
        const name = GLib.path_get_basename(filePath);
        let sizeStr = '';
        let icon = Gio.ThemedIcon.new(IMAGE_EXT.test(name) ? 'image-x-generic-symbolic' : 'document-save-symbolic');
        try {
            const info = await new Promise((resolve, reject) => {
                file.query_info_async(
                    'standard::size,standard::icon',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                    GLib.PRIORITY_DEFAULT,
                    this._cancellable,
                    (f, res) => {
                        try { resolve(f.query_info_finish(res)); } catch (e) { reject(e); }
                    }
                );
            });
            if (this._destroyed || Main.sessionMode.isLocked || seq !== this._qsSeq) return;
            sizeStr = formatBytes(info.get_size());
            icon = info.get_icon() ?? icon;
        } catch (_e) {
            if (this._destroyed || Main.sessionMode.isLocked || seq !== this._qsSeq) return;
        }

        // Garante limpeza de qualquer popup criado antes da resolução assíncrona (B4)
        this._closeQuickSharePopup();

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-galaxy-qs-popup',
            reactive: true,
        });

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pop-hdr'});
        hdr.add_child(new St.Bin({
            style_class: 'sd-galaxy-pop-badge',
            child: new St.Icon({gicon: icon, icon_size: 20}),
        }));

        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        col.add_child(new St.Label({
            text: `Quick Share · ${viaLabel}`,
            style_class: 'sd-galaxy-pop-sub',
        }));
        const nameLbl = new St.Label({
            text: paths.length > 1 ? `${name} (+${paths.length - 1})` : name,
            style_class: 'sd-galaxy-pop-title',
        });
        nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        col.add_child(nameLbl);
        if (sizeStr) {
            col.add_child(new St.Label({
                text: `Recebido do ${this._hub.state.s26.name} · ${sizeStr}`,
                style_class: 'sd-galaxy-hint',
            }));
        }
        hdr.add_child(col);

        const closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        closeBtn.connect('clicked', () => this._closeQuickSharePopup());
        hdr.add_child(closeBtn);
        card.add_child(hdr);

        const acts = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        acts.layout_manager.homogeneous = true;

        const mkBtn = (ico, lbl, primary, cb) => {
            const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner', x_align: Clutter.ActorAlign.CENTER});
            inner.add_child(new St.Icon({icon_name: ico, icon_size: 13}));
            inner.add_child(new St.Label({text: lbl, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: primary ? 'button sd-galaxy-pill sd-galaxy-pill-on' : 'button sd-galaxy-pill',
                can_focus: true,
                x_expand: true,
                child: inner,
            });
            b.connect('clicked', cb);
            return b;
        };

        acts.add_child(mkBtn('document-open-symbolic', 'Abrir', true, () => {
            try { Gio.AppInfo.launch_default_for_uri(file.get_uri(), null); } catch (_e) {}
            this._closeQuickSharePopup();
        }));
        acts.add_child(mkBtn('edit-copy-symbolic', 'Copiar', false, () => {
            if (IMAGE_EXT.test(name)) {
                this._hub._continuity?.copyPhotoToClipboard?.(filePath);
            } else {
                const uriList = `${paths.map(p => Gio.File.new_for_path(p).get_uri()).join('\r\n')}\r\n`;
                try {
                    this._lastLocalSetAt = Date.now();
                    St.Clipboard.get_default().set_content(
                        St.ClipboardType.CLIPBOARD,
                        'text/uri-list',
                        new GLib.Bytes(new TextEncoder().encode(uriList))
                    );
                    this._hub.notifyDevice('s26', 'Quick Share', 'Arquivo copiado para a área de transferência.');
                } catch (_e) {}
            }
            this._closeQuickSharePopup();
        }));
        acts.add_child(mkBtn('view-grid-symbolic', 'Prateleira', false, () => {
            try { global._shelldeck?.dropShelf?.addFiles?.(paths); } catch (_e) {}
            this._closeQuickSharePopup();
        }));
        acts.add_child(mkBtn('folder-open-symbolic', 'Pasta', false, () => {
            const parent = file.get_parent();
            if (parent) {
                try { Gio.AppInfo.launch_default_for_uri(parent.get_uri(), null); } catch (_e) {}
            }
            this._closeQuickSharePopup();
        }));
        card.add_child(acts);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._qsPopup = card;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 390;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(120, Math.round(natH));
        const x = mon ? Math.round(mon.x + mon.width - w - 24) : 700;
        const y = mon ? Math.round(mon.y + mon.height - h - 96) : 500;
        card.set_position(x, y);

        try {
            this._qsBlur = new RoundedBlur(card, 20, {blurRadius: 26, brightness: 0.90});
            this._qsBlur.layout(x, y, w, h);
        } catch (_e) {}

        card.set({opacity: 0, translation_y: 16});
        card.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        card.connect('enter-event', () => { this._qsHover = true; });
        card.connect('leave-event', () => { this._qsHover = false; });

        this._qsCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._qsPopup) return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeQuickSharePopup();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._qsTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
            if (this._qsHover) return GLib.SOURCE_CONTINUE;
            this._qsTimer = 0;
            this._closeQuickSharePopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _closeQuickSharePopup() {
        this._qsHover = false;
        if (this._qsTimer) {
            GLib.source_remove(this._qsTimer);
            this._qsTimer = 0;
        }
        if (this._qsCapId) {
            try { global.stage.disconnect(this._qsCapId); } catch (_e) {}
            this._qsCapId = 0;
        }
        if (this._qsBlur) {
            try { this._qsBlur.destroy(); } catch (_e) {}
            this._qsBlur = null;
        }
        if (this._qsPopup) {
            try { Main.layoutManager.removeChrome(this._qsPopup); } catch (_e) {}
            try { this._qsPopup.destroy(); } catch (_e) {}
            this._qsPopup = null;
        }
    }

    // ── 7) Card Flutuante de Chamada Recebida (estilo One UI) ────────────
    _showCallPopup(callerName) {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        this._closeCallPopup();

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-galaxy-call-popup',
            reactive: true,
        });

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pop-hdr'});
        hdr.add_child(new St.Bin({
            style_class: 'sd-galaxy-call-badge',
            child: new St.Icon({icon_name: 'call-start-symbolic', icon_size: 20}),
        }));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        col.add_child(new St.Label({
            text: `Chamada no ${this._hub.state.s26.name}`,
            style_class: 'sd-galaxy-pop-sub',
        }));
        const whoLbl = new St.Label({
            text: sanitizeLabel(callerName || 'Número desconhecido', 64),
            style_class: 'sd-galaxy-pop-title',
        });
        whoLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(whoLbl);
        hdr.add_child(col);
        card.add_child(hdr);

        const acts = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        acts.layout_manager.homogeneous = true;

        const muteBtn = new St.Button({
            style_class: 'button sd-galaxy-pill sd-galaxy-call-mute',
            can_focus: true,
            x_expand: true,
            label: 'Silenciar chamada',
        });
        muteBtn.connect('clicked', () => this.muteCall());
        acts.add_child(muteBtn);

        const hideBtn = new St.Button({
            style_class: 'button sd-galaxy-pill',
            can_focus: true,
            x_expand: true,
            label: 'Ocultar',
        });
        hideBtn.connect('clicked', () => this._closeCallPopup());
        acts.add_child(hideBtn);

        card.add_child(acts);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._callPopup = card;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 360;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(115, Math.round(natH));
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 600;
        const y = mon ? Math.round(mon.y + (Main.panel?.height ?? 32) + 18) : 52;
        card.set_position(x, y);

        try {
            this._callBlur = new RoundedBlur(card, 22, {blurRadius: 28, brightness: 0.88});
            this._callBlur.layout(x, y, w, h);
        } catch (_e) {}

        card.set({opacity: 0, translation_y: -16});
        card.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._callCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._callPopup) return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeCallPopup();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._callTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 45, () => {
            this._callTimer = 0;
            this._closeCallPopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _closeCallPopup() {
        if (this._callTimer) {
            GLib.source_remove(this._callTimer);
            this._callTimer = 0;
        }
        if (this._callCapId) {
            try { global.stage.disconnect(this._callCapId); } catch (_e) {}
            this._callCapId = 0;
        }
        if (this._callBlur) {
            try { this._callBlur.destroy(); } catch (_e) {}
            this._callBlur = null;
        }
        if (this._callPopup) {
            try { Main.layoutManager.removeChrome(this._callPopup); } catch (_e) {}
            try { this._callPopup.destroy(); } catch (_e) {}
            this._callPopup = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this._qsSeq++;
        try { this._cancellable.cancel(); } catch (_e) {}
        this._closeQuickSharePopup();
        this._closeCallPopup();
        this._clearSftpWait();
        this._clearGsconnectSubs();
        this._detachActionGroup();

        if (this._refreshDebId) {
            GLib.source_remove(this._refreshDebId);
            this._refreshDebId = 0;
        }
        if (this._otpClearTimerId) {
            GLib.source_remove(this._otpClearTimerId);
            this._otpClearTimerId = 0;
            // Se um OTP ainda estava pendente de expiração no clipboard, limpa agora
            const pendingOtp = this._lastAutoOtp;
            if (pendingOtp) {
                try {
                    St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, cur) => {
                        if ((cur ?? '').trim() === pendingOtp) {
                            try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, ''); } catch (_e) {}
                        }
                    });
                } catch (_e) {}
            }
        }
        if (this._pullSyncTimerId) {
            GLib.source_remove(this._pullSyncTimerId);
            this._pullSyncTimerId = 0;
        }
        if (this._traySigId) {
            try { Main.messageTray?.disconnect(this._traySigId); } catch (_e) {}
            this._traySigId = 0;
        }
        for (const src of this._trackedSources) {
            try { src.disconnectObject(this); } catch (_e) {}
        }
        this._trackedSources.clear();

        // Desconecta TODAS as notificações rastreadas (incluindo chamadas — B9)
        for (const notif of this._trackedNotifs) {
            try { notif.disconnectObject(this); } catch (_e) {}
        }
        this._trackedNotifs.clear();

        if (this._taildropTimer) {
            GLib.source_remove(this._taildropTimer);
            this._taildropTimer = 0;
        }
        if (this._clipSigId) {
            try { global.display.get_selection().disconnect(this._clipSigId); } catch (_e) {}
            this._clipSigId = 0;
        }
        if (this._clipDebounceId) {
            GLib.source_remove(this._clipDebounceId);
            this._clipDebounceId = 0;
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}

        // Limpa resíduos sensíveis da memória
        this._lastAutoOtp = '';
        this._lastSyncedClip = '';
        if (this._hub?.state?.s26)
            this._hub.state.s26.recentNotifications = [];
        this._devices.clear();
        this._seenNotifKeys.clear();
    }
}
