// Controles de tela e teclado para o menu de Energia: modo noturno (com temperatura), tema escuro,
// bloqueio de rotação e luz do teclado. Cada linha só aparece se o equipamento oferece o recurso.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {switchRow} from './rows.js';

const KBD = {name: 'org.freedesktop.UPower', path: '/org/freedesktop/UPower/KbdBacklight',
    iface: 'org.freedesktop.UPower.KbdBacklight'};

function schemaSettings(id) {
    const src = Gio.SettingsSchemaSource.get_default();
    return src.lookup(id, true) ? new Gio.Settings({schema_id: id}) : null;
}

export class ScreenControls {
    /** @param {St.BoxLayout} box onde as linhas entram; @param {(text:string)=>void} onSummary resumo para o cabeçalho */
    constructor(box, onSummary) {
        this._box = box;
        this._onSummary = onSummary;
        this._owner = {};

        this._color = schemaSettings('org.gnome.settings-daemon.plugins.color');
        this._iface = schemaSettings('org.gnome.desktop.interface');
        this._touch = schemaSettings('org.gnome.settings-daemon.peripherals.touchscreen');

        if (this._color) {
            this._night = switchRow('Modo noturno', on => this._color.set_boolean('night-light-enabled', on));
            box.add_child(this._night.actor);
            this._tempBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'meny-night-temp'});
            this._tempBox.add_child(new St.Label({text: 'Temperatura da cor (quente ← → neutra)', style_class: 'casa-state'}));
            this._temp = new Slider(0.5);
            this._temp.x_expand = true;
            this._temp.connect('drag-end', () =>
                this._color.set_uint('night-light-temperature', Math.round(1700 + this._temp.value * 3000)));
            this._tempBox.add_child(this._temp);
            box.add_child(this._tempBox);
            this._color.connectObject('changed', () => this.sync(), this._owner);
        }
        if (this._iface) {
            this._dark = switchRow('Tema escuro', on => this._iface.set_string('color-scheme', on ? 'prefer-dark' : 'default'));
            box.add_child(this._dark.actor);
            this._iface.connectObject('changed::color-scheme', () => this.sync(), this._owner);
        }
        if (this._touch) {
            this._rot = switchRow('Bloquear rotação', on => this._touch.set_boolean('orientation-lock', on));
            this._rot.actor.visible = false;
            box.add_child(this._rot.actor);
            this._touch.connectObject('changed::orientation-lock', () => this.sync(), this._owner);
            this._probeAccelerometer();
        }
        this._buildKeyboard();
        this.sync();
    }

    sync() {
        this._night?.set(this._color.get_boolean('night-light-enabled'));
        if (this._tempBox) {
            this._tempBox.visible = this._color.get_boolean('night-light-enabled');
            this._temp.value = (this._color.get_uint('night-light-temperature') - 1700) / 3000;
        }
        this._dark?.set(this._iface.get_string('color-scheme') === 'prefer-dark');
        this._rot?.set(this._touch.get_boolean('orientation-lock'));
        const parts = [];
        if (this._color?.get_boolean('night-light-enabled'))
            parts.push('Noturno');
        if (this._iface?.get_string('color-scheme') === 'prefer-dark')
            parts.push('Escuro');
        if (this._kbdOn)
            parts.push('Teclado');
        this._onSummary(parts.join(' · '));
    }

    _probeAccelerometer() {
        Gio.DBus.system.call('net.hadess.SensorProxy', '/net/hadess/SensorProxy', 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', ['net.hadess.SensorProxy', 'HasAccelerometer']), new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE, 3000, null, (c, r) => {
                try {
                    if (c.call_finish(r).deepUnpack()[0].deepUnpack() && this._rot)
                        this._rot.actor.visible = true;
                } catch (_e) { /* sem acelerômetro */ }
            });
    }

    // luz do teclado (UPower); só aparece se o notebook tiver
    _buildKeyboard() {
        this._kbd = {max: 0, last: 0};
        const call = (method, args, type) => new Promise((resolve, reject) =>
            Gio.DBus.system.call(KBD.name, KBD.path, KBD.iface, method, args, type,
                Gio.DBusCallFlags.NONE, 3000, null, (c, r) => {
                    try { resolve(c.call_finish(r)); } catch (e) { reject(e); }
                }));
        this._kbdRow = switchRow('Luz do teclado', () => {
            call('GetBrightness', null, new GLib.VariantType('(i)')).then(r => {
                const [cur] = r.deepUnpack();
                const next = cur > 0 ? 0 : (this._kbd.last || this._kbd.max);
                return call('SetBrightness', new GLib.Variant('(i)', [next]), null);
            }).catch(e => console.error(`[meny] luz do teclado: ${e.message}`));
        });
        this._kbdRow.actor.visible = false;
        this._box.add_child(this._kbdRow.actor);
        const show = value => {
            this._kbdOn = value > 0;
            this._kbdRow.set(value > 0);
            if (value > 0)
                this._kbd.last = value;
            this.sync();
        };
        call('GetMaxBrightness', null, new GLib.VariantType('(i)')).then(r => {
            [this._kbd.max] = r.deepUnpack();
            if (this._kbd.max <= 0)
                return null;
            this._kbdRow.actor.visible = true;
            this._kbdSub = Gio.DBus.system.signal_subscribe(KBD.name, KBD.iface, 'BrightnessChanged', KBD.path, null,
                Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => show(params.deepUnpack()[0]));
            return call('GetBrightness', null, new GLib.VariantType('(i)')).then(b => show(b.deepUnpack()[0]));
        }).catch(() => {});
    }

    destroy() {
        this._color?.disconnectObject(this._owner);
        this._iface?.disconnectObject(this._owner);
        this._touch?.disconnectObject(this._owner);
        if (this._kbdSub)
            Gio.DBus.system.signal_unsubscribe(this._kbdSub);
        this._kbdSub = 0;
    }
}
