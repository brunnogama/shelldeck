// Aviso de conexão Bluetooth na névoa royal: escuta o BlueZ e entrega ícone,
// nome e bateria do aparelho para a ChargingMistController desenhar.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// o BlueZ/UPower costuma publicar a bateria um pouco depois do "Connected"
const SETTLE_MS = 1200;

function call(dest, path, iface, method, params, cancellable) {
    return new Promise((resolve, reject) => {
        Gio.DBus.system.call(dest, path, iface, method, params, null,
            Gio.DBusCallFlags.NONE, 3000, cancellable, (conn, res) => {
                try {
                    resolve(conn.call_finish(res).recursiveUnpack());
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export class BluetoothMistController {
    constructor(settings, mist) {
        this._settings = settings;
        this._mist = mist;
        this._cancellable = null;
        this._subId = 0;
        this._pending = new Map(); // caminho do aparelho -> id do timeout
        this._gen = new Map();     // caminho do aparelho -> geração da conexão
    }

    enable() {
        this._cancellable = new Gio.Cancellable();
        this._subId = Gio.DBus.system.signal_subscribe('org.bluez', 'org.freedesktop.DBus.Properties',
            'PropertiesChanged', null, null, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, path, _iface, _signal, params) => {
                const [iface, changed] = params.recursiveUnpack();
                if (iface === 'org.bluez.Device1' && 'Connected' in changed)
                    this._onConnected(path, changed.Connected);
            });
    }

    _onConnected(path, connected) {
        this._cancel(path);
        const gen = (this._gen.get(path) ?? 0) + 1;
        this._gen.set(path, gen);
        if (!connected) {
            this._mist.forgetDevice(path);
            return;
        }
        if (!this._settings.get_boolean('bluetooth-mist-enabled'))
            return;
        // Evita o OSD de volume duplicado ao conectar fones Bluetooth (mantém apenas o cartão inferior)
        try { global._shelldeck?.hudOsd?.suppressVolumeBriefly?.(3500); } catch (_e) {}
        this._pending.set(path, GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._pending.delete(path);
            this._announce(path, gen).catch(e => {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.error(`[meny] bluetoothMist: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        }));
    }

    async _announce(path, gen) {
        const cancellable = this._cancellable;
        const stale = () => cancellable.is_cancelled() || this._gen.get(path) !== gen;
        const getAll = async iface => {
            const [props] = await call('org.bluez', path, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [iface]), cancellable);
            return props;
        };
        const device = await getAll('org.bluez.Device1');
        if (stale() || !device.Connected || !device.Paired)
            return;

        let pct = null;
        try {
            pct = (await getAll('org.bluez.Battery1')).Percentage ?? null;
        } catch (_e) { /* aparelho sem Battery1 */ }
        if (stale())
            return;
        pct ??= await this._upowerPercentage(device.Address, cancellable);

        if (stale())
            return;
        this._mist.showDevice({
            path,
            name: device.Alias || device.Name || 'Bluetooth',
            icon: device.Icon || 'bluetooth',
            pct,
        });
    }

    async _upowerPercentage(address, cancellable) {
        const UPOWER = 'org.freedesktop.UPower';
        try {
            const [paths] = await call(UPOWER, '/org/freedesktop/UPower', UPOWER,
                'EnumerateDevices', null, cancellable);
            for (const path of paths) {
                const [props] = await call(UPOWER, path, 'org.freedesktop.DBus.Properties', 'GetAll',
                    new GLib.Variant('(s)', [`${UPOWER}.Device`]), cancellable);
                if (props.Serial?.toUpperCase() === address?.toUpperCase() && props.Percentage > 0)
                    return Math.round(props.Percentage);
            }
        } catch (_e) { /* sem UPower: o aviso sai sem a bateria */ }
        return null;
    }

    _cancel(path) {
        const id = this._pending.get(path);
        if (id)
            GLib.source_remove(id);
        this._pending.delete(path);
    }

    destroy() {
        this._cancellable?.cancel();
        if (this._subId)
            Gio.DBus.system.signal_unsubscribe(this._subId);
        this._subId = 0;
        for (const path of [...this._pending.keys()])
            this._cancel(path);
        this._gen.clear();
    }
}
