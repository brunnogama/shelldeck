// Compromissos dos próximos dias, direto do servidor de calendário do GNOME Shell.
// O servidor guarda UM intervalo de tempo para todos os clientes; quando o calendário do relógio troca de mês,
// os eventos fora dele são "removidos" para todo mundo. Por isso o Meny guarda a própria cópia: pede o
// intervalo da semana de tempos em tempos (sem atrapalhar o calendário aberto) e ignora as remoções.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const NAME = 'org.gnome.Shell.CalendarServer';
const PATH = '/org/gnome/Shell/CalendarServer';
const IFACE = 'org.gnome.Shell.CalendarServer';

export class WeekEvents {
    /**
     * @param {number} days quantos dias à frente
     * @param {() => void} onChange chamado quando a lista muda
     * @param {() => boolean} [busy] true enquanto o calendário do relógio está aberto
     */
    constructor(days, onChange, busy = () => false) {
        this._days = days;
        this._onChange = onChange;
        this._busy = busy;
        this._events = [];
        this._pending = new Map();
        this._sub = 0;
        this._timer = 0;
        this._swapId = 0;
    }

    get events() {
        return this._events;
    }

    start() {
        this._sub = Gio.DBus.session.signal_subscribe(NAME, IFACE, 'EventsAddedOrUpdated', PATH, null,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => this._collect(params));
        this.refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _collect(params) {
        const [list] = params.deepUnpack();
        for (const item of list) {
            const [id, summary, start, end] = item;
            const s = Number(start) * 1000, e = Number(end) * 1000;
            const d = new Date(s);
            const allDay = d.getHours() === 0 && d.getMinutes() === 0 && (e - s) % 86400000 === 0 && e > s;
            this._pending.set(id, {id, summary, date: d, end: new Date(e), allDay});
        }
    }

    refresh() {
        if (this._busy())
            return;
        const now = new Date();
        const begin = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const end = new Date(begin.getTime() + (this._days + 1) * 86400 * 1000);
        this._pending = new Map();
        Gio.DBus.session.call(NAME, PATH, IFACE, 'SetTimeRange',
            new GLib.Variant('(xxb)', [Math.floor(begin / 1000), Math.floor(end / 1000), true]), null,
            Gio.DBusCallFlags.NONE, 5000, null, (c, r) => {
                try {
                    c.call_finish(r);
                } catch (_e) {
                    return;
                }
                if (this._swapId)
                    GLib.source_remove(this._swapId);
                // dá tempo do servidor mandar os eventos e então troca a lista
                this._swapId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                    this._swapId = 0;
                    this._events = [...this._pending.values()].sort((a, b) => a.date - b.date);
                    this._onChange();
                    return GLib.SOURCE_REMOVE;
                });
            });
    }

    destroy() {
        if (this._sub)
            Gio.DBus.session.signal_unsubscribe(this._sub);
        this._sub = 0;
        if (this._timer)
            GLib.source_remove(this._timer);
        if (this._swapId)
            GLib.source_remove(this._swapId);
        this._timer = this._swapId = 0;
    }
}
