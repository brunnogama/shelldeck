// Modo de energia como menu suspenso numa linha só: mostra o modo atual; ao abrir, lista as opções
// e, ao escolher uma, volta a ficar numa linha (PowerProfiles via D-Bus, sem o bloco do GNOME).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {makeExpander} from './expander.js';

const NAME = 'net.hadess.PowerProfiles';
const PATH = '/net/hadess/PowerProfiles';
const LABELS = {
    'performance': ['Desempenho', 'power-profile-performance-symbolic'],
    'balanced': ['Balanceado', 'power-profile-balanced-symbolic'],
    'power-saver': ['Economia de energia', 'power-profile-power-saver-symbolic'],
};

export class PowerProfileRow {
    constructor(parentBox) {
        this._active = null;
        this._available = [];
        this._exp = makeExpander('Modo de energia', 'power-profile-balanced-symbolic');
        this._exp.actor.visible = false;
        parentBox.add_child(this._exp.actor);
        this._sub = Gio.DBus.system.signal_subscribe(NAME, 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
            PATH, null, Gio.DBusSignalFlags.NONE, () => this.read());
        this.read();
    }

    read() {
        Gio.DBus.system.call(NAME, PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [NAME]), new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 3000, null,
            (c, r) => {
                try {
                    const [props] = c.call_finish(r).deepUnpack();
                    this._active = props.ActiveProfile?.deepUnpack() ?? null;
                    this._available = (props.Profiles?.deepUnpack() ?? [])
                        .map(p => p.Profile?.deepUnpack()).filter(Boolean);
                    this._render();
                } catch (_e) {
                    this._exp.actor.visible = false; // sem o serviço de perfis de energia
                }
            });
    }

    _render() {
        this._exp.actor.visible = this._available.length > 0;
        const [label] = LABELS[this._active] ?? [this._active ?? '—'];
        this._exp.setDetail(label);
        this._exp.content.destroy_all_children();
        for (const id of this._available) {
            const [text, icon] = LABELS[id] ?? [id, 'preferences-system-symbolic'];
            const row = new St.Button({style_class: 'meny-expander-option', can_focus: true, x_expand: true});
            const box = new St.BoxLayout({x_expand: true, style_class: 'meny-expander-row'});
            box.add_child(new St.Icon({icon_name: icon, icon_size: 16, y_align: Clutter.ActorAlign.CENTER}));
            box.add_child(new St.Label({text, y_align: Clutter.ActorAlign.CENTER, x_expand: true}));
            if (id === this._active)
                box.add_child(new St.Icon({icon_name: 'object-select-symbolic', icon_size: 16}));
            row.set_child(box);
            row.connect('clicked', () => this._choose(id));
            this._exp.content.add_child(row);
        }
    }

    _choose(id) {
        this._exp.setOpen(false);
        Gio.DBus.system.call(NAME, PATH, 'org.freedesktop.DBus.Properties', 'Set',
            new GLib.Variant('(ssv)', [NAME, 'ActiveProfile', new GLib.Variant('s', id)]), null,
            Gio.DBusCallFlags.NONE, 3000, null, () => this.read());
    }

    collapse() {
        this._exp.setOpen(false);
    }

    destroy() {
        if (this._sub)
            Gio.DBus.system.signal_unsubscribe(this._sub);
        this._sub = 0;
    }
}
