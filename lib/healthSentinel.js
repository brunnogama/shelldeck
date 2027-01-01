// Sentinela Silencioso de Saúde (#11):
// Monitora em background (zero subprocessos) RAM, temperatura CPU/GPU, espaço em disco e bateria baixa.
// Fica 100% invisível no dia a dia e só alerta de forma sóbria quando algum limite é ultrapassado.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const POLL_SECS = 25;
const COOLDOWN_MS = 10 * 60 * 1000; // 10 min entre alertas da mesma categoria
const DEC = new TextDecoder();

function readTextSync(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? DEC.decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

function readRamPct() {
    const txt = readTextSync('/proc/meminfo');
    if (!txt) return null;
    const tot = txt.match(/^MemTotal:\s+(\d+)/m);
    const avail = txt.match(/^MemAvailable:\s+(\d+)/m);
    if (!tot || !avail) return null;
    const t = Number(tot[1]);
    const a = Number(avail[1]);
    if (!t || !Number.isFinite(a)) return null;
    return Math.round(((t - a) / t) * 100);
}

function readMaxTempC() {
    let maxC = null;
    let en = null;
    try {
        const dir = Gio.File.new_for_path('/sys/class/thermal');
        en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (!name.startsWith('thermal_zone')) continue;
            const raw = readTextSync(`/sys/class/thermal/${name}/temp`).trim();
            const val = Number(raw);
            if (!Number.isFinite(val) || val <= 0) continue;
            const c = val > 1000 ? Math.round(val / 1000) : Math.round(val);
            if (c >= 20 && c <= 125 && (maxC === null || c > maxC))
                maxC = c;
        }
    } catch (_e) {
    } finally {
        try { en?.close(null); } catch (_e) {}
    }
    return maxC;
}

function readDiskPct(path) {
    try {
        const f = Gio.File.new_for_path(path);
        const info = f.query_filesystem_info('filesystem::size,filesystem::free', null);
        const size = info.get_attribute_uint64('filesystem::size');
        const free = info.get_attribute_uint64('filesystem::free');
        if (!size) return null;
        return Math.round(((size - free) / size) * 100);
    } catch (_e) {
        return null;
    }
}

export class HealthSentinelController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._pollId = 0;
        this._cooldowns = new Map();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
    }

    enable() {
        this._destroyed = false;
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, POLL_SECS, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._check();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _canAlert(key) {
        const last = this._cooldowns.get(key) || 0;
        const now = Date.now();
        if (now - last < COOLDOWN_MS)
            return false;
        this._cooldowns.set(key, now);
        return true;
    }

    _notifyAlert(iconName, title, body, badgeText) {
        const comm = global._shelldeck?.commNotify;
        if (comm && this._settings.get_boolean('comm-notif-enabled')) {
            const shown = comm.show({
                kind: 'system',
                urgent: true,
                iconName,
                title,
                body,
                badgeText,
                durationSec: 6,
            });
            if (shown)
                return;
        }
        try {
            const names = iconName === 'temperature-symbolic'
                ? ['temperature-symbolic', 'sensors-temperature-symbolic', 'dialog-warning-symbolic']
                : [iconName, 'dialog-warning-symbolic'];
            const gicon = Gio.ThemedIcon.new_from_names(names);
            if (!this._notifSource) {
                const src = new MessageTray.Source({
                    title: 'Sentinela de Saúde',
                    icon: gicon,
                });
                src._shelldeckOwn = true;
                src._shelldeckKind = 'system';
                src.connect('destroy', () => {
                    if (this._notifSource === src)
                        this._notifSource = null;
                });
                Main.messageTray.add(src);
                this._notifSource = src;
            } else {
                this._notifSource.icon = gicon;
            }
            const n = new MessageTray.Notification({
                source: this._notifSource,
                title,
                body,
                gicon,
                urgency: MessageTray.Urgency.HIGH,
                isTransient: true,
            });
            this._notifSource.addNotification(n);
        } catch (_e) {
            Main.notify(title, body);
        }
    }

    _check() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('health-sentinel-enabled'))
            return;

        // 1) RAM alta
        const ramLim = this._settings.get_int('health-sentinel-ram-pct') || 88;
        const ram = readRamPct();
        if (ram !== null && ram >= ramLim && this._canAlert('ram')) {
            this._notifyAlert(
                'drive-harddisk-symbolic',
                `Memória RAM em ${ram}%`,
                'Uso elevado de memória detectado. Feche abas ou apps pesados para evitar lentidão.',
                'Saúde'
            );
            return;
        }

        // 2) Temperatura alta CPU/GPU
        const tempLim = this._settings.get_int('health-sentinel-temp-c') || 85;
        const temp = readMaxTempC();
        if (temp !== null && temp >= tempLim && this._canAlert('temp')) {
            this._notifyAlert(
                'temperature-symbolic',
                `Temperatura elevada (${temp}°C)`,
                'CPU/GPU acima do limite configurado no Sentinela de Saúde.',
                'Térmico'
            );
            return;
        }

        // 3) Disco quase cheio
        const diskLim = this._settings.get_int('health-sentinel-disk-pct') || 90;
        const disk = readDiskPct(GLib.get_home_dir()) ?? readDiskPct('/');
        if (disk !== null && disk >= diskLim && this._canAlert('disk')) {
            this._notifyAlert(
                'drive-harddisk-symbolic',
                `Disco quase cheio (${disk}%)`,
                'Libere espaço em ~/Downloads ou na lixeira para manter o sistema rápido.',
                'Armazenamento'
            );
            return;
        }

        // 4) Bateria baixa no Smartphone / Buds (Ecossistema)
        const gal = global._shelldeck?.galaxy?.state;
        if (gal?.s26?.connected && !gal.s26.charging &&
            typeof gal.s26.battery === 'number' && gal.s26.battery > 0 && gal.s26.battery <= 15 &&
            this._canAlert('phone-bat')) {
            const name = gal.s26.name || 'Smartphone';
            this._notifyAlert(
                'battery-caution-symbolic',
                `${name} com bateria em ${gal.s26.battery}%`,
                'Conecte o carregador em breve.',
                'Bateria'
            );
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._notifSource = null;
        this._cooldowns.clear();
    }
}
