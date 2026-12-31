// Modo de energia em trilho segmentado direto (1 clique): Eco | Balanceado | Desempenho.
// Comunica-se com PowerProfiles via D-Bus.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {makeSegmentedBar} from './card.js';

const NAME = 'net.hadess.PowerProfiles';
const PATH = '/net/hadess/PowerProfiles';
const PROFILES = {
    'power-saver': ['Eco', 'power-profile-power-saver-symbolic', 'Economia de energia'],
    'balanced': ['Balanceado', 'power-profile-balanced-symbolic', 'Modo balanceado'],
    'performance': ['Desempenho', 'power-profile-performance-symbolic', 'Alto desempenho'],
};
const ORDER = ['power-saver', 'balanced', 'performance'];

export class PowerProfileRow {
    constructor(parentBox, onHover = null) {
        this._active = null;
        this._available = [];
        this._onHover = onHover;
        this._destroyed = false;
        this._seg = null;
        this._container = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
        });
        parentBox.add_child(this._container);
        this._sub = Gio.DBus.system.signal_subscribe(NAME, 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            PATH, null, Gio.DBusSignalFlags.NONE, () => this.read());
        this.read();
    }

    read() {
        if (this._destroyed)
            return;
        Gio.DBus.system.call(NAME, PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [NAME]), new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 3000, null,
            (c, r) => {
                if (this._destroyed)
                    return;
                try {
                    const [props] = c.call_finish(r).deepUnpack();
                    this._active = props.ActiveProfile?.deepUnpack() ?? null;
                    const avail = (props.Profiles?.deepUnpack() ?? [])
                        .map(p => p.Profile?.deepUnpack()).filter(Boolean);
                    this._available = [
                        ...ORDER.filter(id => avail.includes(id)),
                        ...avail.filter(id => !ORDER.includes(id)),
                    ];
                    this._render();
                } catch (_e) {
                    this._container.visible = false; // sem o serviço de perfis de energia
                }
            });
    }

    _render() {
        if (this._destroyed)
            return;
        this._container.visible = this._available.length > 0;
        if (!this._available.length)
            return;
        const sig = this._available.join('|');
        if (this._seg && this._renderedSig === sig) {
            this._seg.setActive(this._active);
            return;
        }
        this._renderedSig = sig;
        this._onHover?.(null);
        this._container.destroy_all_children();
        const items = this._available.map(id => {
            const [label, icon, hint] = PROFILES[id] ?? [id, 'preferences-system-symbolic', id];
            return {id, label, icon, hint};
        });
        this._seg = makeSegmentedBar(items, {
            activeId: this._active,
            onChange: id => this._choose(id),
            onHover: this._onHover,
        });
        this._container.add_child(this._seg.actor);
    }

    _choose(id) {
        if (this._destroyed)
            return;
        this._active = id;
        this._onHover?.(null);
        Gio.DBus.system.call(NAME, PATH, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [NAME, 'ActiveProfile', new GLib.Variant('s', id)]), null,
            Gio.DBusCallFlags.NONE, 3000, null, () => this.read());
    }

    collapse() {
        // Mantido para compatibilidade com PowerApplet.onOpen()
    }

    destroy() {
        this._destroyed = true;
        if (this._sub)
            Gio.DBus.system.signal_unsubscribe(this._sub);
        this._sub = 0;
    }
}
