// Applet Agenda: ícone de calendário com os compromissos da semana e avisos de compromisso.
//  - o ícone fica na barra enquanto houver compromissos nos próximos 7 dias;
//  - avisos com antecedência (ex.: 1 dia antes): notificação (e o ícone já está lá);
//  - aviso "urgente" (padrão 15 min antes): o ícone PULSA até você clicar em "Ciente";
//  - ao clicar: o próximo compromisso e todos os marcados para os próximos 7 dias.
import Clutter from 'gi://Clutter';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {publishGdmStatus} from './gdmStatusSync.js';
import {openNewEvent} from './newEvent.js';
import {WeekEvents} from './weekEvents.js';

const TICK_SECONDS = 20;
const DAYS_AHEAD = 7;
const DOW = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

function fmtLeft(min) {
    if (min <= 0)
        return 'agora';
    if (min < 60)
        return `em ${min} min`;
    if (min < 1440) {
        const h = Math.floor(min / 60), m = min % 60;
        return m ? `em ${h} h ${m} min` : `em ${h} h`;
    }
    const d = Math.floor(min / 1440);
    return d === 1 ? 'amanhã' : `em ${d} dias`;
}

export const AgendaApplet = GObject.registerClass(
class AgendaApplet extends Applet {
    _init(ctx) {
        super._init('agenda', 'Agenda');
        this._settings = ctx.settings;
        this._ctx = ctx;
        this._events = [];
        this._seen = new Set();      // avisos antecipados já vistos (chave id|início|antecedência)
        this._notified = new Set();  // avisos já enviados como notificação
        this._alerts = [];
        this._destroyed = false;
        this._pulsing = false;

        this._icon = new St.Icon({icon_name: 'x-office-calendar-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);

        this._card = this.addWidget(new MenuCard({iconName: 'x-office-calendar-symbolic', title: 'Agenda', detail: ''}));
        this._card.addAction('list-add-symbolic', 'Novo evento', () => {
            this.menu.close(false);
            openNewEvent();
        });
        this._card.addAction('x-office-calendar-symbolic', 'Abrir Calendário', () => {
            this.menu.close(false);
            this._openCalendarApp();
        });

        this._ack = new St.Button({
            label: 'Ciente · dispensar alerta',
            style_class: 'button sd-sess-pill sd-sess-confirm-danger agenda-ack',
            can_focus: true,
            x_expand: true,
            visible: false,
        });
        this._ack.connect('clicked', () => this._acknowledgeAll());
        this.addWidget(this._ack);

        // Pílulas de filtro: Próximos 7 dias · Hoje
        this._agendaFilter = 'week';
        const filterRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true});
        filterRow.layout_manager.homogeneous = true;
        this._agendaFilterBtns = new Map();
        for (const [id, lbl] of [['week', 'Próximos 7 dias'], ['today', 'Hoje']]) {
            const b = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === 'week' ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._agendaFilter = id;
                for (const [k, btn] of this._agendaFilterBtns) {
                    if (k === id) btn.add_style_class_name('sd-cc-pill-on');
                    else btn.remove_style_class_name('sd-cc-pill-on');
                }
                this._renderList();
            });
            filterRow.add_child(b);
            this._agendaFilterBtns.set(id, b);
        }
        this.addWidget(filterRow);

        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-list'});
        const scroll = new St.ScrollView({x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true, style_class: 'agenda-scroll meny-thin-scroll', style: 'max-height: 400px;'});
        scroll.set_child(this._list);
        this.addWidget(scroll);

        this._week = new WeekEvents(DAYS_AHEAD, () => this._recompute(),
            () => !!Main.panel.statusArea.dateMenu?.menu?.isOpen);
        this._week.start();
        this._settings.connectObject(
            'changed::agenda-avisos', () => this._recompute(),
            'changed::agenda-urgente', () => this._recompute(), this);
        // reavalia os avisos com frequência (a lista de eventos em si é atualizada a cada minuto)
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._recompute();
            return GLib.SOURCE_CONTINUE;
        });
    }

    afterPlace() {
        this._syncVisible();
    }

    // ---------------- configuração ----------------
    get _urgent() {
        return this._settings.get_int('agenda-urgente');
    }

    get _leads() {
        const list = new Set(this._settings.get_strv('agenda-avisos').map(Number).filter(n => n > 0));
        if (this._urgent > 0)
            list.add(this._urgent);
        return [...list].sort((a, b) => b - a);
    }

    _acked() {
        return new Set(this._settings.get_strv('agenda-ciente'));
    }

    _key(e) {
        return `${e.id ?? e.summary}|${e.date.getTime()}`;
    }

    // ---------------- dados ----------------
    _recompute() {
        if (this._destroyed || !this._week)
            return;
        const now = new Date();
        const limit = new Date(now.getTime() + DAYS_AHEAD * 86400 * 1000);
        this._events = this._week.events
            .filter(e => e.end > now && e.date < limit)
            .sort((a, b) => a.date - b.date);

        const nextEv = this._events.find(e => e.date >= now && (e.date - now) <= 24 * 3600_000);
        const evSig = nextEv ? `${nextEv.date.getTime()}|${nextEv.end.getTime()}` : 'none';
        if (evSig !== this._lastGdmEvSig) {
            this._lastGdmEvSig = evSig;
            if (this._settings?.get_boolean('gdm-show-agenda') === false) {
                publishGdmStatus({nextEvent: null});
            } else if (nextEv) {
                const hh = String(nextEv.date.getHours()).padStart(2, '0');
                const mm = String(nextEv.date.getMinutes()).padStart(2, '0');
                publishGdmStatus({
                    nextEvent: {
                        time: `${hh}:${mm}`,
                        endTs: nextEv.end.getTime(),
                        ts: Date.now(),
                    },
                });
            } else {
                publishGdmStatus({nextEvent: null});
            }
        }

        const leads = this._leads;
        const urgent = this._urgent;
        const acked = this._acked();
        const alerts = [];
        for (const e of this._events) {
            // Eventos de dia inteiro ou já iniciados há mais de 5 min não viram alerta urgente piscando o dia inteiro
            const isAllDay = Boolean(e.allDay) ||
                ((e.end - e.date) >= 23 * 3600 * 1000 && e.date.getHours() === 0 && e.date.getMinutes() === 0);
            if (isAllDay)
                continue;
            const mins = Math.ceil((e.date - now) / 60000);
            if (mins < -5)
                continue;
            const key = this._key(e);
            // avisos pela antecedência: o mais urgente já atingido
            const reached = leads.filter(l => mins <= l);
            if (!reached.length)
                continue;
            const lead = Math.min(...reached);
            const isUrgent = urgent > 0 && lead <= urgent;
            if (isUrgent && acked.has(key))
                continue;
            if (!isUrgent && this._seen.has(`${key}|${lead}`))
                continue;
            alerts.push({e, mins, key, lead, urgent: isUrgent});
            // notificação estilizada, uma vez por aviso
            const nk = `${key}|${lead}`;
            if (!this._notified.has(nk)) {
                this._notified.add(nk);
                this._notify(e, mins, isUrgent);
            }
        }
        this._alerts = alerts;
        this._syncVisible();
        if (this.menu.isOpen)
            this._renderList();
    }

    _syncVisible() {
        // sempre visível enquanto houver compromissos nos próximos 7 dias; só o aviso urgente pulsa
        const any = this._events.length > 0 || this._alerts.length > 0 || this.menu.isOpen;
        this.container.visible = any;
        const urgent = this._alerts.some(a => a.urgent);
        this._setPulse(urgent);
        if (urgent)
            this._icon.add_style_class_name('agenda-urgent');
        else
            this._icon.remove_style_class_name('agenda-urgent');
    }

    _setPulse(on) {
        if (on === this._pulsing)
            return;
        this._pulsing = on;
        this._icon.remove_all_transitions();
        this._icon.opacity = 255;
        if (on) {
            this._icon.ease({opacity: 70, duration: 650, mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                repeatCount: -1, autoReverse: true});
        }
    }

    // ---------------- menu ----------------
    onOpen() {
        // abrir o menu "vê" os avisos antecipados; os urgentes continuam até o "Ciente"
        for (const a of this._alerts) {
            if (!a.urgent)
                this._seen.add(`${a.key}|${a.lead}`);
        }
        this._renderList();
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen)
            this._recompute();
    }

    _acknowledgeAll() {
        const acked = this._acked();
        for (const a of this._alerts) {
            if (a.urgent)
                acked.add(a.key);
        }
        // guarda só os do período atual
        const keep = [...acked].filter(k => Number(k.split('|').pop()) > Date.now() - 2 * 86400 * 1000);
        this._settings.set_strv('agenda-ciente', keep);
        this._recompute();
    }

    _renderList() {
        const now = new Date();
        this._list.destroy_all_children();
        const urgents = this._alerts.filter(a => a.urgent);
        this._ack.visible = urgents.length > 0;
        const next = this._events.find(e => e.date > now) ?? this._events[0];
        this._card.setActive(this._events.length > 0);
        this._card.setDetail(next ? `Próximo: ${next.summary}` : 'Nenhum compromisso nos próximos 7 dias');

        const todayKey = now.toDateString();
        const visibleEvents = this._agendaFilter === 'today'
            ? this._events.filter(e => e.date.toDateString() === todayKey || (e.date < now && e.end > now))
            : this._events;

        if (!visibleEvents.length) {
            this._list.add_child(new St.Label({
                text: this._agendaFilter === 'today' ? 'Nenhum compromisso restante para hoje.' : 'Nada marcado para os próximos 7 dias.',
                style_class: 'sd-devports-empty',
            }));
            return;
        }
        let lastDay = '';
        for (const e of visibleEvents) {
            const dayKey = e.date.toDateString();
            if (dayKey !== lastDay) {
                lastDay = dayKey;
                const today = todayKey === dayKey;
                const tomorrow = new Date(Date.now() + 86400000).toDateString() === dayKey;
                const label = today ? 'Hoje' : tomorrow ? 'Amanhã' :
                    `${DOW[e.date.getDay()]}, ${`${e.date.getDate()}`.padStart(2, '0')}/${`${e.date.getMonth() + 1}`.padStart(2, '0')}`;
                this._list.add_child(new St.Label({text: label, style_class: 'agenda-day'}));
            }
            const isNext = e === next;
            const urgent = urgents.some(a => a.key === this._key(e));
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
            if (isNext)
                row.add_style_class_name('sd-cc-row-active');
            if (urgent)
                row.add_style_class_name('agenda-urgent-row');

            const timePill = new St.Bin({
                style_class: 'sd-agenda-time-pill',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Label({
                    text: e.allDay ? 'Dia todo' : e.date.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'}),
                    style_class: 'sd-agenda-time-lbl',
                }),
            });
            row.add_child(timePill);

            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'agenda-info'});
            const title = new St.Label({text: e.summary || '(sem título)', style_class: 'sd-cc-title'});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(title);
            const mins = Math.ceil((e.date - now) / 60000);
            if (!e.allDay)
                col.add_child(new St.Label({text: fmtLeft(mins), style_class: 'sd-cc-sub'}));
            row.add_child(col);
            this._list.add_child(row);
        }
    }

    // ---------------- notificação estilizada ----------------
    _notify(e, mins, urgent) {
        if (!this._settings.get_boolean('agenda-notificar'))
            return;
        try {
            if (!this._src) {
                this._src = new MessageTray.Source({title: 'Agenda', iconName: 'x-office-calendar-symbolic'});
                this._src.connect('destroy', () => (this._src = null));
                Main.messageTray.add(this._src);
            }
            const hour = e.date.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'});
            const n = new MessageTray.Notification({
                source: this._src, title: e.summary || 'Compromisso',
                body: `${fmtLeft(mins)} · ${hour}`, iconName: 'x-office-calendar-symbolic',
                urgency: urgent ? MessageTray.Urgency.HIGH : MessageTray.Urgency.NORMAL});
            const open = () => this._openCalendarApp();
            n.connect('activated', open);
            n.addAction('Abrir agenda', open);
            this._src.addNotification(n);
        } catch (err) {
            console.error(`[meny] aviso de agenda: ${err.message}`);
        }
    }

    _openCalendarApp() {
        try {
            const app = GioUnix.DesktopAppInfo.new('org.gnome.Calendar.desktop');
            if (app)
                app.launch([], null);
            else
                Main.notify('Agenda', 'GNOME Calendário não está instalado.');
        } catch (_e) {}
    }

    destroy() {
        this._destroyed = true;
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._icon.remove_all_transitions();
        this._week?.destroy();
        this._week = null;
        this._src?.destroy();
        this._settings?.disconnectObject(this);
        super.destroy();
    }
});
