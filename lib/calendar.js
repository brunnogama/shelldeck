// Calendário: mostra só o calendário e, ao lado direito, a agenda.
// Remove relógios mundiais e clima; opcionalmente leva a lista de
// notificações para o applet do sino.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {openNewEvent} from './newEvent.js';

export class CalendarTweaks {
    constructor(settings) {
        this._settings = settings;
        this._restore = [];
        this._active = false;
    }

    enable() {
        if (this._active || !this._settings.get_boolean('calendar-tweaks'))
            return;

        const dm = Main.panel.statusArea.dateMenu;
        if (!dm?._eventsItem || !dm?._calendar)
            return;
        this._dm = dm;

        try {
            this._apply(dm);
            this._active = true;
        } catch (e) {
            console.error(`[meny] calendário: ${e}`);
            this.disable();
        }
    }

    _apply(dm) {
        const hbox = dm._messageList.get_parent();
        const displaysBox = dm._eventsItem.get_parent();

        // 1) Remove relógios mundiais e clima
        for (const section of [dm._clocksItem, dm._weatherItem]) {
            if (!section || section.get_parent() !== displaysBox)
                continue;
            const next = section.get_next_sibling();
            displaysBox.remove_child(section);
            this._restore.push(() => {
                if (!section.get_parent())
                    displaysBox.insert_child_below(section, next);
            });
        }

        // 2) Agenda numa coluna própria, à direita do calendário
        const next = dm._eventsItem.get_next_sibling();
        displaysBox.remove_child(dm._eventsItem);
        this._restore.push(() => {
            if (!dm._eventsItem.get_parent())
                displaysBox.insert_child_below(dm._eventsItem, next);
        });

        const agendaBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'datemenu-displays-box',
        });
        agendaBox.add_child(dm._eventsItem);

        this._agendaColumn = new St.ScrollView({
            style_class: 'datemenu-displays-section vfade painel-agenda',
            x_expand: true,
            y_expand: true,
            overlay_scrollbars: true,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            hscrollbar_policy: St.PolicyType.NEVER,
            child: agendaBox,
        });
        // agenda + botão "+" (novo evento) no canto inferior direito
        this._agendaWrap = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
        this._agendaWrap.add_child(this._agendaColumn);
        const addRow = new St.BoxLayout({x_expand: true, style_class: 'meny-add-row'});
        const addBtn = new St.Button({
            style_class: 'button meny-add-event',
            x_expand: true, x_align: Clutter.ActorAlign.END,
            accessible_name: 'Novo evento',
            can_focus: true,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 18}),
        });
        addBtn.connect('clicked', () => {
            Main.panel.statusArea.dateMenu.menu.close();
            openNewEvent();
        });
        addRow.add_child(addBtn);
        this._agendaWrap.add_child(addRow);
        hbox.add_child(this._agendaWrap);

        this._restore.push(() => {
            // tira a agenda da coluna antes de destruí-la (a agenda é do GNOME)
            if (dm._eventsItem.get_parent() === agendaBox)
                agendaBox.remove_child(dm._eventsItem);
            this._agendaWrap?.destroy();
            this._agendaWrap = null;
            this._agendaColumn = null;
        });

        // coluna antiga (agora vazia) some
        const oldVisible = dm._displaysSection.visible;
        dm._displaysSection.hide();
        this._restore.push(() => dm._displaysSection.visible = oldVisible);

        // 3) Mensagens: ficam no calendário só se não forem para o sino
        if (this._settings.get_boolean('notifications-in-bell') &&
            this._settings.get_strv('applets').includes('notifications'))
            this._hideMessageList(dm);
    }

    _hideMessageList(dm) {
        // o applet do sino chama takeMessageList(); até lá, esconde
        dm._messageList.hide();
        this._messageListHidden = true;
    }

    /**
     * Entrega a lista de notificações ao applet do sino.
     *
     * @param {St.BoxLayout} container destino
     * @returns {boolean} true se conseguiu mover
     */
    takeMessageList(container) {
        const dm = this._dm ?? Main.panel.statusArea.dateMenu;
        const list = dm?._messageList;
        if (!list || this._taken)
            return false;

        const hbox = list.get_parent();
        const next = list.get_next_sibling();
        hbox.remove_child(list);
        container.add_child(list);
        list.show();
        this._taken = {dm: this._dm, list, hbox, next, container};
        return true;
    }

    releaseMessageList() {
        const t = this._taken;
        if (!t)
            return;
        this._taken = null;
        try {
            t.container.remove_child(t.list);
            t.hbox.insert_child_below(t.list, t.next);
            const dm = t.dm ?? this._dm;
            if (dm?.menu?.actor)
                t.list.setCaptureContainer?.(dm.menu.actor);
        } catch (e) {
            console.error(`[meny] devolver notificações: ${e}`);
        }
    }

    disable() {
        this._countdown?.destroy();
        this._countdown = null;
        this.releaseMessageList();
        const dm = this._dm;
        for (const fn of this._restore.reverse()) {
            try {
                fn();
            } catch (e) {
                console.error(`[meny] restaurar calendário: ${e}`);
            }
        }
        this._restore = [];
        if (this._messageListHidden && dm?._messageList)
            dm._messageList.show();
        this._messageListHidden = false;
        this._active = false;
        this._dm = null;
    }
}
