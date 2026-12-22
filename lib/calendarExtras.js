// Extras do calendário: contagem regressiva do próximo compromisso ao lado do
// relógio e campo de "evento rápido" na coluna da agenda.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Calendar from 'resource:///org/gnome/shell/ui/calendar.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import Gio from 'gi://Gio';

import {createEvent, parseQuickEvent} from './quickEvent.js';

const MAX_AHEAD_MIN = 240; // só mostra se o compromisso é nas próximas 4 h

function formatMinutes(min) {
    if (min < 60)
        return `${Math.max(min, 1)} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
}

export class NextEventCountdown {
    constructor({showCountdown = true, remindMinutes = 0} = {}) {
        this._showCountdown = showCountdown;
        this._remindMinutes = remindMinutes;
        this._reminded = new Set();
        this._label = null;
        this._source = null;
        this._timerId = 0;
    }

    enable() {
        const dm = Main.panel.statusArea.dateMenu;
        const clock = dm?._clockDisplay;
        const box = clock?.get_parent();
        if (!box)
            return;

        if (this._showCountdown) {
            this._label = new St.Label({
                style_class: 'meny-countdown',
                y_align: Clutter.ActorAlign.CENTER,
                visible: false,
            });
            this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            box.insert_child_above(this._label, clock);
        }

        this._source = new Calendar.DBusEventSource();
        this._source.connectObject('changed', () => this._update(), this);
        this._refresh();
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _refresh() {
        // faixa fixa (de hoje até daqui a 3 dias): a fonte de eventos só recarrega
        // quando o dia muda, em vez de a cada 30 s
        const now = new Date();
        const begin = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const end = new Date(begin.getTime() + 3 * 86400 * 1000);
        this._source?.requestRange(begin, end);
        this._update();
    }

    _update() {
        if (!this._source)
            return;
        const now = new Date();
        const events = this._source
            .getEvents(new Date(now.getFullYear(), now.getMonth(), now.getDate()),
                new Date(now.getTime() + 36 * 3600 * 1000))
            .filter(e => !e.allDay && e.end > now)
            .sort((a, b) => a.date - b.date);
        this._remind(events, now);
        if (!this._label)
            return;
        const next = events[0];
        if (!next) {
            this._label.visible = false;
            return;
        }
        const mins = Math.ceil((next.date - now) / 60000);
        if (mins > MAX_AHEAD_MIN) {
            this._label.visible = false;
            return;
        }
        const title = next.summary.length > 22 ? `${next.summary.slice(0, 21)}…` : next.summary;
        this._label.text = mins <= 0 ? `${title} · agora` : `${title} · ${formatMinutes(mins)}`;
        this._label.visible = true;
    }

    // Lembrete estilizado: origem "Agenda", ícone de calendário, título do
    // compromisso em destaque, horário e quanto falta; botão abre o Calendário.
    _remind(events, now) {
        const lead = this._remindMinutes;
        if (lead <= 0)
            return;
        for (const e of events) {
            const mins = Math.ceil((e.date - now) / 60000);
            const key = `${e.id ?? e.summary}|${e.date.getTime()}`;
            if (mins > lead || mins < -1 || this._reminded.has(key))
                continue;
            this._reminded.add(key);
            const hour = e.date.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
            this._notify(e.summary || 'Compromisso',
                mins <= 0 ? `Começando agora · ${hour}` : `Começa em ${formatMinutes(mins)} · ${hour}`);
        }
        if (this._reminded.size > 200)
            this._reminded.clear();
    }

    _notify(title, body) {
        try {
            if (!this._notifSource) {
                this._notifSource = new MessageTray.Source({title: 'Agenda', iconName: 'x-office-calendar-symbolic'});
                this._notifSource.connect('destroy', () => (this._notifSource = null));
                Main.messageTray.add(this._notifSource);
            }
            const open = () => Gio.DesktopAppInfo.new('org.gnome.Calendar.desktop')?.launch([], null);
            const n = new MessageTray.Notification({
                source: this._notifSource,
                title,
                body,
                iconName: 'x-office-calendar-symbolic',
                urgency: MessageTray.Urgency.HIGH,
            });
            n.connect('activated', open);
            n.addAction('Abrir agenda', open);
            this._notifSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] lembrete: ${e.message}`);
            Main.notify(title, body);
        }
    }

    destroy() {
        this._notifSource?.destroy();
        this._notifSource = null;
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        this._source?.disconnectObject(this);
        this._source?.destroy();
        this._source = null;
        this._label?.destroy();
        this._label = null;
    }
}

export class QuickEventEntry {
    /** @param {St.BoxLayout} parent coluna da agenda */
    constructor(parent) {
        this._parent = parent;
        this._box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'meny-quick-event',
        });
        this._entry = new St.Entry({
            hint_text: 'Novo evento: reunião amanhã 14h',
            can_focus: true,
            x_expand: true,
            style_class: 'meny-quick-entry',
        });
        this._status = new St.Label({style_class: 'meny-quick-status', visible: false});
        this._box.add_child(this._entry);
        this._box.add_child(this._status);
        parent.add_child(this._box);

        this._entry.clutter_text.connect('activate', () => this._submit());
    }

    _say(text, error = false) {
        this._status.text = text;
        this._status.visible = !!text;
        if (error)
            this._status.add_style_class_name('meny-quick-error');
        else
            this._status.remove_style_class_name('meny-quick-error');
        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 6, () => {
            this._hideId = 0;
            this._status.visible = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    async _submit() {
        const text = this._entry.text.trim();
        if (!text)
            return;
        const ev = parseQuickEvent(text);
        if (!ev) {
            this._say('Não entendi. Ex.: reunião amanhã 14h', true);
            return;
        }
        this._entry.reactive = false;
        try {
            await createEvent(ev);
            const when = ev.allDay
                ? ev.start.toLocaleDateString('pt-BR', {day: '2-digit', month: '2-digit'})
                : ev.start.toLocaleString('pt-BR', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'});
            this._say(`Criado: ${ev.title} · ${when}`);
            this._entry.text = '';
        } catch (e) {
            console.error(`[meny] evento rápido: ${e.message}`);
            this._say(`Não foi possível criar: ${e.message}`, true);
        } finally {
            this._entry.reactive = true;
        }
    }

    destroy() {
        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = 0;
        this._box.destroy();
    }
}
