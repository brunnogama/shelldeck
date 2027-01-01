// Motor central do Ecossistema Samsung Galaxy no ShellDeck:
// - Unifica estado do Notebook, Galaxy S26 Ultra (ADB/scrcpy + Home Assistant),
//   Galaxy Buds 4 Pro (BlueZ D-Bus + RFCOMM Samsung + Pop-up estilo One UI)
//   e Galaxy Watch (Home Assistant Saúde/Bateria + Proximidade BLE).
// - Gerencia automações de ecossistema (Modo Foco/Reunião -> DND no S26+Watch + ANC nos Buds).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {HaClient, loadConfig as loadHaConfig} from './casa/ha.js';
import {GalaxyBridge} from './galaxyBridge.js';
import {
    BUDS_ANC_MODES,
    V4L2_SETUP_CMD,
    detectBrand,
    dexSpecForPreset,
    friendlyDeviceModel,
    isValidMac,
} from './galaxyConfig.js';
import {GalaxyContinuity} from './galaxyContinuity.js';
import {publishGdmStatus} from './gdmStatusSync.js';

const VALID_SERIAL = /^[a-zA-Z0-9._:-]{1,128}$/;
const VALID_PKG = /^[a-zA-Z0-9_.-]{2,128}$/;
const VALID_DEV = /^\/dev\/video\d{1,3}$/;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

function runAsync(argv, timeoutMs = 10_000) {
    return new Promise(resolve => {
        let tid = 0;
        try {
            const p = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            if (timeoutMs > 0) {
                tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    tid = 0;
                    try { p.force_exit(); } catch (_e) {}
                    resolve({ok: false, out: '', err: 'timeout'});
                    return GLib.SOURCE_REMOVE;
                });
            }
            p.communicate_utf8_async(null, null, (proc, res) => {
                if (tid) {
                    GLib.source_remove(tid);
                    tid = 0;
                }
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    resolve({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    resolve({ok: false, out: '', err: e.message});
                }
            });
        } catch (e) {
            if (tid) GLib.source_remove(tid);
            resolve({ok: false, out: '', err: e.message});
        }
    });
}

function expandHome(p) {
    if (!p) return '';
    const t = p.trim();
    if (t === '~') return GLib.get_home_dir();
    if (t.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), t.slice(2)]);
    return t;
}

function parseNumber(val) {
    if (val === null || val === undefined) return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
}

function readSysFileAsync(path) {
    return new Promise(resolve => {
        try {
            const f = Gio.File.new_for_path(path);
            f.load_contents_async(null, (file, res) => {
                try {
                    const [, bytes] = file.load_contents_finish(res);
                    resolve(new TextDecoder().decode(bytes).trim());
                } catch (_e) {
                    resolve(null);
                }
            });
        } catch (_e) {
            resolve(null);
        }
    });
}

export class GalaxyHub {
    constructor(settings, extensionDir) {
        this._settings = settings;
        this._notifSettings = null;
        this._lastWatchDnd = null;
        this._dndSyncingFromWatch = false;
        this._pendingDndPushes = []; // [{val: boolean, ts: number}] aguardando eco do HA
        this._stableFinalDndPolls = 0;
        this._dir = extensionDir;
        this._ha = new HaClient();
        this._listeners = new Set();
        this._destroyed = false;

        this._procs = {dex: null, mirror: null, cam: null, audio: null, spen: null, apps: new Map()};
        this._pendingSlots = new Set();
        this._btSignalId = 0;
        this._pollId = 0;
        this._proxId = 0;
        this._findTimerId = 0;
        this._findBeepTimerId = 0;
        this._budsQueue = Promise.resolve();
        this._volMon = null;
        this._guide = null;
        this._guideBlur = null;
        this._guideCapId = 0;
        this._sessionDismissed = new Set();
        this._popup = null;
        this._popupBlur = null;
        this._popupTimer = 0;
        this._popupHover = false;
        this._popupCapId = 0;
        this._prevAncBeforeFocus = null;
        this._focusReasons = new Set();
        this._watchWasNear = false;
        this._watchAwaySince = 0;
        this._watchWarned = false;
        this._lastPopupAt = 0;
        this._btPrevBudsConnected = false;

        this.state = {
            notebook: {name: 'Notebook', battery: null, charging: false},
            s26: {
                name: 'Smartphone',
                brand: 'generic',
                connected: false,
                adbSerial: null,
                wifi: false,
                gsconnectAvailable: false,
                gsconnectConnected: false,
                gsconnectDeviceId: null,
                gsconnectName: null,
                sftpMounted: false,
                battery: null,
                charging: false,
                tempC: null,
                network: null,
                networkOffline: false,
                dnd: false,
                nextAlarm: null,
                dexRunning: false,
                mirrorRunning: false,
                camRunning: false,
                audioRunning: false,
                multiControlRunning: false,
                haPrefix: null,
                haNotify: null,
                recentPhotos: [],
                recentApps: [],
                recentNotifications: [],
                incomingCall: null,
                gallerySyncing: false,
                galleryLastSync: null,
                galleryCount: 0,
                syncthingOnline: false,
                clipboardAutoSync: settings.get_boolean('galaxy-clipboard-autosync'),
            },
            buds: {
                name: 'Fones Buds',
                brand: 'generic',
                mac: null,
                connected: false,
                battery: null,
                batteryL: null,
                batteryR: null,
                batteryCase: null,
                ancMode: settings.get_string('galaxy-buds-anc-mode') || 'anc',
                ambientLevel: settings.get_int('galaxy-buds-ambient-level') || 2,
                voiceDetect: settings.get_boolean('galaxy-buds-voice-detect'),
                eq: settings.get_string('galaxy-buds-eq') || 'normal',
                gaming: settings.get_boolean('galaxy-buds-gaming'),
                lockTouch: settings.get_boolean('galaxy-buds-lock-touch'),
                rfcommSupported: false,
                needsPbpctrl: false,
                finding: null,
            },
            watch: {
                name: 'Smartwatch',
                brand: 'generic',
                mac: null,
                connected: false,
                rssi: null,
                battery: null,
                charging: false,
                steps: null,
                stepGoal: settings.get_int('galaxy-watch-step-goal') || 8000,
                heartRate: null,
                sleepScore: null,
                energyScore: null,
                nextAlarm: null,
                dnd: false,
                dndSensorAvailable: false,
                haPrefix: null,
                haConnected: false,
                haNotify: null,
                proximityArmed: false,
            },
            focusActive: false,
            haConfigured: this._ha.configured,
            btDevices: [],
        };

        this._bridge = new GalaxyBridge(settings, this);
        this._continuity = new GalaxyContinuity(settings, this);
    }

    getGalleryDir() {
        return expandHome(this._settings.get_string('galaxy-s26-gallery-dir') || '~/Imagens/Fotos');
    }

    getEcosystemBrand() {
        const brands = [this.state.s26.brand, this.state.buds.brand, this.state.watch.brand]
            .filter(b => b && b !== 'generic');
        if (!brands.length) return 'generic';
        if (brands.includes('pixel') && !brands.includes('samsung')) return 'pixel';
        if (brands.includes('samsung') && !brands.includes('pixel')) return 'samsung';
        return this.state.s26.brand !== 'generic' ? this.state.s26.brand : brands[0];
    }

    getEcosystemTitle() {
        const b = this.getEcosystemBrand();
        if (b === 'pixel') return 'Ecossistema Pixel';
        if (b === 'samsung') return 'Ecossistema Galaxy';
        return 'Ecossistema Mobile';
    }

    getPhoneShortName() {
        const n = this.state.s26.name || '';
        if (/pixel/i.test(n)) return 'Pixel';
        if (/s26/i.test(n)) return 'S26';
        if (/galaxy/i.test(n)) return 'Galaxy';
        if (n && n !== 'Smartphone') return n.split(/\s+/)[0].slice(0, 10);
        return 'Celular';
    }

    isPixel() {
        return this.state.s26.brand === 'pixel' || this.getEcosystemBrand() === 'pixel';
    }

    setLocked(locked) {
        if (locked) {
            this._closeBudsPopup();
            this._closeOnboardingGuide();
        }
        try { this._bridge?.setLocked?.(locked); } catch (_e) {}
        try { this._continuity?.setLocked?.(locked); } catch (_e) {}
    }

    enable() {
        this._destroyed = false;
        this._setupBluezMonitor();
        this._setupUsbMonitor();
        this._bridge.enable();
        this._continuity.enable();
        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            this._notifSettings.connectObject('changed::show-banners', () => this._onGnomeDndChanged(), this);
        } catch (_e) {
            this._notifSettings = null;
        }
        this._settings.connectObject(
            'changed::galaxy-buds-mac', () => this._refreshBluez(),
            'changed::galaxy-watch-mac', () => {
                this._watchWasNear = false;
                this._watchAwaySince = 0;
                this._refreshBluez();
            },
            'changed::galaxy-watch-step-goal', () => {
                this.state.watch.stepGoal = this._settings.get_int('galaxy-watch-step-goal') || 8000;
                this._emit();
            },
            'changed::galaxy-s26-gallery-dir', () => this.scanLocalGallery(12, true),
            'changed::galaxy-ha-auto', () => this._refreshHa(),
            'changed::galaxy-ha-phone-prefix', () => this._refreshHa(),
            'changed::galaxy-ha-watch-prefix', () => this._refreshHa(),
            'changed::galaxy-watch-proximity-lock', () => this._syncProximityTimer(),
            'changed::galaxy-watch-sync-dnd', () => this._emit(),
            this
        );

