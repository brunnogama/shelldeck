// Caffeine embutido: impede que a tela apague, bloqueie ou o sistema
// suspenda por inatividade, enquanto o Meny estiver ligado.
// (Pede ao gerenciador de sessão do GNOME uma "inibição de ociosidade".)
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const INHIBIT_IDLE = 8;

export class Caffeine {
    constructor(settings) {
        this._settings = settings;
        this._cookie = 0;
        this._settings.connectObject('changed::caffeine-always', () => this._sync(), this);
    }

    get active() {
        return this._cookie !== 0;
    }

    enable() {
        this._sync();
    }

    _sync() {
        if (this._settings.get_boolean('caffeine-always'))
            this._inhibit();
        else
            this._uninhibit();
    }

    _inhibit() {
        if (this._cookie)
            return;
        try {
            const res = Gio.DBus.session.call_sync(
                'org.gnome.SessionManager', '/org/gnome/SessionManager',
                'org.gnome.SessionManager', 'Inhibit',
                new GLib.Variant('(susu)', ['shelldeck-caffeine', 0, 'Tela sempre ligada (ShellDeck)', INHIBIT_IDLE]),
                new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, 5000, null);
            [this._cookie] = res.deepUnpack();
        } catch (e) {
            console.error(`[meny] caffeine: ${e.message}`);
        }
    }

    _uninhibit() {
        if (!this._cookie)
            return;
        try {
            Gio.DBus.session.call_sync(
                'org.gnome.SessionManager', '/org/gnome/SessionManager',
                'org.gnome.SessionManager', 'Uninhibit',
                new GLib.Variant('(u)', [this._cookie]), null,
                Gio.DBusCallFlags.NONE, 5000, null);
        } catch (e) {
            console.error(`[meny] caffeine (liberar): ${e.message}`);
        }
        this._cookie = 0;
    }

    disable() {
        this._settings.disconnectObject(this);
        this._uninhibit();
    }
}
