// Applet WhatsApp: junta as notificações do app de WhatsApp (ZapZap, WhatsApp for Linux,
// WhatsApp Web instalado como app…), mostra contagem e prévia, e abre o app ao clicar.
// Não usa nenhuma API do WhatsApp: só lê as notificações que o próprio app envia ao GNOME.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

const MATCH = /whatsapp|zapzap/i;
const MAX = 30;

function findApp() {
    return Gio.AppInfo.get_all().find(a => MATCH.test(`${a.get_id()} ${a.get_name()}`) && a.should_show());
}

export const WhatsappApplet = GObject.registerClass(
class WhatsappApplet extends Applet {
    _init(ctx) {
        super._init('whatsapp', 'WhatsApp');
        this._ctx = ctx;
        this._messages = [];
        this._unread = 0;
        this._watched = new Set();

        const file = ctx.extensionDir.get_child('assets').get_child('whatsapp-symbolic.svg');
        this._gicon = new Gio.FileIcon({file});
        this._icon = new St.Icon({gicon: this._gicon, style_class: 'system-status-icon'});
        this._badge = new St.Widget({style_class: 'painel-mail-badge painel-mail-badge-dot', width: 8, height: 8,
            x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START, visible: false});
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout()});
        stack.add_child(this._icon);
        stack.add_child(this._badge);
        this._iconBox.add_child(stack);

        this._card = this.addWidget(new MenuCard({iconName: 'dialog-information-symbolic', title: 'WhatsApp', detail: 'Sem mensagens'}));
        this._card.setIcon(this._gicon);
        const open = new St.Button({label: 'Abrir WhatsApp', style_class: 'button casa-pill', can_focus: true, x_expand: true});
        open.connect('clicked', () => this._openApp());
        const clear = new St.Button({label: 'Limpar', style_class: 'button casa-pill', can_focus: true});
        clear.connect('clicked', () => this._clear());
        const row = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        row.add_child(open);
        row.add_child(clear);
        this.addWidget(row);

        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        const scroll = new St.ScrollView({x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true, style_class: 'meny-thin-scroll', style: 'max-height: 320px;'});
        scroll.set_child(this._list);
        this.addWidget(scroll);

        Main.messageTray.connectObject('source-added', (_t, src) => this._watch(src), this);
        for (const src of Main.messageTray.getSources())
            this._watch(src);
        this._render();
    }

    _isWhatsapp(src) {
        const app = src.app?.get_id?.() ?? '';
        return MATCH.test(`${src.title ?? ''} ${app}`);
    }

    _watch(src) {
        if (this._watched.has(src) || !this._isWhatsapp(src))
            return;
        this._watched.add(src);
        const trackNotif = (n, silent = false) => {
            this._onNotification(n, silent);
            n.connectObject?.('notify::body', () => this._onNotification(n, false), this);
        };
        src.connectObject(
            'notification-added', (_s, n) => trackNotif(n, false),
            'destroy', () => this._watched.delete(src), this);
        for (const n of src.notifications ?? [])
            trackNotif(n, true);
    }

    _onNotification(n, silent = false) {
        this._messages.unshift({from: n.title ?? 'WhatsApp', text: n.body ?? '', when: new Date()});
        this._messages.length = Math.min(this._messages.length, MAX);
        if (!silent)
            this._unread++;
        this._render();
    }

    _clear() {
        this._messages = [];
        this._unread = 0;
        this._render();
    }

    _render() {
        this._badge.visible = this._unread > 0;
        this._card.setDetail(this._unread ? `${this._unread} ${this._unread === 1 ? 'mensagem nova' : 'mensagens novas'}` :
            (this._messages.length ? 'Tudo lido' : 'Sem mensagens'));
        this._list.destroy_all_children();
        if (!this._messages.length) {
            const hint = findApp() ? 'As mensagens novas aparecem aqui.' :
                'Instale um app de WhatsApp (ZapZap, WhatsApp for Linux) e permita as notificações; também abro o WhatsApp Web.';
            const l = new St.Label({text: hint, style_class: 'casa-empty'});
            l.clutter_text.line_wrap = true;
            this._list.add_child(l);
            return;
        }
        for (const m of this._messages) {
            const item = new St.Button({style_class: 'agenda-row button', can_focus: true, x_expand: true});
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const head = new St.BoxLayout({x_expand: true});
            const from = new St.Label({text: m.from, style_class: 'casa-name', x_expand: true});
            from.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            head.add_child(from);
            head.add_child(new St.Label({text: m.when.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'}), style_class: 'casa-state'}));
            col.add_child(head);
            const text = new St.Label({text: m.text, style_class: 'casa-state'});
            text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(text);
            item.set_child(col);
            item.connect('clicked', () => this._openApp());
            this._list.add_child(item);
        }
    }

    onOpen() {
        this._unread = 0;
        this._badge.visible = false;
        this._render();
    }

    _openApp() {
        this.menu.close(false);
        try {
            const app = findApp();
            if (app)
                app.launch([], global.create_app_launch_context(0, -1));
            else
                Gio.AppInfo.launch_default_for_uri('https://web.whatsapp.com', global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] whatsapp: ${e.message}`);
        }
    }

    destroy() {
        Main.messageTray.disconnectObject(this);
        for (const src of this._watched)
            src.disconnectObject(this);
        this._watched.clear();
        super.destroy();
    }
});
