// Evento rápido: interpreta frases como "reunião amanhã 14h" e cria o
// compromisso na agenda padrão (Evolution Data Server).
import EDataServer from 'gi://EDataServer';
import ECal from 'gi://ECal';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import ICalGLib from 'gi://ICalGLib';

Gio._promisify(EDataServer.SourceRegistry, 'new', 'new_finish');
Gio._promisify(ECal.Client, 'connect', 'connect_finish');
Gio._promisify(ECal.Client.prototype, 'create_object', 'create_object_finish');

const WEEKDAYS = {
    domingo: 0, segunda: 1, terca: 2, 'terça': 2, quarta: 3, quinta: 4,
    sexta: 5, sabado: 6, 'sábado': 6,
};

const strip = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

/**
 * @param {string} input texto digitado
 * @param {Date} now referência (para testes)
 * @returns {{title: string, start: Date, end: Date, allDay: boolean}|null}
 */
export function parseQuickEvent(input, now = new Date()) {
    let text = ` ${input.trim()} `;
    if (!input.trim())
        return null;

    // ---- duração ("por 2h", "por 30 min") ----
    let durationMin = 60;
    const dur = text.match(/\spor\s+(\d+)\s*(h|hora|horas|min|minutos)\b/i);
    if (dur) {
        durationMin = parseInt(dur[1], 10) * (/^h/i.test(dur[2]) ? 60 : 1);
        text = text.replace(dur[0], ' ');
    }

    // ---- hora ("14h", "14:30", "14h30", "às 9") ----
    let hour = null;
    let minute = 0;
    let m = text.match(/\s(?:[aà]s\s+)?(\d{1,2})[:h](\d{2})\b/i);
    if (!m)
        m = text.match(/\s(?:[aà]s\s+)?(\d{1,2})\s*h(?:s|oras?)?\b/i);
    if (!m)
        m = text.match(/\s[aà]s\s+(\d{1,2})\b/i);
    if (m) {
        hour = parseInt(m[1], 10);
        minute = m[2] ? parseInt(m[2], 10) : 0;
        if (hour > 23 || minute > 59)
            return null;
        text = text.replace(m[0], ' ');
    }

    // ---- data ----
    const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let date = null;
    const plain = strip(text.toLowerCase());

    const dm = text.match(/\s(?:dia\s+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (dm) {
        let year = dm[3] ? parseInt(dm[3], 10) : now.getFullYear();
        if (year < 100)
            year += 2000;
        date = new Date(year, parseInt(dm[2], 10) - 1, parseInt(dm[1], 10));
        if (!dm[3] && date < day0)
            date = new Date(year + 1, date.getMonth(), date.getDate());
        text = text.replace(dm[0], ' ');
    } else if (/\sdepois de amanha\b/.test(plain)) {
        date = new Date(day0);
        date.setDate(date.getDate() + 2);
        text = text.replace(/\sdepois de amanh[ãa](?=\s)/i, ' ');
    } else if (/\samanha\b/.test(plain)) {
        date = new Date(day0);
        date.setDate(date.getDate() + 1);
        text = text.replace(/\samanh[ãa](?=\s)/i, ' ');
    } else if (/\shoje\b/.test(plain)) {
        date = new Date(day0);
        text = text.replace(/\shoje\b/i, ' ');
    } else {
        for (const [name, wd] of Object.entries(WEEKDAYS)) {
            const re = new RegExp(`\\s(?:na\\s|no\\s|nesta\\s|neste\\s)?${strip(name)}(?:-feira)?\\b`, 'i');
            const hit = plain.match(re);
            if (hit) {
                date = new Date(day0);
                let delta = (wd - day0.getDay() + 7) % 7;
                if (delta === 0 && (hour === null || new Date(day0).setHours(hour, minute) <= now.getTime()))
                    delta = 7;
                date.setDate(date.getDate() + delta);
                // remove a palavra equivalente do texto original (com acento)
                const orig = new RegExp(`\\s(?:na\\s|no\\s|nesta\\s|neste\\s)?${name}(?:-feira)?\\b`, 'i');
                text = text.replace(orig, ' ');
                text = text.replace(re, ' ');
                break;
            }
        }
    }

    // ---- título ----
    const title = text.replace(/\s+(para|em|dia|às|as|a)\s*$/i, ' ')
        .replace(/\s+/g, ' ').trim();
    if (!title)
        return null;
    const nice = title.charAt(0).toUpperCase() + title.slice(1);

    // ---- montagem ----
    if (hour === null) {
        const d = date ?? day0;
        const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        return {title: nice, start, end: new Date(start.getTime() + 86400000), allDay: true};
    }
    let d = date;
    if (!d) {
        d = new Date(day0);
        if (new Date(day0).setHours(hour, minute) <= now.getTime())
            d.setDate(d.getDate() + 1);
    }
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute);
    return {title: nice, start, end: new Date(start.getTime() + durationMin * 60000), allDay: false};
}

function icalTime(date, allDay) {
    const ts = Math.floor(date.getTime() / 1000);
    if (allDay) {
        const t = ICalGLib.Time.new_null_time();
        t.set_date(date.getFullYear(), date.getMonth() + 1, date.getDate());
        t.set_is_date(true);
        return t;
    }
    return ICalGLib.Time.new_from_timet_with_zone(ts, false, ICalGLib.Timezone.get_utc_timezone());
}

/** Cria o evento na agenda padrão; devolve o UID. */
export async function createEvent({title, start, end, allDay}) {
    const registry = await EDataServer.SourceRegistry.new(null);
    const source = registry.ref_default_calendar();
    const client = await ECal.Client.connect(source, ECal.ClientSourceType.EVENTS, 30, null);

    const comp = ICalGLib.Component.new_vevent();
    comp.set_uid(GLib.uuid_string_random());
    comp.set_summary(title);
    comp.set_dtstamp(ICalGLib.Time.new_current_with_zone(ICalGLib.Timezone.get_utc_timezone()));
    comp.set_dtstart(icalTime(start, allDay));
    comp.set_dtend(icalTime(end, allDay));

    const [uid] = await client.create_object(comp, ECal.OperationFlags.NONE, null);
    return uid;
}