        this.refresh();
        this._syncProximityTimer();

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 40, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this.refresh({quiet: true});
            return GLib.SOURCE_CONTINUE;
        });
    }

    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    _emit() {
        if (this._destroyed) return;
        const phone = Number.isFinite(this.state.s26?.battery) ? Math.round(this.state.s26.battery) : null;
        const buds = Number.isFinite(this.state.buds?.battery) ? Math.round(this.state.buds.battery) : null;
        const watch = Number.isFinite(this.state.watch?.battery) ? Math.round(this.state.watch.battery) : null;
        const gSig = `${phone}|${buds}|${watch}`;
        if (gSig !== this._lastGdmGalaxySig && (phone !== null || buds !== null || watch !== null)) {
            this._lastGdmGalaxySig = gSig;
            if (this._settings?.get_boolean('gdm-show-galaxy') !== false)
                publishGdmStatus({galaxy: {phone, buds, watch, ts: Date.now()}});
        }
        for (const fn of [...this._listeners]) {
            try { fn(this.state); } catch (e) { console.error(`[meny] galaxy listener: ${e.message}`); }
        }
    }

    async refresh({quiet = false} = {}) {
        if (this._destroyed) return;
        this.state.haConfigured = this._ha.configured;
        await Promise.allSettled([
            this._refreshNotebookBattery(),
            this._refreshBluez(),
            this._refreshAdb(),
            this._refreshHa(),
            this._bridge.refreshDevices(),
            this.scanLocalGallery(12),
            this._continuity.refreshRecentApps(!quiet),
        ]);
        this._continuity.checkSyncthingLocal(false);
        if (!quiet && this.state.buds.connected && this.state.buds.mac)
            this._queryBudsRfcommStatus().catch(() => {});
        this._emit();
    }

    // ── Notebook Battery ─────────────────────────────────────────────────
    async _refreshNotebookBattery() {
        try {
            const base = '/sys/class/power_supply';
            for (const bat of ['BAT0', 'BAT1', 'BATT']) {
                const capStr = await readSysFileAsync(`${base}/${bat}/capacity`);
                if (capStr !== null) {
                    const cap = parseNumber(capStr);
                    const status = (await readSysFileAsync(`${base}/${bat}/status`)) ?? '';
                    this.state.notebook.battery = cap !== null ? Math.max(0, Math.min(100, Math.round(cap))) : null;
                    this.state.notebook.charging = /charging|full/i.test(status);
                    return;
                }
            }
        } catch (_e) {}
    }

    // ── BlueZ D-Bus (Buds 4 Pro + Galaxy Watch) ──────────────────────────
    _setupBluezMonitor() {
        try {
            this._btSignalId = Gio.DBus.system.signal_subscribe(
                'org.bluez',
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                null,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, path, _iface, _sig, params) => {
                    if (this._destroyed) return;
                    try {
                        const [ifaceName, changed] = params.deep_unpack();
                        if (ifaceName === 'org.bluez.Device1' || ifaceName === 'org.bluez.Battery1') {
                            const hasConn = Object.prototype.hasOwnProperty.call(changed, 'Connected');
                            const hasBat = Object.prototype.hasOwnProperty.call(changed, 'Percentage');
                            if (hasConn || hasBat)
                                this._refreshBluez({triggerPopup: hasConn});
                        }
                    } catch (_e) {}
                }
            );
        } catch (e) {
            console.error(`[meny] galaxy bluez subscribe: ${e.message}`);
        }
    }

    _refreshBluez({triggerPopup = false} = {}) {
        return new Promise(resolve => {
            try {
                Gio.DBus.system.call(
                    'org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects',
                    null, null, Gio.DBusCallFlags.NONE, 4000, null, (conn, res) => {
                        try {
                            const reply = conn.call_finish(res);
                            const [objs] = reply.deep_unpack();
                            if (this._destroyed) {
                                resolve();
                                return;
                            }
                            const devices = [];
                            for (const [, ifaces] of Object.entries(objs)) {
                                const dev = ifaces['org.bluez.Device1'];
                                if (!dev) continue;
                                const mac = dev.Address?.deep_unpack?.() ?? '';
                                if (!isValidMac(mac)) continue;
                                const name = dev.Alias?.deep_unpack?.() ?? dev.Name?.deep_unpack?.() ?? mac;
                                const connected = Boolean(dev.Connected?.deep_unpack?.());
                                const paired = Boolean(dev.Paired?.deep_unpack?.());
                                const rssi = dev.RSSI?.deep_unpack?.() ?? null;
                                const icon = dev.Icon?.deep_unpack?.() ?? '';
                                const bat = ifaces['org.bluez.Battery1']?.Percentage?.deep_unpack?.() ?? null;
                                if (paired || connected)
                                    devices.push({mac: mac.toUpperCase(), name, connected, rssi, icon, battery: bat});
                            }
                            this.state.btDevices = devices;

                            // 1) Resolve Fones Buds (Pixel Buds / Galaxy Buds ou MAC escolhido nas Preferências)
                            const cfgBudsMac = (this._settings.get_string('galaxy-buds-mac') || '').trim().toUpperCase();
                            const autoBuds = devices.find(d => /pixel\s*buds|galaxy\s*buds/i.test(d.name));
                            if (autoBuds && !cfgBudsMac)
                                this._settings.set_string('galaxy-buds-mac', autoBuds.mac);
                            const budsDev = cfgBudsMac
                                ? devices.find(d => d.mac === cfgBudsMac)
                                : autoBuds ?? devices.find(d => /\bbuds\b/i.test(d.name));

                            // Detecta 1ª conexão de smartphone (Pixel / Galaxy) ou Buds via Bluetooth
                            const phoneBt = devices.find(d => /pixel\s*\d|pixel\s*fold|galaxy\s*s26|s26\s*ultra|sm[-_]?s948/i.test(d.name));
                            if (phoneBt) {
                                if (!this.state.s26.adbSerial && !this.state.s26.gsconnectConnected && this.state.s26.name === 'Smartphone') {
                                    this.state.s26.name = friendlyDeviceModel(phoneBt.name, 'phone');
                                    this.state.s26.brand = detectBrand(phoneBt.name);
                                }
                                this._maybeOnboard('s26', friendlyDeviceModel(phoneBt.name, 'phone'));
                            }
                            if (autoBuds)
                                this._maybeOnboard('buds', friendlyDeviceModel(autoBuds.name, 'buds'));

                            const prevConn = this._btPrevBudsConnected;
                            if (budsDev) {
                                this.state.buds.mac = budsDev.mac;
                                this.state.buds.name = friendlyDeviceModel(budsDev.name, 'buds');
                                this.state.buds.brand = detectBrand(budsDev.name);
                                this.state.buds.connected = budsDev.connected;
                                if (budsDev.battery !== null)
                                    this.state.buds.battery = budsDev.battery;
                                if (!budsDev.connected) {
                                    this.state.buds.batteryL = null;
                                    this.state.buds.batteryR = null;
                                    this.state.buds.batteryCase = null;
                                }
                            } else {
                                this.state.buds.mac = cfgBudsMac || null;
                                this.state.buds.connected = false;
                            }
                            this._btPrevBudsConnected = this.state.buds.connected;

                            if (triggerPopup && !prevConn && this.state.buds.connected) {
                                this._queryBudsRfcommStatus().finally(() => {
                                    if (!this._destroyed)
                                        this._emit();
                                });
                            }

                            // 2) Resolve Smartwatch (Pixel Watch / Galaxy Watch)
                            const cfgWatchMac = (this._settings.get_string('galaxy-watch-mac') || '').trim().toUpperCase();
                            const autoWatch = devices.find(d => /pixel\s*watch|galaxy\s*watch/i.test(d.name));
                            if (autoWatch && !cfgWatchMac)
                                this._settings.set_string('galaxy-watch-mac', autoWatch.mac);
                            const watchDev = cfgWatchMac
                                ? devices.find(d => d.mac === cfgWatchMac)
                                : autoWatch;
                            if (autoWatch)
                                this._maybeOnboard('watch', friendlyDeviceModel(autoWatch.name, 'watch'));
                            if (watchDev) {
                                this.state.watch.mac = watchDev.mac;
                                this.state.watch.name = friendlyDeviceModel(watchDev.name, 'watch');
                                this.state.watch.brand = detectBrand(watchDev.name);
                                this.state.watch.connected = watchDev.connected;
                                this.state.watch.rssi = watchDev.rssi;
                                if (watchDev.battery !== null && this.state.watch.battery === null)
                                    this.state.watch.battery = watchDev.battery;
                            } else {
                                this.state.watch.mac = cfgWatchMac || null;
                                this.state.watch.connected = false;
                                this.state.watch.rssi = null;
                            }

                            this._emit();
                        } catch (_e) {}
                        resolve();
                    }
                );
            } catch (_e) {
                resolve();
            }
        });
    }

    // ── ADB (Depuração USB & Wi-Fi TLS mDNS) ────────────────────────────
    async _tryAdbMdnsAutoConnect(force = false) {
        const now = Date.now();
        if (!force && now - (this._lastMdnsTryAt || 0) < 20_000)
            return false;
        this._lastMdnsTryAt = now;
        const mdns = await runAsync(['adb', 'mdns', 'services'], 3000);
        if (this._destroyed || !mdns.ok || !mdns.out)
            return false;
        const prefSerial = (this._settings.get_string('galaxy-s26-serial') || '').trim();
        // Se prefSerial for IP:porta, filtra apenas pelo IP (a porta TLS muda a cada reconexão Wi-Fi)
        const prefFilter = /^((?:\d{1,3}\.){3}\d{1,3}):\d{2,5}$/.test(prefSerial)
            ? prefSerial.split(':')[0]
            : prefSerial;
        const endpoints = [];
        for (const line of mdns.out.split('\n')) {
            // Apenas _adb-tls-connect._tcp (Depuração Wi-Fi autenticada por TLS no Android 11+)
            if (!line.includes('_adb-tls-connect._tcp'))
                continue;
            const m = line.match(/\b((?:\d{1,3}\.){3}\d{1,3}:\d{2,5})\b/);
            if (!m) continue;
            // Se houver serial/IP preferido nas preferências, filtra pelo serviço/endpoint correspondente
            if (prefFilter && !line.includes(prefFilter))
                continue;
            if (!endpoints.includes(m[1]))
                endpoints.push(m[1]);
        }
        if (!endpoints.length)
            return false;
        let connectedAny = false;
        for (const ep of endpoints.slice(0, 3)) {
            if (this._destroyed) return false;
            const c = await runAsync(['adb', 'connect', ep], 3000);
            if (c.ok && /connected to/i.test(c.out))
                connectedAny = true;
        }
        return connectedAny;
    }

    _parseAdbDevices(out) {
        const found = [];
        let pendingState = null;
        for (const line of (out || '').split('\n')) {
            const t = line.trim();
            if (!t || t.startsWith('*') || t.startsWith('List of devices'))
                continue;
            const parts = t.split(/\s+/);
            const serial = parts[0];
            const st = parts[1];
            if (!serial || !VALID_SERIAL.test(serial))
                continue;
            if (st === 'unauthorized' || st === 'offline') {
                if (!pendingState)
                    pendingState = st;
                continue;
            }
            if (st !== 'device')
                continue;
            const m = t.match(/\bmodel:(\S+)/);
            const model = m ? m[1].replace(/_/g, ' ') : serial;
            const wifi = serial.includes(':') || serial.includes('_adb-tls-connect');
            found.push({serial, model, wifi});
        }
        this._adbPendingState = found.length ? null : pendingState;
        return found;
    }

    async _refreshAdb({forceMdns = false} = {}) {
        const prevSerial = this.state.s26.adbSerial;
        let res = await runAsync(['adb', 'devices', '-l'], 6000);
        if (this._destroyed) return;
        if (!res.ok) {
            console.error(`[meny] galaxy adb devices: ${res.err || 'falhou'}`);
            res = await runAsync(['/usr/bin/adb', 'devices', '-l'], 6000);
            if (this._destroyed) return;
        }
        if (!res.ok) {
            this.state.s26.adbSerial = null;
            this.state.s26.wifi = false;
            this.state.s26.connected = Boolean(this.state.s26.gsconnectConnected || (this.state.s26.haPrefix && this.state.s26.battery !== null));
            return;
        }

        const prefSerial = (this._settings.get_string('galaxy-s26-serial') || '').trim();
        let found = this._parseAdbDevices(res.out);

        // Se o dispositivo apareceu como "offline", tenta reconectar automaticamente uma vez
        if (!found.length && this._adbPendingState === 'offline') {
            await runAsync(['adb', 'reconnect', 'offline'], 3000);
            if (this._destroyed) return;
            res = await runAsync(['adb', 'devices', '-l'], 5000);
            if (this._destroyed) return;
            if (res.ok)
                found = this._parseAdbDevices(res.out);
        }

        // Se não há dispositivo conectado, tenta auto-reconectar via Depuração Wi-Fi (mDNS TLS)
        if (!found.length && !Main.sessionMode.isLocked) {
            const reconnected = await this._tryAdbMdnsAutoConnect(forceMdns);
            if (this._destroyed) return;
            if (reconnected) {
                // Handshake TLS da Depuração Wi-Fi pode levar ~300-900 ms para sair de "offline" -> "device"
                for (let attempt = 0; attempt < 4 && !found.length; attempt++) {
                    if (attempt > 0) {
                        await new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
                            r();
                            return GLib.SOURCE_REMOVE;
                        }));
                        if (this._destroyed) return;
                    }
                    res = await runAsync(['adb', 'devices', '-l'], 4000);
                    if (this._destroyed) return;
                    if (res.ok)
                        found = this._parseAdbDevices(res.out);
                }
            }
        }

        const dev = (prefSerial ? found.find(d => d.serial === prefSerial) : null)
            ?? found.find(d => /pixel|komodo|caiman|tokay|comet|shiba|husky|akita|s948|s26|samsung|sm_/i.test(d.model))
            ?? found[0]
            ?? null;

        if (!dev) {
            this.state.s26.adbSerial = null;
            this.state.s26.wifi = false;
            this.state.s26.connected = Boolean(this.state.s26.gsconnectConnected || (this.state.s26.haPrefix && this.state.s26.battery !== null));
            return;
        }

        this.state.s26.adbSerial = dev.serial;
        this.state.s26.wifi = dev.wifi;
        this.state.s26.connected = true;
        if (dev.model && dev.model !== dev.serial) {
            this.state.s26.name = friendlyDeviceModel(dev.model, 'phone');
            this.state.s26.brand = detectBrand(dev.model);
        }
        if (/pixel|komodo|caiman|tokay|comet|shiba|husky|akita|s948|s26|samsung|sm_/i.test(dev.model))
            this._maybeOnboard('s26', this.state.s26.name);

        // Acabou de conectar via ADB: sincroniza todas as fotos novas em silêncio (só notifica se houver novas)
        if (!prevSerial && !Main.sessionMode.isLocked) {
            if (this._settings.get_boolean('galaxy-gallery-autosync'))
                this._continuity.syncGalleryIncremental({quiet: true, maxPerRun: 0}).catch(() => {});
            this._continuity.refreshRecentApps(true).catch(() => {});
        }

        const batRes = await runAsync(['adb', '-s', dev.serial, 'shell', 'dumpsys', 'battery'], 3000);
        if (this._destroyed || !batRes.ok) return;
        const lvl = batRes.out.match(/level:\s*(\d+)/);
        const temp = batRes.out.match(/temperature:\s*(\d+)/);
        const ac = /AC powered:\s*true|USB powered:\s*true|Wireless powered:\s*true/i.test(batRes.out);
        if (lvl) this.state.s26.battery = Math.max(0, Math.min(100, Number(lvl[1])));
        if (temp) this.state.s26.tempC = Math.round(Number(temp[1]) / 10);
        this.state.s26.charging = ac;
    }

    _clearWatchHa({keepNotify = false} = {}) {
        this.state.watch.haConnected = false;
        if (!keepNotify) {
            this.state.watch.haPrefix = null;
            this.state.watch.haNotify = null;
        }
        this.state.watch.dnd = false;
        this.state.watch.dndSensorAvailable = false;
        this.state.watch.steps = null;
        this.state.watch.heartRate = null;
        this.state.watch.sleepScore = null;
        this.state.watch.energyScore = null;
        this.state.watch.nextAlarm = null;
        this._lastWatchDnd = null;
        this._pendingDndPushes = [];
        this._stableFinalDndPolls = 0;
        if (!this.state.watch.connected) {
            this.state.watch.battery = null;
            this.state.watch.charging = false;
        }
    }

    // ── Home Assistant Companion (S26 Ultra + Galaxy Watch) ──────────────
    async _refreshHa() {
        const cfg = loadHaConfig();
        this.state.haConfigured = !!cfg;
        if (!cfg || !this._settings.get_boolean('galaxy-ha-auto')) {
            this.state.watch.haPrefix = null;
            this._clearWatchHa();
            return;
        }
        try {
            const entities = await this._ha.states(cfg);
            if (this._destroyed) return;

            const byId = new Map(entities.map(e => [e.id, e]));
            const sensors = entities.filter(e => e.domain === 'sensor' && !e.unavailable);

            const findDevicePrefix = (userPrefix, preferredRe, fallbackRe, excludePrefix = null) => {
                const clean = (userPrefix || '').trim().toLowerCase().replace(/^sensor\./, '').replace(/_battery_level$/, '');
                if (clean) return clean;
                const batSensors = sensors.filter(s => s.id.endsWith('_battery_level'));
                const pick = batSensors.find(s => preferredRe.test(s.id) && (!excludePrefix || !s.id.includes(excludePrefix)))
                    ?? (fallbackRe ? batSensors.find(s => fallbackRe.test(s.id) && (!excludePrefix || !s.id.includes(excludePrefix))) : null);
                return pick ? pick.id.slice('sensor.'.length, -'_battery_level'.length) : null;
            };

            const watchPrefix = findDevicePrefix(
                this._settings.get_string('galaxy-ha-watch-prefix'),
                /pixel_watch|galaxy_watch|watch_?\d|watch_ultra|sm_[rl]\d/i,
                /watch/i
            );
            const phonePrefix = findDevicePrefix(
                this._settings.get_string('galaxy-ha-phone-prefix'),
                /pixel_?\d|pixel_|komodo|caiman|tokay|s26|sm_s948|galaxy_s/i,
                /pixel|galaxy|samsung|phone|celular/i,
                watchPrefix
            );

            if (phonePrefix) {
                this.state.s26.haPrefix = phonePrefix;
                if (!this.state.s26.adbSerial && !this.state.s26.gsconnectConnected && this.state.s26.name === 'Smartphone') {
                    this.state.s26.name = friendlyDeviceModel(phonePrefix, 'phone');
                    this.state.s26.brand = detectBrand(phonePrefix);
                }
                this.state.s26.haNotify = (this._settings.get_string('galaxy-ha-notify-service') || '').trim()
                    || `mobile_app_${phonePrefix}`;
                const sBat = byId.get(`sensor.${phonePrefix}_battery_level`);
                const sState = byId.get(`sensor.${phonePrefix}_battery_state`);
                const sWifi = byId.get(`sensor.${phonePrefix}_wifi_connection`);
                const sDnd = byId.get(`sensor.${phonePrefix}_do_not_disturb_sensor`)
                    ?? byId.get(`binary_sensor.${phonePrefix}_do_not_disturb_sensor`);
                const sAlarm = byId.get(`sensor.${phonePrefix}_next_alarm`);
                const sTemp = byId.get(`sensor.${phonePrefix}_battery_temperature`);

                if (sBat && !sBat.unavailable && !this.state.s26.adbSerial) {
                    const b = parseNumber(sBat.state);
                    if (b !== null) this.state.s26.battery = Math.round(b);
                }
                if (sState && !sState.unavailable && !this.state.s26.adbSerial)
                    this.state.s26.charging = /charging|full/i.test(sState.state);
                if (sTemp && !sTemp.unavailable && this.state.s26.tempC === null) {
                    const tc = parseNumber(sTemp.state);
                    if (tc !== null) this.state.s26.tempC = Math.round(tc);
                }
                if (sWifi && !sWifi.unavailable && !/^<not connected>|unknown$/i.test(sWifi.state))
                    this.state.s26.network = sWifi.state;
                if (sDnd && !sDnd.unavailable)
                    this.state.s26.dnd = sDnd.state !== 'off' && sDnd.state !== 'false';
                if (sAlarm && !sAlarm.unavailable && sAlarm.state !== 'unavailable')
                    this.state.s26.nextAlarm = this._formatAlarm(sAlarm.state);
                if (this.state.s26.battery !== null)
                    this.state.s26.connected = true;
                if (/pixel|s26|sm_s948|galaxy_s/i.test(phonePrefix))
                    this._maybeOnboard('s26', this.state.s26.name || friendlyDeviceModel(phonePrefix, 'phone'));
            }

            if (watchPrefix) {
                const prefixKey = `sensor.${watchPrefix}_`;
                const watchSensors = sensors.filter(s => s.id.startsWith(prefixKey));
                if (!watchSensors.length) {
                    this.state.watch.haPrefix = null;
                    this._clearWatchHa();
                } else {
                    this.state.watch.haPrefix = watchPrefix;
                    this.state.watch.haConnected = true;
                    if (this.state.watch.name === 'Smartwatch') {
                        this.state.watch.name = friendlyDeviceModel(watchPrefix, 'watch');
                        this.state.watch.brand = detectBrand(watchPrefix);
                    }
                    this.state.watch.haNotify = (this._settings.get_string('galaxy-ha-watch-notify-service') || '').trim()
                        || `mobile_app_${watchPrefix}`;
                    const wBat = byId.get(`sensor.${watchPrefix}_battery_level`);
                    const wState = byId.get(`sensor.${watchPrefix}_battery_state`);
                    const wSteps = byId.get(`sensor.${watchPrefix}_steps_sensor`)
                        ?? byId.get(`sensor.${watchPrefix}_daily_steps`)
                        ?? byId.get(`sensor.${watchPrefix}_steps`)
                        ?? watchSensors.find(s => /step|passo/i.test(s.id.slice(prefixKey.length)));
                    const wHr = byId.get(`sensor.${watchPrefix}_heart_rate`)
                        ?? watchSensors.find(s => /heart_rate|bpm|batimento|frequencia_cardiaca/i.test(s.id.slice(prefixKey.length)));
                    const wSleep = watchSensors.find(s => /sleep_score|sleep|sono/i.test(s.id.slice(prefixKey.length)));
                    const wEnergy = watchSensors.find(s => /energy_score|energy|energia/i.test(s.id.slice(prefixKey.length)));
                    const wDnd = byId.get(`sensor.${watchPrefix}_do_not_disturb_sensor`)
                        ?? byId.get(`binary_sensor.${watchPrefix}_do_not_disturb_sensor`)
                        ?? watchSensors.find(s => /do_not_disturb|dnd/i.test(s.id.slice(prefixKey.length)));
                    const phoneDndFallback = phonePrefix
                        ? (byId.get(`sensor.${phonePrefix}_do_not_disturb_sensor`)
                            ?? byId.get(`binary_sensor.${phonePrefix}_do_not_disturb_sensor`))
                        : null;
                    const wAlarm = byId.get(`sensor.${watchPrefix}_next_alarm`);

                    if (wBat && !wBat.unavailable) {
                        const b = parseNumber(wBat.state);
                        if (b !== null) this.state.watch.battery = Math.round(b);
                    } else if (!this.state.watch.connected) {
                        this.state.watch.battery = null;
                    }
                    if (wState && !wState.unavailable)
                        this.state.watch.charging = /charging|full/i.test(wState.state);
                    else if (!this.state.watch.connected)
                        this.state.watch.charging = false;

                    const st = (wSteps && !wSteps.unavailable) ? parseNumber(wSteps.state) : null;
                    this.state.watch.steps = st !== null ? Math.round(st) : null;

                    const hr = (wHr && !wHr.unavailable) ? parseNumber(wHr.state) : null;
                    this.state.watch.heartRate = (hr !== null && hr > 20) ? Math.round(hr) : null;

                    const sl = (wSleep && !wSleep.unavailable) ? parseNumber(wSleep.state) : null;
                    this.state.watch.sleepScore = sl !== null ? Math.round(sl) : null;

                    const en = (wEnergy && !wEnergy.unavailable) ? parseNumber(wEnergy.state) : null;
                    this.state.watch.energyScore = en !== null ? Math.round(en) : null;

                    const dndEntity = (wDnd && !wDnd.unavailable && !/^unknown$/i.test(wDnd.state))
                        ? wDnd
                        : ((phoneDndFallback && !phoneDndFallback.unavailable && !/^unknown$/i.test(phoneDndFallback.state))
                            ? phoneDndFallback
                            : null);
                    this.state.watch.dndSensorAvailable = Boolean(dndEntity);
                    if (dndEntity)
                        this._reconcileWatchDnd(!/^(off|false|0|disabled)$/i.test(String(dndEntity.state).trim()));

                    this.state.watch.nextAlarm = (wAlarm && !wAlarm.unavailable && wAlarm.state !== 'unavailable')
                        ? this._formatAlarm(wAlarm.state)
                        : null;
                    if (/pixel_watch|galaxy_watch|watch_ultra|sm_[rl]\d/i.test(watchPrefix))
                        this._maybeOnboard('watch', this.state.watch.name || friendlyDeviceModel(watchPrefix, 'watch'));
                }
            } else {
                this.state.watch.haPrefix = null;
                this._clearWatchHa();
            }
        } catch (_e) {
            // Falha transitória de rede/HA: limpa dados exibidos, mas preserva haNotify
            this._clearWatchHa({keepNotify: true});
        }
    }

    _formatAlarm(raw) {
        try {
            const d = new Date(raw);
            if (!Number.isFinite(d.getTime())) return null;
            return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        } catch (_e) {
            return null;
        }
    }

    // ── Ações do Smartphone (Pixel / Galaxy / Android) ───────────────────
    async _requireAdbSerialAsync({notify = true} = {}) {
        let s = this.state.s26.adbSerial;
        if (!s || !VALID_SERIAL.test(s)) {
            await this._refreshAdb({forceMdns: true});
            if (this._destroyed) return null;
            this._emit();
            s = this.state.s26.adbSerial || (this._settings.get_string('galaxy-s26-serial') || '').trim();
        }
        if (!s || !VALID_SERIAL.test(s)) {
            if (notify) {
                const devName = this.state.s26.name || 'Smartphone';
                if (this._adbPendingState === 'unauthorized') {
                    Main.notify(devName, `Desbloqueie o ${devName} e toque em "Permitir depuração USB" na tela.`);
                } else {
                    Main.notify(devName, `Conecte ${devName} por USB ou Depuração Wi-Fi (ADB) para esta ação.`);
                }
            }
            return null;
        }
        return s;
    }

    _newScrcpySubprocess(argv, flags) {
        const launcher = new Gio.SubprocessLauncher({flags});
        // Evita barra de título branca do libdecor/SDL3 no Wayland usando decoração nativa escura do GNOME
        launcher.setenv('SDL_VIDEODRIVER', 'x11', true);
        return launcher.spawnv(argv);
    }

    _spawnTracked(slot, argv, title, onExitExtra = null) {
        if (this._procs[slot]) {
            try { this._procs[slot].send_signal(15); } catch (_e) {
                try { this._procs[slot].force_exit(); } catch (_e2) {}
            }
            this._procs[slot] = null;
            this._syncProcFlags();
            this._emit();
            return false;
        }
        try {
            const proc = argv[0] === 'scrcpy'
                ? this._newScrcpySubprocess(argv, Gio.SubprocessFlags.STDERR_PIPE)
                : Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_PIPE);
            this._procs[slot] = proc;
            this._syncProcFlags();
            this._emit();
            proc.communicate_utf8_async(null, null, (p, res) => {
                let err = '';
                try { [, , err] = p.communicate_utf8_finish(res); } catch (_e) {}
                if (this._procs[slot] === p)
                    this._procs[slot] = null;
                this._syncProcFlags();
                onExitExtra?.(p.get_successful(), err);
                this._emit();
            });
            return true;
        } catch (e) {
            Main.notify(this.state.s26.name || 'Smartphone', `Erro ao abrir ${title}: ${e.message}`);
            return false;
        }
    }

    _syncProcFlags() {
        this.state.s26.dexRunning = !!this._procs.dex;
        this.state.s26.mirrorRunning = !!this._procs.mirror;
        this.state.s26.camRunning = !!this._procs.cam;
        this.state.s26.audioRunning = !!this._procs.audio;
    }

    async launchMirror() {
        if (this._procs.mirror) {
            this._spawnTracked('mirror', [], 'Espelhar tela');
            return;
        }
        if (this._pendingSlots.has('mirror')) return;
        this._pendingSlots.add('mirror');
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.mirror) return;
            const devName = this.state.s26.name || 'Smartphone';
            const argv = ['scrcpy', '-s', serial, '--stay-awake', `--window-title=${devName} · Espelho`];
            if (this._settings.get_boolean('galaxy-s26-screen-off'))
                argv.push('-S');
            this._spawnTracked('mirror', argv, 'Espelhar tela', (ok, err) => {
                if (!ok && err && !/killed|terminated/i.test(err))
                    Main.notify(devName, `Espelhamento encerrado: ${err.trim().slice(0, 140)}`);
            });
        } finally {
            this._pendingSlots.delete('mirror');
        }
    }

    async launchDex(presetOverride = null) {
        if (this._procs.dex) {
            const modeTitle = this.state.s26.brand === 'samsung' ? 'Modo DeX' : 'Modo Desktop';
            this._spawnTracked('dex', [], modeTitle);
            return;
        }
        if (this._pendingSlots.has('dex')) return;
        this._pendingSlots.add('dex');
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.dex) return;
            const devName = this.state.s26.name || 'Smartphone';
            const modeTitle = this.state.s26.brand === 'samsung' ? 'Modo DeX' : 'Modo Desktop';
            const preset = presetOverride || this._settings.get_string('galaxy-s26-dex-preset') || 'uw';
            const spec = dexSpecForPreset(preset);
            const argv = ['scrcpy', '-s', serial, `--new-display=${spec}`, `--window-title=${devName} · ${modeTitle}`];
            if (this._settings.get_boolean('galaxy-s26-screen-off'))
                argv.push('-S');
            this._spawnTracked('dex', argv, modeTitle, (ok, err) => {
                if (!ok && err && !/killed|terminated/i.test(err))
                    Main.notify(devName, `${modeTitle} encerrado: ${err.trim().slice(0, 140)}`);
            });
        } finally {
            this._pendingSlots.delete('dex');
        }
    }

    async launchApp(pkg, label = 'App') {
        if (!VALID_PKG.test(pkg)) return;
        const existing = this._procs.apps.get(pkg);
        if (existing) {
            try { existing.send_signal(15); } catch (_e) {
                try { existing.force_exit(); } catch (_e2) {}
            }
            this._procs.apps.delete(pkg);
            return;
        }
        const key = `app:${pkg}`;
        if (this._pendingSlots.has(key)) return;
        this._pendingSlots.add(key);
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.apps.has(pkg)) return;
            const devName = this.state.s26.name || 'Smartphone';
            const argv = [
                'scrcpy', '-s', serial,
                '--new-display=1080x1920/320',
                `--start-app=+${pkg}`,
                `--window-title=${label} · ${devName}`,
            ];
            if (this._settings.get_boolean('galaxy-s26-screen-off'))
                argv.push('-S');
            try {
                const p = this._newScrcpySubprocess(
                    argv,
                    Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
                );
                this._procs.apps.set(pkg, p);
                p.wait_async(null, () => {
                    if (this._procs.apps.get(pkg) === p)
                        this._procs.apps.delete(pkg);
                });
            } catch (e) {
                Main.notify(devName, `Não foi possível abrir ${label}: ${e.message}`);
            }
        } finally {
            this._pendingSlots.delete(key);
        }
    }

    async launchSPenPad() {
        if (this.state.s26.brand === 'pixel') {
            await this.launchPixelKeep();
            return;
        }
        if (this._procs.spen) {
            this._spawnTracked('spen', [], 'S Pen');
            return;
        }
        if (this._pendingSlots.has('spen')) return;
        this._pendingSlots.add('spen');
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.spen) return;
            const devName = this.state.s26.name || 'Galaxy';
            const argv = [
                'scrcpy', '-s', serial,
                '--new-display=1920x1080/240',
                '--start-app=+com.samsung.android.app.notes',
                `--window-title=S Pen · Samsung Notes (${devName})`,
            ];
            this._spawnTracked('spen', argv, 'S Pen / Samsung Notes');
        } finally {
            this._pendingSlots.delete('spen');
        }
    }

    async launchPixelKeep() {
        const serial = await this._requireAdbSerialAsync({notify: false});
        if (serial && !this._destroyed) {
            await this.launchApp('com.google.android.keep', 'Google Keep');
            return;
        }
        try { Gio.AppInfo.launch_default_for_uri('https://keep.google.com', null); } catch (_e) {}
    }

    async launchPixelRecorder() {
        const serial = await this._requireAdbSerialAsync({notify: false});
        if (serial && !this._destroyed) {
            await this.launchApp('com.google.android.apps.recorder', 'Gravador Pixel');
            return;
        }
        try { Gio.AppInfo.launch_default_for_uri('https://recorder.google.com', null); } catch (_e) {}
    }

    async toggleWebcam() {
        if (this._procs.cam) {
            const devName = this.state.s26.name || 'Smartphone';
            this._spawnTracked('cam', [], `Webcam ${devName}`);
            Main.notify(devName, `Webcam ${devName} encerrada.`);
            return;
        }
        if (this._pendingSlots.has('cam')) return;
        this._pendingSlots.add('cam');
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.cam) return;
            const devName = this.state.s26.name || 'Smartphone';
            const facing = this._settings.get_string('galaxy-s26-cam-facing') === 'front' ? 'front' : 'back';
            const size = this._settings.get_string('galaxy-s26-cam-size') || '1920x1080';
            const dev = (this._settings.get_string('galaxy-s26-v4l2-dev') || '/dev/video10').trim();
            const hasV4l2 = VALID_DEV.test(dev) && GLib.file_test(dev, GLib.FileTest.EXISTS);

            const argv = [
                'scrcpy', '-s', serial,
                '--video-source=camera',
                `--camera-facing=${facing}`,
                `--camera-size=${size}`,
            ];
            if (hasV4l2) {
                argv.push(`--v4l2-sink=${dev}`, '--no-playback');
                Main.notify(`Webcam ${devName} ativa`, `Pronta em ${dev} (${size}) para Teams, Meet e OBS.`);
            } else {
                argv.push(`--window-title=Câmera ${devName} (Prévia)`);
                try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, V4L2_SETUP_CMD); } catch (_e) {}
                const pixelHint = this.state.s26.brand === 'pixel'
                    ? 'Dica Pixel: você também pode ativar "Webcam" direto nas opções USB do Android (UVC nativo) ou rodar o comando v4l2loopback copiado.'
                    : 'Para usar no Teams/Meet, rode o comando v4l2loopback que copiamos para sua área de transferência.';
                Main.notify(`Prévia da câmera (${devName}) aberta`, pixelHint);
            }
            this._spawnTracked('cam', argv, `Webcam ${devName}`);
        } finally {
            this._pendingSlots.delete('cam');
        }
    }

    async toggleAudioRelay() {
        if (this._procs.audio) {
            const devName = this.state.s26.name || 'Smartphone';
            this._spawnTracked('audio', [], `Áudio ${devName}`);
            return;
        }
        if (this._pendingSlots.has('audio')) return;
        this._pendingSlots.add('audio');
        try {
            const serial = await this._requireAdbSerialAsync();
            if (!serial || this._destroyed || this._procs.audio) return;
            const devName = this.state.s26.name || 'Smartphone';
            const argv = [
                'scrcpy', '-s', serial,
                '--no-video',
                '--audio-source=playback',
                `--window-title=Áudio · ${devName}`,
            ];
            this._spawnTracked('audio', argv, `Áudio de ${devName}`);
        } finally {
            this._pendingSlots.delete('audio');
        }
    }

    sendClipboardToS26() {
        const devName = this.state.s26.name || 'Smartphone';
        St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, async (_cb, text) => {
            const clean = (text ?? '').trim();
            if (!clean) {
                Main.notify(devName, 'Área de transferência do PC está vazia.');
                return;
            }
            let safeUrl = null;
            if (/^https?:\/\/\S+$/i.test(clean) && !/[\r\n\0]/.test(clean)) {
                try {
                    const parsed = GLib.Uri.parse(clean, GLib.UriFlags.NONE);
                    const scheme = parsed?.get_scheme?.()?.toLowerCase();
                    if (scheme === 'http' || scheme === 'https')
                        safeUrl = parsed.to_string();
                } catch (_e) {}
            }
            const isUrl = !!safeUrl;
            // 1) Via GSConnect (funciona sem fio para link e texto)
            if (isUrl && this._bridge.shareUri(safeUrl)) {
                Main.notify(`Handoff → ${devName}`, `Link enviado e aberto em ${devName} (GSConnect).`);
                return;
            }
            if (!isUrl && this._bridge.pushClipboard()) {
                Main.notify(`Área de transferência → ${devName}`, `Texto enviado ao clipboard de ${devName} (GSConnect).`);
                return;
            }
            const serial = this.state.s26.adbSerial;
            if (isUrl && serial && VALID_SERIAL.test(serial)) {
                // GLib.shell_quote protege contra injeção no shell remoto do Android (adb shell concatena args)
                const quoted = GLib.shell_quote(safeUrl);
                const res = await runAsync([
                    'adb', '-s', serial, 'shell',
                    `am start -a android.intent.action.VIEW -d ${quoted}`,
                ], 5000);
                if (res.ok) {
                    Main.notify(`Handoff → ${devName}`, `Link aberto em ${devName}.`);
                    return;
                }
            }
            const srv = this.state.s26.haNotify || (this._settings.get_string('galaxy-ha-notify-service') || '').trim();
            if (srv && this._ha.configured) {
                const extra = isUrl
                    ? {title: 'Link do PC (ShellDeck)', message: clean, data: {clickAction: clean, url: clean}}
                    : {title: 'Texto copiado do PC', message: clean.slice(0, 500)};
                const ok = await this._callHaNotify(srv, extra);
                if (ok) {
                    Main.notify(`Handoff → ${devName}`, isUrl ? 'Link enviado via Home Assistant.' : `Texto enviado para ${devName}.`);
                    return;
                }
            }
            Main.notify(devName, `Conecte via GSConnect (KDE Connect), ADB ou Home Assistant para enviar para ${devName}.`);
        });
    }

    pullClipboardFromS26() {
        const devName = this.state.s26.name || 'Smartphone';
        if (this._bridge.pullClipboard()) {
            Main.notify(`Área de transferência ← ${devName}`, `Sincronizado de ${devName} para o PC.`);
            return;
        }
        Main.notify(devName, `Conecte ${devName} via GSConnect (KDE Connect) para puxar a área de transferência.`);
    }

    pickAndShareFile() {
        return this._bridge.pickAndShareFile();
    }

    sendFilesToS26(paths) {
        return this._bridge.sendFilesToS26(paths);
    }

    openSftpFiles() {
        return this._bridge.openSftpFiles();
    }

    muteCall() {
        return this._bridge.muteCall();
    }

    dismissNotification(item) {
        return this._bridge.dismissNotification(item);
    }

    replyToNotification(item, text) {
        return this._bridge.replyToNotification(item, text);
    }

    copyOtpCode(code) {
        return this._bridge.copyOtpCode(code);
    }

    toggleMultiControl() {
        return this._continuity.toggleMultiControl();
    }

    copyPhotoToClipboard(path) {
        return this._continuity.copyPhotoToClipboard(path);
    }

    openGalleryInPhotos() {
        return this._continuity.openGalleryInPhotos();
    }

    openSyncthingUi() {
        return this._continuity.openSyncthingUi();
    }

    async ringS26() {
        const devName = this.state.s26.name || 'Smartphone';
        let done = false;
        if (this._bridge.ring())
            done = true;
        const srv = this.state.s26.haNotify || (this._settings.get_string('galaxy-ha-notify-service') || '').trim();
        if (!done && srv && this._ha.configured) {
            await this._callHaNotify(srv, {
                message: 'command_volume_level',
                data: {media_stream: 'alarm_stream', command: 100, ttl: 0, priority: 'high'},
            });
            const ok = await this._callHaNotify(srv, {
                title: `Localizar ${devName}`,
                message: 'Tocando a partir do ShellDeck!',
                data: {
                    ttl: 0,
                    priority: 'high',
                    channel: 'alarm_stream_max',
                    importance: 'high',
                    vibrationPattern: '100, 1000, 100, 1000, 100, 1000',
                },
            });
            if (ok) done = true;
        }
        const serial = this.state.s26.adbSerial;
        if (!done && serial && VALID_SERIAL.test(serial)) {
            await runAsync(['adb', '-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 3000);
            await runAsync([
                'adb', '-s', serial, 'shell', 'media', 'volume', '--stream', '4', '--set', '15',
            ], 3000);
            await runAsync([
                'adb', '-s', serial, 'shell', 'am', 'start',
                '-a', 'android.intent.action.SET_TIMER',
                '--ei', 'android.intent.extra.alarm.LENGTH', '1',
                '--ez', 'android.intent.extra.alarm.SKIP_UI', 'true',
            ], 4000);
            done = true;
        }
        Main.notify(
            `Localizar ${devName}`,
            done ? `Sinal sonoro disparado em ${devName}!` : `Conecte ${devName} (GSConnect, ADB ou Home Assistant) para localizar o celular.`
        );
    }

    async findWatch() {
        const watchName = this.state.watch.name || 'Smartwatch';
        const watchSrv = this.state.watch.haNotify || (this._settings.get_string('galaxy-ha-watch-notify-service') || '').trim();
        let done = false;
        if (watchSrv && this._ha.configured) {
            await this._callHaNotify(watchSrv, {
                message: 'command_volume_level',
                data: {media_stream: 'alarm_stream', command: 100, ttl: 0, priority: 'high'},
            });
            const ok = await this._callHaNotify(watchSrv, {
                title: `Localizar ${watchName}`,
                message: 'Tocando a partir do ShellDeck!',
                data: {
                    ttl: 0,
                    priority: 'high',
                    channel: 'alarm_stream_max',
                    importance: 'high',
                    vibrationPattern: '100, 1000, 100, 1000, 100, 1000',
                },
            });
            if (ok) done = true;
        }
        Main.notify(
            `Localizar ${watchName}`,
            done
                ? `Sinal sonoro e vibração disparados em ${watchName}!`
                : `Configure o Home Assistant Companion em ${watchName} para localizar o relógio.`
        );
    }

    async openHotspotS26() {
        const devName = this.state.s26.name || 'Smartphone';
        const handled = await this._continuity.connectInstantHotspot();
        if (handled) return;
        const srv = this.state.s26.haNotify || (this._settings.get_string('galaxy-ha-notify-service') || '').trim();
        if (srv && this._ha.configured) {
            await this._callHaNotify(srv, {
                title: 'Ativar Hotspot 5G',
                message: 'Toque para ligar o roteador 5G para o notebook.',
                data: {clickAction: 'settings://tether'},
            });
            Main.notify(`Hotspot 5G · ${devName}`, `Atalho enviado para ${devName} via Home Assistant.`);
            return;
        }
        Main.notify(`Hotspot 5G · ${devName}`, 'Conecte via ADB ou configure o SSID do Hotspot em Configurações → Ecossistema → Smartphone.');
    }

    async pullRecentPhotos(limit = 0) {
        await this._continuity.syncGalleryIncremental({quiet: false, maxPerRun: limit});
        return this.state.s26.recentPhotos;
    }

    scanLocalGallery(limit = 12, force = false) {
        return this._continuity.scanLocalGalleryRecursive(limit, force);
    }

    // ── Ações dos Fones (Pixel Buds Pro 2 via hpctl/pbpctrl · Galaxy Buds via RFCOMM) ──
    async _runPixelBudsCli(mac, cmd, arg = '') {
        const cli = GLib.find_program_in_path('hpctl') ? 'hpctl'
            : (GLib.find_program_in_path('pbpctrl') ? 'pbpctrl' : null);
        if (!cli) {
            this.state.buds.needsPbpctrl = true;
            return {ok: false, supported: false, needsPbpctrl: true};
        }
        this.state.buds.needsPbpctrl = false;
        const base = isValidMac(mac) ? [cli, '--device', mac] : [cli];
        let argv = null;
        if (cmd === 'status') {
            argv = [...base, 'battery'];
        } else if (cmd === 'anc') {
            const map = {anc: 'active', ambient: 'aware', adaptive: 'adaptive', off: 'off'};
            const m = map[String(arg)] || 'off';
            argv = [...base, 'set', 'noise-control', m];
        } else if (cmd === 'voice_detect') {
            const on = String(arg) === '1' ? 'on' : 'off';
            argv = [...base, 'set', 'conversation-detection', on];
        } else {
            return {ok: false, supported: true};
        }
        const res = await runAsync(argv, 8000);
        if (!res.ok)
            return {ok: false, supported: true};
        if (cmd === 'status') {
            const out = res.out || '';
            const mL = out.match(/left[^0-9]*(\d{1,3})\s*%/i);
            const mR = out.match(/right[^0-9]*(\d{1,3})\s*%/i);
            const mC = out.match(/case[^0-9]*(\d{1,3})\s*%/i);
            let ancMode = undefined;
            if (/aware|transparency|ambient/i.test(out)) ancMode = 'ambient';
            else if (/adaptive/i.test(out)) ancMode = 'adaptive';
            else if (/active|\banc\b|noise\s*cancel/i.test(out)) ancMode = 'anc';
            else if (/\boff\b/i.test(out)) ancMode = 'off';
            return {
                ok: true,
                supported: true,
                batteryL: mL ? Math.min(100, Number(mL[1])) : undefined,
                batteryR: mR ? Math.min(100, Number(mR[1])) : undefined,
                batteryCase: mC ? Math.min(100, Number(mC[1])) : undefined,
                ancMode,
            };
        }
        return {ok: true, supported: true};
    }

    _runBudsHelper(cmd, arg = '') {
        const run = async () => {
            if (this._destroyed)
                return {ok: false, supported: false};
            const mac = this.state.buds.mac || (this._settings.get_string('galaxy-buds-mac') || '').trim().toUpperCase();
            if (!isValidMac(mac))
                return {ok: false, supported: false, error: 'Nenhum fone Buds configurado'};
            if (this.state.buds.brand === 'pixel')
                return await this._runPixelBudsCli(mac, cmd, arg);
            this.state.buds.needsPbpctrl = false;
            const script = this._dir.get_child('lib').get_child('buds_rfcomm.py').get_path();
            const argv = ['python3', script, mac, cmd];
            if (arg !== '') argv.push(String(arg));
            const res = await runAsync(argv, 13_000);
            try {
                return JSON.parse(res.out.trim() || '{}');
            } catch (_e) {
                return {ok: false, supported: false};
            }
        };
        // Serializa acessos ao canal RFCOMM (Bluetooth SPP é exclusivo por conexão)
        const next = this._budsQueue.then(run, run);
        this._budsQueue = next.catch(() => {});
        return next;
    }

    async _queryBudsRfcommStatus() {
        const data = await this._runBudsHelper('status');
        if (this._destroyed) return;
        this.state.buds.rfcommSupported = Boolean(data.supported);
        if (typeof data.batteryL === 'number') this.state.buds.batteryL = data.batteryL;
        if (typeof data.batteryR === 'number') this.state.buds.batteryR = data.batteryR;
        if (typeof data.batteryCase === 'number') this.state.buds.batteryCase = data.batteryCase;
        if (typeof data.ancMode === 'string') this.state.buds.ancMode = data.ancMode;
    }

    async toggleBudsConnection() {
        const mac = this.state.buds.mac || (this._settings.get_string('galaxy-buds-mac') || '').trim().toUpperCase();
        if (!isValidMac(mac)) {
            Main.notify(this.state.buds.name || 'Fones Buds', 'Pareie os fones no Bluetooth ou selecione-os em Configurações → Ecossistema → Fones.');
            return;
        }
        const disconnecting = this.state.buds.connected;
        if (disconnecting)
            this._continuity?.noteManualBudsDisconnect?.();
        const cmd = disconnecting ? 'disconnect' : 'connect';
        await runAsync(['bluetoothctl', cmd, mac], 10_000);
        await this._refreshBluez({triggerPopup: cmd === 'connect'});
    }

    async connectBudsAutoSwitch() {
        const mac = this.state.buds.mac || (this._settings.get_string('galaxy-buds-mac') || '').trim().toUpperCase();
        if (!isValidMac(mac) || this.state.buds.connected || this._destroyed) return;
        const res = await runAsync(['bluetoothctl', 'connect', mac], 10_000);
        if (this._destroyed || !res.ok) return;
        await this._refreshBluez({triggerPopup: true});
    }

    async setBudsAnc(mode) {
        const prev = this.state.buds.ancMode;
        this.state.buds.ancMode = mode;
        this._settings.set_string('galaxy-buds-anc-mode', mode);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('anc', mode);
            if (!this._destroyed && !res?.ok) {
                this.state.buds.ancMode = prev;
                this._settings.set_string('galaxy-buds-anc-mode', prev);
                this._emit();
            }
        }
    }

    async setBudsAmbientLevel(lvl) {
        const prev = this.state.buds.ambientLevel;
        const clamped = Math.max(1, Math.min(4, Math.round(lvl)));
        this.state.buds.ambientLevel = clamped;
        this._settings.set_int('galaxy-buds-ambient-level', clamped);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('ambient_level', clamped);
            if (!this._destroyed && !res?.ok) {
                this.state.buds.ambientLevel = prev;
                this._settings.set_int('galaxy-buds-ambient-level', prev);
                this._emit();
            }
        }
    }

    async setBudsVoiceDetect(on) {
        const prev = this.state.buds.voiceDetect;
        this.state.buds.voiceDetect = !!on;
        this._settings.set_boolean('galaxy-buds-voice-detect', !!on);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('voice_detect', on ? '1' : '0');
            if (!this._destroyed && !res?.ok) {
                this.state.buds.voiceDetect = prev;
                this._settings.set_boolean('galaxy-buds-voice-detect', prev);
                this._emit();
            }
        }
    }

    async setBudsEq(eq) {
        const prev = this.state.buds.eq;
        this.state.buds.eq = eq;
        this._settings.set_string('galaxy-buds-eq', eq);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('eq', eq);
            if (!this._destroyed && !res?.ok) {
                this.state.buds.eq = prev;
                this._settings.set_string('galaxy-buds-eq', prev);
                this._emit();
            }
        }
    }

    async setBudsGaming(on) {
        const prev = this.state.buds.gaming;
        this.state.buds.gaming = !!on;
        this._settings.set_boolean('galaxy-buds-gaming', !!on);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('gaming', on ? '1' : '0');
            if (!this._destroyed && !res?.ok) {
                this.state.buds.gaming = prev;
                this._settings.set_boolean('galaxy-buds-gaming', prev);
                this._emit();
            }
        }
    }

    async setBudsLockTouch(on) {
        const prev = this.state.buds.lockTouch;
        this.state.buds.lockTouch = !!on;
        this._settings.set_boolean('galaxy-buds-lock-touch', !!on);
        this._emit();
        if (this.state.buds.connected) {
            const res = await this._runBudsHelper('lock_touch', on ? '1' : '0');
            if (!this._destroyed && !res?.ok) {
                this.state.buds.lockTouch = prev;
                this._settings.set_boolean('galaxy-buds-lock-touch', prev);
                this._emit();
            }
        }
    }

    async findBuds(side = 'both') {
        if (this._findTimerId) {
            GLib.source_remove(this._findTimerId);
            this._findTimerId = 0;
        }
        if (this._findBeepTimerId) {
            GLib.source_remove(this._findBeepTimerId);
            this._findBeepTimerId = 0;
        }
        if (side === 'stop' || this.state.buds.finding === side) {
            this.state.buds.finding = null;
            this._emit();
            if (this.state.buds.connected)
                await this._runBudsHelper('find', 'stop');
            return;
        }
        if (!this.state.buds.connected) {
            Main.notify(this.state.buds.name || 'Fones Buds', 'Conecte os fones ao PC primeiro para emitir o som de localização.');
            return;
        }
        this.state.buds.finding = side;
        this._emit();
        const res = await this._runBudsHelper('find', side);
        if (!this._destroyed && this.state.buds.finding === side && !res.ok) {
            // Fallback universal (ex.: Pixel Buds): toca pulsos de alerta nos fones conectados
            let beats = 0;
            const playBeep = () => runAsync(['canberra-gtk-play', '-i', 'alarm-clock-elapsed'], 3000).catch(() => {});
            playBeep();
            this._findBeepTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2400, () => {
                beats++;
                if (this._destroyed || this.state.buds.finding !== side || beats >= 3) {
                    this._findBeepTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                playBeep();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._findTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            this._findTimerId = 0;
            if (this._findBeepTimerId) {
                GLib.source_remove(this._findBeepTimerId);
                this._findBeepTimerId = 0;
            }
            if (!this._destroyed && this.state.buds.finding === side) {
                this.state.buds.finding = null;
                if (this.state.buds.connected)
                    this._runBudsHelper('find', 'stop').catch(() => {});
                this._emit();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Pop-up flutuante estilo One UI ao conectar Galaxy Buds ───────────
    showBudsPopup() {
        this._showBudsPopup(true);
    }

    _showBudsPopup(force = false) {
        if (this._destroyed) return;
        const now = Date.now();
        if (!force && now - this._lastPopupAt < 5000)
            return;
        this._lastPopupAt = now;
        this._closeBudsPopup();

        const b = this.state.buds;
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-galaxy-popup',
            reactive: true,
        });

        // Cabeçalho
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pop-hdr'});
        const badge = new St.Bin({
            style_class: 'sd-galaxy-pop-badge',
            child: new St.Icon({icon_name: 'audio-headphones-symbolic', icon_size: 20}),
        });
        hdr.add_child(badge);
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        col.add_child(new St.Label({text: b.name || 'Fones Buds', style_class: 'sd-galaxy-pop-title'}));
        col.add_child(new St.Label({
            text: b.connected ? 'Conectado ao computador' : 'Pronto para conectar',
            style_class: 'sd-galaxy-pop-sub',
        }));
        hdr.add_child(col);
        const closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this._closeBudsPopup());
        hdr.add_child(closeBtn);
        card.add_child(hdr);

        // Anéis de bateria L / R / Case (ou anel geral BlueZ)
        const rings = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-rings-row'});
        rings.layout_manager.homogeneous = true;
        if (b.batteryL !== null || b.batteryR !== null) {
            rings.add_child(this._makeBatteryRing('Esq', b.batteryL, '#64d2ff'));
            rings.add_child(this._makeBatteryRing('Dir', b.batteryR, '#64d2ff'));
            rings.add_child(this._makeBatteryRing('Estojo', b.batteryCase, '#30d158'));
        } else {
            rings.add_child(this._makeBatteryRing('Bateria', b.battery, '#64d2ff'));
        }
        card.add_child(rings);

        // Controles ANC rápidos
        const ancRow = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        ancRow.layout_manager.homogeneous = true;
        for (const [id, shortLbl] of BUDS_ANC_MODES) {
            const active = b.ancMode === id;
            const btn = new St.Button({
                label: shortLbl,
                style_class: active ? 'button sd-galaxy-pill sd-galaxy-pill-on' : 'button sd-galaxy-pill',
                can_focus: true,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                this.setBudsAnc(id);
                this._showBudsPopup(true);
            });
            ancRow.add_child(btn);
        }
        card.add_child(ancRow);

        card.connect('enter-event', () => { this._popupHover = true; return Clutter.EVENT_PROPAGATE; });
        card.connect('leave-event', () => { this._popupHover = false; return Clutter.EVENT_PROPAGATE; });

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._popup = card;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 310;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(170, Math.round(natH));
        const x = mon ? Math.round(mon.x + mon.width - w - 22) : 900;
        const y = mon ? Math.round(mon.y + mon.height - h - 96) : 500;
        card.set_position(x, y);

        try {
            this._popupBlur = new RoundedBlur(card, 22, {blurRadius: 28, brightness: 0.90});
            this._popupBlur.layout(x, y, w, h);
        } catch (_e) {}

        card.set({opacity: 0, translation_y: 20});
        card.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._popupCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._popup) return Clutter.EVENT_PROPAGATE;
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeBudsPopup();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [ex, ey] = ev.get_coords();
                const [px, py] = this._popup.get_transformed_position();
                const [pw, ph] = this._popup.get_transformed_size();
                if (ex < px || ex > px + pw || ey < py || ey > py + ph)
                    this._closeBudsPopup();
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._popupTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 6, () => {
            if (this._popupHover)
                return GLib.SOURCE_CONTINUE;
            this._popupTimer = 0;
            this._closeBudsPopup();
            return GLib.SOURCE_REMOVE;
        });
    }

    _makeBatteryRing(label, pct, colorHex) {
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-galaxy-ring-col',
        });
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), width: 52, height: 52});
        const area = new St.DrawingArea({width: 52, height: 52});
        const val = typeof pct === 'number' ? Math.max(0, Math.min(100, pct)) : null;
        const hex = (val !== null && val <= 20) ? '#ff6961' : colorHex;
        const r = parseInt(hex.slice(1, 3), 16) / 255;
        const g = parseInt(hex.slice(3, 5), 16) / 255;
        const b = parseInt(hex.slice(5, 7), 16) / 255;
        area.connect('repaint', a => {
            const cr = a.get_context();
            const [w, h] = a.get_surface_size();
            const cx = w / 2, cy = h / 2, rad = Math.min(w, h) / 2 - 4;
            cr.arc(cx, cy, rad, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.14);
            cr.setLineWidth(4);
            cr.stroke();
            if (val !== null) {
                const start = -Math.PI / 2;
                cr.arc(cx, cy, rad, start, start + (val / 100) * Math.PI * 2);
                cr.setSourceRGBA(r, g, b, 0.96);
                cr.setLineWidth(4.2);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.stroke();
            }
            cr.$dispose();
        });
        stack.add_child(area);
        stack.add_child(new St.Label({
            text: val !== null ? `${val}%` : '—',
            style_class: 'sd-galaxy-ring-val',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        col.add_child(stack);
        col.add_child(new St.Label({
            text: label,
            style_class: 'sd-galaxy-ring-lbl',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        return col;
    }

    _closeBudsPopup() {
        if (this._popupTimer) {
            GLib.source_remove(this._popupTimer);
            this._popupTimer = 0;
        }
        if (this._popupCapId) {
            try { global.stage.disconnect(this._popupCapId); } catch (_e) {}
            this._popupCapId = 0;
        }
        this._popupHover = false;
        if (this._popupBlur) {
            try { this._popupBlur.destroy(); } catch (_e) {}
            this._popupBlur = null;
        }
        if (this._popup) {
            try { Main.layoutManager.removeChrome(this._popup); } catch (_e) {}
            try { this._popup.destroy(); } catch (_e) {}
            this._popup = null;
        }
    }

    // ── Galaxy Watch: Bloqueio Inteligente por Proximidade BLE ───────────
    _syncProximityTimer() {
        if (this._proxId) {
            GLib.source_remove(this._proxId);
            this._proxId = 0;
        }
        this._watchAwaySince = 0;
        this._watchWarned = false;
        const on = this._settings.get_boolean('galaxy-watch-proximity-lock');
        this.state.watch.proximityArmed = on;
        if (!on) {
            this._emit();
            return;
        }
        this._proxId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            if (this._destroyed || !this._settings.get_boolean('galaxy-watch-proximity-lock')) {
                this._proxId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._checkWatchProximity();
            return GLib.SOURCE_CONTINUE;
        });
        this._emit();
    }

    async _checkWatchProximity() {
        await this._refreshBluez();
        if (this._destroyed || Main.screenShield?.locked) return;
        const w = this.state.watch;
        if (!w.mac) return;

        const threshold = this._settings.get_int('galaxy-watch-rssi-threshold') || -78;
        const awaySec = this._settings.get_int('galaxy-watch-away-seconds') || 20;
        const near = w.connected && (w.rssi === null || w.rssi >= threshold);

        if (near) {
            this._watchWasNear = true;
            this._watchAwaySince = 0;
            this._watchWarned = false;
            return;
        }
        if (!this._watchWasNear)
            return; // Só bloqueia depois de detectar o Watch por perto na sessão atual

        const now = Date.now();
        if (!this._watchAwaySince)
            this._watchAwaySince = now;
        const elapsed = (now - this._watchAwaySince) / 1000;
        if (elapsed >= Math.max(3, awaySec - 5) && !this._watchWarned) {
            this._watchWarned = true;
            Main.notify(`${w.name || 'Smartwatch'} afastado`, 'Bloqueando a tela em poucos segundos…');
        }
        if (elapsed >= awaySec) {
            this._watchWasNear = false;
            this._watchAwaySince = 0;
            this._watchWarned = false;
            try { Main.screenShield.lock(true); } catch (_e) {}
        }
    }

    // ── Automação de Ecossistema (Foco / Reunião -> DND + ANC) ───────────
    async setEcosystemFocus(active, reason = 'manual') {
        if (this._destroyed) return;
        // O guard de sync só bloqueia ATIVAR; desativar sempre é permitido para não prender DND/ANC
        if (active && reason !== 'manual' && !this._settings.get_boolean('galaxy-focus-sync'))
            return;

        if (active) {
            this._focusReasons.add(reason);
        } else if (reason === 'manual') {
            this._focusReasons.clear();
        } else {
            this._focusReasons.delete(reason);
        }

        const nextFocus = this._focusReasons.size > 0;
        if (nextFocus === this.state.focusActive)
            return;
        this.state.focusActive = nextFocus;
        this._emit();
        try {
            const dimFocus = [...this._focusReasons].some(r => r !== 'reuniao');
            global._shelldeck?.workspaceEnv?.setFocusOverride?.(dimFocus);
        } catch (_e) {}

        // 1) Não Perturbe no Smartphone + Smartwatch via Home Assistant Companion (entrega imediata via FCM high priority)
        const dndCmd = nextFocus ? 'priority_only' : 'off';
        const dndPayload = {message: 'command_dnd', data: {command: dndCmd, ttl: 0, priority: 'high'}};
        const phoneSrv = this.state.s26.haNotify || (this._settings.get_string('galaxy-ha-notify-service') || '').trim();
        if (phoneSrv && this._ha.configured) {
            this._callHaNotify(phoneSrv, dndPayload).catch(() => {});
        }
        if (this._settings.get_boolean('galaxy-watch-sync-dnd')) {
            const watchSrv = this.state.watch.haNotify || (this._settings.get_string('galaxy-ha-watch-notify-service') || '').trim();
            if (watchSrv && this._ha.configured) {
                this._recordLocalDndPush(nextFocus);
                this._callHaNotify(watchSrv, dndPayload).catch(() => {});
            }
        }
        // Fallback ADB se S26 estiver conectado
        if (this.state.s26.adbSerial && VALID_SERIAL.test(this.state.s26.adbSerial)) {
            runAsync([
                'adb', '-s', this.state.s26.adbSerial, 'shell',
                'cmd', 'notification', 'set_dnd', nextFocus ? 'priority' : 'off',
            ], 3000).catch(() => {});
        }

        // 2) ANC automático nos Galaxy Buds 4 Pro
        if (this._settings.get_boolean('galaxy-buds-auto-anc') && this.state.buds.connected) {
            if (nextFocus) {
                if (!this._prevAncBeforeFocus)
                    this._prevAncBeforeFocus = this.state.buds.ancMode;
                if (this.state.buds.ancMode !== 'anc')
                    this.setBudsAnc('anc').catch(() => {});
            } else if (this._prevAncBeforeFocus) {
                const restore = this._prevAncBeforeFocus;
                this._prevAncBeforeFocus = null;
                if (restore !== this.state.buds.ancMode)
                    this.setBudsAnc(restore).catch(() => {});
            }
        } else if (!nextFocus) {
            this._prevAncBeforeFocus = null;
        }
    }

    _pruneDndPushes() {
        const now = Date.now();
        this._pendingDndPushes = this._pendingDndPushes.filter(p => (now - p.ts) < 180000);
    }

    _recordLocalDndPush(dndOn) {
        this._pruneDndPushes();
        this._pendingDndPushes.push({val: Boolean(dndOn), ts: Date.now()});
        this._stableFinalDndPolls = 0;
        this.state.watch.dnd = Boolean(dndOn);
    }

    _reconcileWatchDnd(nextDnd) {
        this._pruneDndPushes();
        if (this._lastWatchDnd === null) {
            this._lastWatchDnd = nextDnd;
            const idx = this._pendingDndPushes.findIndex(p => p.val === nextDnd);
            if (idx !== -1)
                this._pendingDndPushes.splice(0, idx + 1);
            this._stableFinalDndPolls = 0;
            this.state.watch.dnd = this._pendingDndPushes.length
                ? this._pendingDndPushes[this._pendingDndPushes.length - 1].val
                : nextDnd;
            return;
        }
        if (nextDnd === this._lastWatchDnd) {
            if (this._pendingDndPushes.length) {
                const lastPush = this._pendingDndPushes[this._pendingDndPushes.length - 1];
                if (nextDnd === lastPush.val && (Date.now() - lastPush.ts) >= 60000) {
                    this._stableFinalDndPolls++;
                    if (this._stableFinalDndPolls >= 2) {
                        this._pendingDndPushes = [];
                        this._stableFinalDndPolls = 0;
                    }
                } else {
                    this._stableFinalDndPolls = 0;
                }
            }
            this.state.watch.dnd = this._pendingDndPushes.length
                ? this._pendingDndPushes[this._pendingDndPushes.length - 1].val
                : nextDnd;
            return;
        }
        this._stableFinalDndPolls = 0;
        this._lastWatchDnd = nextDnd;
        const matchIdx = this._pendingDndPushes.findIndex(p => p.val === nextDnd);
        if (matchIdx !== -1) {
            // Eco de um envio nosso: consome os itens até ele sem mexer no GNOME
            this._pendingDndPushes.splice(0, matchIdx + 1);
            this.state.watch.dnd = this._pendingDndPushes.length
                ? this._pendingDndPushes[this._pendingDndPushes.length - 1].val
                : nextDnd;
            return;
        }
        // Mudança real originada no relógio
        this._pendingDndPushes = [];
        this.state.watch.dnd = nextDnd;
        if (!this._settings.get_boolean('galaxy-watch-sync-dnd') || !this._notifSettings)
            return;
        const desiredShowBanners = !nextDnd;
        if (this._notifSettings.get_boolean('show-banners') !== desiredShowBanners) {
            this._dndSyncingFromWatch = true;
            try {
                this._notifSettings.set_boolean('show-banners', desiredShowBanners);
            } catch (_e) {
            } finally {
                this._dndSyncingFromWatch = false;
            }
        }
    }

    _onGnomeDndChanged() {
        if (this._destroyed || this._dndSyncingFromWatch || !this._notifSettings)
            return;
        if (!this._settings.get_boolean('galaxy-watch-sync-dnd'))
            return;
        const dndOn = !this._notifSettings.get_boolean('show-banners');
        const watchSrv = this.state.watch.haNotify || (this._settings.get_string('galaxy-ha-watch-notify-service') || '').trim();
        const phoneSrv = this.state.s26.haNotify || (this._settings.get_string('galaxy-ha-notify-service') || '').trim();
        const dndPayload = {
            message: 'command_dnd',
            data: {command: dndOn ? 'priority_only' : 'off', ttl: 0, priority: 'high'},
        };
        let pushed = false;
        if (this._ha.configured) {
            if (watchSrv) {
                pushed = true;
                this._callHaNotify(watchSrv, dndPayload).catch(() => {});
            }
            if (phoneSrv && phoneSrv !== watchSrv) {
                pushed = true;
                this._callHaNotify(phoneSrv, dndPayload).catch(() => {});
            }
        }
        if (this.state.s26.adbSerial && VALID_SERIAL.test(this.state.s26.adbSerial)) {
            pushed = true;
            runAsync([
                'adb', '-s', this.state.s26.adbSerial, 'shell',
                'cmd', 'notification', 'set_dnd', dndOn ? 'priority' : 'off',
            ], 3000).catch(() => {});
        }
        if (pushed)
            this._recordLocalDndPush(dndOn);
    }

    async _callHaNotify(serviceName, payload) {
        const clean = serviceName.replace(/^notify\./, '').trim();
        if (!/^[a-z0-9_]+$/i.test(clean))
            return false;
        const cfg = loadHaConfig();
        if (!cfg) return false;
        try {
            const {status} = await this._ha._send(cfg, 'POST', `/api/services/notify/${clean}`, payload);
            return status >= 200 && status < 300;
        } catch (_e) {
            return false;
        }
    }

    // ── Guia Passo a Passo Automático na 1ª Conexão (USB / Bluetooth / ADB / HA) ──
    _setupUsbMonitor() {
        try {
            this._volMon = Gio.VolumeMonitor.get();
            const inspectName = name => {
                if (this._destroyed || !name) return;
                if (/pixel|google|komodo|caiman|tokay|samsung|galaxy|s26|sm[-_]?s948/i.test(name)) {
                    this._maybeOnboard('s26', friendlyDeviceModel(name, 'phone'));
                    this._refreshAdb().then(() => this._emit()).catch(() => {});
                }
            };
            this._volMon.connectObject(
                'volume-added', (_m, vol) => inspectName(vol?.get_name?.()),
                'mount-added', (_m, mnt) => inspectName(mnt?.get_name?.()),
                this
            );
        } catch (e) {
            console.error(`[meny] galaxy usb monitor: ${e.message}`);
        }
    }

    _maybeOnboard(deviceKey, displayName = null) {
        if (this._destroyed || this._guide || this._sessionDismissed.has(deviceKey))
            return;
        const done = this._settings.get_strv('galaxy-onboarded') ?? [];
        if (done.includes(deviceKey))
            return;
        this._sessionDismissed.add(deviceKey);

        const titles = {
            s26: `${displayName || 'Smartphone'} detectado pela 1ª vez!`,
            buds: `${displayName || 'Fones Buds'} detectados pela 1ª vez!`,
            watch: `${displayName || 'Smartwatch'} detectado pela 1ª vez!`,
        };
        Main.notify(
            titles[deviceKey] || 'Novo aparelho detectado!',
            'Abrimos o guia passo a passo na tela para ativar todos os recursos no ShellDeck.'
        );
        this._showOnboardingGuide(deviceKey, displayName);
    }

    _showOnboardingGuide(deviceKey, displayName = null) {
        this._closeOnboardingGuide();
        if (this._destroyed) return;

        const brand = detectBrand(displayName || '');
        const isPixelDev = brand === 'pixel';
        const phoneName = displayName || (isPixelDev ? 'Google Pixel' : 'Smartphone');
        const budsName = displayName || (isPixelDev ? 'Pixel Buds Pro 2' : 'Fones Buds');
        const watchName = displayName || (isPixelDev ? 'Pixel Watch' : 'Smartwatch');

        const GUIDES = {
            s26: {
                icon: 'phone-symbolic',
                title: `Configurar ${phoneName}`,
                sub: `Siga estes passos uma única vez para liberar a experiência completa (${isPixelDev ? 'Quick Share, Galeria, Keep, Gravador, Modo Desktop e Multi Control' : 'Quick Share, Galeria, Notificações, DeX e Multi Control'}):`,
                steps: [
                    ['Instalar KDE Connect (GSConnect)', `Baixe o KDE Connect na Play Store do ${phoneName}, pareie com o GSConnect do Fedora e libere Notificações, Armazenamento (SFTP), Área de Transferência e Chamadas.`],
                    ['Ativar Depuração USB / Wi-Fi', `No ${phoneName}: Configurações → Sobre o telefone → toque 7× em "Número da versão". Em Opções do desenvolvedor, ative Depuração USB e Depuração por Wi-Fi (libera Galeria Auto-Sync, Modo Desktop, Multi Control, Apps em Janela e Webcam 4K).`],
                    ['Home Assistant & Tailscale (opcional)', 'Conecte o Tailscale para Quick Share (Taildrop) fora do Wi-Fi local e o Home Assistant Companion para DND sincronizado no Modo Foco/Reunião.'],
                    ['Webcam 4K no Teams/Meet (opcional)', isPixelDev
                        ? 'No Pixel, você pode usar a opção nativa "Webcam" ao plugar o cabo USB-C, ou clicar em "Copiar comando Webcam" para usar via scrcpy/v4l2loopback.'
                        : 'Clique em "Copiar comando Webcam" abaixo e cole uma vez no terminal para criar a câmera virtual /dev/video10.'],
                ],
                extraBtn: {
                    label: 'Copiar comando Webcam',
                    cb: btn => {
                        try { St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, V4L2_SETUP_CMD); } catch (_e) {}
                        btn.label = 'Comando copiado ✓';
                    },
                },
            },
            buds: {
                icon: 'audio-headphones-symbolic',
                title: `Configurar ${budsName}`,
                sub: 'Seus fones já foram vinculados automaticamente ao ShellDeck:',
                steps: [
                    ['Pop-up instantâneo pronto', 'Sempre que os fones conectarem ao notebook, o cartão flutuante com baterias e botões de ANC aparece no canto inferior direito.'],
                    ['Auto-Switch em 1 clique', `Use o applet Ecossistema → aba Buds para "Puxar Buds pro PC" ou "Devolver pro ${this.getPhoneShortName()}" sem abrir as configurações de Bluetooth.`],
                    [isPixelDev ? 'ANC e bateria L/R/Case no Linux (opcional)' : 'ANC automático no Foco e Reuniões', isPixelDev
                        ? 'Instale o utilitário pbpctrl ou hpctl (protocolo Maestro) para controlar ANC, Transparência, Detecção de Conversa e bateria individual L/R/Case dos Pixel Buds Pro 2 no Linux.'
                        : 'Ao iniciar o Pomodoro ou ligar a câmera em uma reunião, os Buds mudam para ANC automaticamente e restauram o modo anterior ao terminar.'],
                ],
            },
            watch: {
                icon: 'alarm-symbolic',
                title: `Configurar ${watchName}`,
                sub: `Seu ${watchName} foi detectado e vinculado automaticamente:`,
                steps: [
                    ['Instalar Home Assistant no Watch', `Abra a Play Store no ${watchName}, instale o Home Assistant Companion e ative os sensores de Bateria, Passos, BPM, Sono e Energia.`],
                    ['Não Perturbe sincronizado', `Já vem ligado: Pomodoro ou Reunião no computador silencia automaticamente o relógio e o ${this.getPhoneShortName()}.`],
                    ['Bloqueio por Proximidade (opcional)', 'Em Configurações → Ecossistema → Smartwatch, ative o bloqueio automático por afastamento Bluetooth BLE para travar o PC quando você sair da mesa.'],
                ],
            },
        };

        const cfg = GUIDES[deviceKey];
        if (!cfg) return;

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-galaxy-guide',
            reactive: true,
        });

        // Cabeçalho
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pop-hdr'});
        hdr.add_child(new St.Bin({
            style_class: 'sd-galaxy-pop-badge',
            child: new St.Icon({icon_name: cfg.icon, icon_size: 20}),
        }));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        col.add_child(new St.Label({text: cfg.title, style_class: 'sd-galaxy-pop-title'}));
        const subLbl = new St.Label({text: cfg.sub, style_class: 'sd-galaxy-pop-sub'});
        subLbl.clutter_text.line_wrap = true;
        col.add_child(subLbl);
        hdr.add_child(col);
        const xBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        xBtn.connect('clicked', () => this._closeOnboardingGuide());
        hdr.add_child(xBtn);
        card.add_child(hdr);

        // Passos numerados
        cfg.steps.forEach(([title, desc], idx) => {
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-step-row'});
            row.add_child(new St.Bin({
                style_class: 'sd-galaxy-step-num',
                y_align: Clutter.ActorAlign.START,
                child: new St.Label({
                    text: String(idx + 1),
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            }));
            const txt = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            txt.add_child(new St.Label({text: title, style_class: 'sd-galaxy-step-title'}));
            const dl = new St.Label({text: desc, style_class: 'sd-galaxy-step-desc'});
            dl.clutter_text.line_wrap = true;
            txt.add_child(dl);
            row.add_child(txt);
            card.add_child(row);
        });

        // Botões de ação
        const actions = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        if (cfg.extraBtn) {
            const eb = new St.Button({
                label: cfg.extraBtn.label,
                style_class: 'button sd-galaxy-pill',
                can_focus: true,
                x_expand: true,
            });
            eb.connect('clicked', () => cfg.extraBtn.cb(eb));
            actions.add_child(eb);
        }
        const laterBtn = new St.Button({
            label: 'Lembrar depois',
            style_class: 'button sd-galaxy-pill',
            can_focus: true,
            x_expand: true,
        });
        laterBtn.connect('clicked', () => this._closeOnboardingGuide());
        actions.add_child(laterBtn);

        const doneBtn = new St.Button({
            label: 'Entendi, concluir ✓',
            style_class: 'button sd-galaxy-pill sd-galaxy-pill-on',
            can_focus: true,
            x_expand: true,
        });
        doneBtn.connect('clicked', () => {
            const cur = this._settings.get_strv('galaxy-onboarded') ?? [];
            if (!cur.includes(deviceKey))
                this._settings.set_strv('galaxy-onboarded', [...cur, deviceKey]);
            this._closeOnboardingGuide();
        });
        actions.add_child(doneBtn);
        card.add_child(actions);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._guide = card;

        const mon = Main.layoutManager.primaryMonitor;
        const w = 440;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(280, Math.round(natH));
        const x = mon ? Math.round(mon.x + mon.width - w - 24) : 700;
        const y = mon ? Math.round(mon.y + (Main.panel?.height ?? 32) + 16) : 64;
        card.set_position(x, y);

        try {
            this._guideBlur = new RoundedBlur(card, 22, {blurRadius: 28, brightness: 0.90});
            this._guideBlur.layout(x, y, w, h);
        } catch (_e) {}

        card.set({opacity: 0, translation_y: -14});
        card.ease({
            opacity: 255,
            translation_y: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._guideCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._guide) return Clutter.EVENT_PROPAGATE;
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeOnboardingGuide();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _closeOnboardingGuide() {
        if (this._guideCapId) {
            try { global.stage.disconnect(this._guideCapId); } catch (_e) {}
            this._guideCapId = 0;
        }
        if (this._guideBlur) {
            try { this._guideBlur.destroy(); } catch (_e) {}
            this._guideBlur = null;
        }
        if (this._guide) {
            try { Main.layoutManager.removeChrome(this._guide); } catch (_e) {}
            try { this._guide.destroy(); } catch (_e) {}
            this._guide = null;
        }
    }

    destroy() {
        // Garante que DND / ANC não fiquem presos ao desativar ou reconstruir a extensão
        if (this.state.focusActive || this._focusReasons.size > 0) {
            try { this.setEcosystemFocus(false, 'manual'); } catch (_e) {}
        }
        this._destroyed = true;
        try { this._bridge?.destroy(); } catch (_e) {}
        try { this._continuity?.destroy(); } catch (_e) {}
        this._closeBudsPopup();
        this._closeOnboardingGuide();
        try { this._volMon?.disconnectObject(this); } catch (_e) {}
        this._volMon = null;
        if (this._btSignalId) {
            try { Gio.DBus.system.signal_unsubscribe(this._btSignalId); } catch (_e) {}
            this._btSignalId = 0;
        }
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._proxId) {
            GLib.source_remove(this._proxId);
            this._proxId = 0;
        }
        if (this._findTimerId) {
            GLib.source_remove(this._findTimerId);
            this._findTimerId = 0;
        }
        if (this._findBeepTimerId) {
            GLib.source_remove(this._findBeepTimerId);
            this._findBeepTimerId = 0;
        }
        for (const k of ['dex', 'mirror', 'cam', 'audio', 'spen']) {
            try { this._procs[k]?.send_signal(15); } catch (_e) {
                try { this._procs[k]?.force_exit(); } catch (_e2) {}
            }
            this._procs[k] = null;
        }
        for (const p of this._procs.apps.values()) {
            try { p.send_signal(15); } catch (_e) {
                try { p.force_exit(); } catch (_e2) {}
            }
        }
        this._procs.apps.clear();
        try { this._notifSettings?.disconnectObject(this); } catch (_e) {}
        this._notifSettings = null;
        this._settings?.disconnectObject(this);
        this._ha?.destroy();
        this._listeners.clear();
    }
}
