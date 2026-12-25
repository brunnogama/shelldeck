// Applet de e-mail: lista não lidos (topo) e lidos recentes (abaixo) das
// contas configuradas em Configurações → Contas Online.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {publishGdmStatus} from './gdmStatusSync.js';
import {getClient, imapSettings, mailAccounts} from './mail/goa.js';
import {fetchInbox, mailAction, markSeen} from './mail/imap.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {formatShortDate} from './mail/parse.js';

const MIN_REFRESH_GAP_MS = 60 * 1000; // ao abrir o menu, só atualiza se passou 1 min

// Abre o aplicativo de e-mail padrão do sistema (o que trata "mailto:").
function openMailApp() {
    try {
        const app = Gio.AppInfo.get_default_for_uri_scheme('mailto');
        if (!app)
            throw new Error('nenhum aplicativo de e-mail padrão definido');
        app.launch([], global.create_app_launch_context(0, -1));
    } catch (e) {
        console.error(`[meny] abrir app de e-mail: ${e.message}`);
        Main.notify('E-mail', 'Defina um aplicativo de e-mail padrão em Configurações → Aplicativos.');
    }
}

export const MailApplet = GObject.registerClass(
class MailApplet extends Applet {
    _init(ctx) {
        super._init('mail', 'E-mail');
        this._settings = ctx.settings;
        this._data = new Map();
        this._known = new Map();
        this._accounts = [];
        this._lastFetch = 0;
        this._busy = false;
        this._destroyed = false;
        this._mailFilter = 'all'; // 'all' | 'unread'

        // ícone + contador
        this._icon = new St.Icon({
            icon_name: 'mail-read-symbolic',
            style_class: 'system-status-icon',
        });
        // ponto de "não lido" sobreposto ao canto do ícone (não ocupa espaço)
        this._badge = new St.Widget({
            style_class: 'painel-mail-badge painel-mail-badge-dot',
            width: 8,
            height: 8,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this._badge.translation_x = -3;
        this._badge.translation_y = 3;
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout()});
        stack.add_child(this._icon);
        stack.add_child(this._badge);
        this._iconBox.add_child(stack);

        this._buildMenu();

        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._startId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
        this._scheduleTimer();
        this._settings.connectObject(
            'changed::mail-refresh-minutes', () => this._scheduleTimer(),
            'changed::mail-max-messages', () => this.refresh(true),
            'changed::mail-disabled-accounts', () => this.refresh(true),
            this);
    }

    _scheduleTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        const minutes = this._settings.get_int('mail-refresh-minutes');
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            minutes * 60, () => {
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
    }

    _buildMenu() {
        // cabeçalho Hero Control Center Glass
        this._card = new MenuCard({
            iconName: 'mail-read-symbolic', title: 'E-mail', withRefresh: true,
        });
        this._card.connect('refresh-clicked', () => this.refresh(true));
        this._card.addAction('mail-send-symbolic', 'Abrir aplicativo de e-mail', () => {
            this.menu.close(false);
            openMailApp();
        });
        this._content.add_child(this._card);

        // Pílulas de filtro rápido: Todos · Não lidos
        const filterRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true});
        filterRow.layout_manager.homogeneous = true;
        this._mailFilterBtns = new Map();
        for (const [id, lbl] of [['all', 'Todos'], ['unread', 'Não lidos']]) {
            const b = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === this._mailFilter ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._mailFilter = id;
                for (const [k, btn] of this._mailFilterBtns) {
                    if (k === id) btn.add_style_class_name('sd-cc-pill-on');
                    else btn.remove_style_class_name('sd-cc-pill-on');
                }
                this._render();
            });
            filterRow.add_child(b);
            this._mailFilterBtns.set(id, b);
        }
        this._content.add_child(filterRow);

        // lista rolável
        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'painel-mail-list',
        });
        this._scroll = new St.ScrollView({
            style_class: 'painel-mail-scroll vfade meny-thin-scroll',
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            child: this._list,
        });
        this._content.add_child(this._scroll);

        this._showMessage('Carregando…');
    }

    onOpen() {
        if (Date.now() - this._lastFetch > MIN_REFRESH_GAP_MS)
            this.refresh();
    }

    _showMessage(text) {
        this._list.destroy_all_children();
        this._list.add_child(new St.Label({
            text,
            style_class: 'painel-mail-empty',
            x_expand: true,
        }));
    }

    async refresh(force = false) {
        if (this._busy || this._destroyed)
            return;
        if (!force && Date.now() - this._lastFetch < 5000)
            return;
        this._busy = true;
        this._card.setDetail('atualizando…');

        try {
            this._goa ??= await getClient();
            if (this._destroyed)
                return;
            const disabled = this._settings.get_strv('mail-disabled-accounts');
            this._accounts = mailAccounts(this._goa, disabled);

            const max = this._settings.get_int('mail-max-messages');
            const results = new Map();
            for (const account of this._accounts) {
                try {
                    const conn = await imapSettings(account.obj);
                    results.set(account.id, await fetchInbox({...conn, max, preview: this._settings.get_boolean('mail-preview')}));
                } catch (e) {
                    console.error(`[meny] e-mail ${account.providerType}: ${e.message}`);
                    results.set(account.id, {error: e.message});
                }
                if (this._destroyed)
                    return;
            }
            this._notifyNew(results);
            this._data = results;
            this._lastFetch = Date.now();
        } catch (e) {
            console.error(`[meny] e-mail: ${e.message}`);
            this._data = new Map();
            this._fatal = e.message;
        } finally {
            this._busy = false;
            if (!this._destroyed) {
                this._render();
            }
        }
    }

    _render() {
        this._list.destroy_all_children();

        if (!this._accounts.length) {
            this._showMessage(this._fatal
                ? `Não foi possível ler as Contas Online: ${this._fatal}`
                : 'Nenhuma conta de e-mail em Contas Online.');
            this._setBadge(0, false);
            return;
        }

        let total = 0;
        let anyError = false;
        const multi = this._accounts.length > 1;

        for (const account of this._accounts) {
            const res = this._data.get(account.id);
            if (multi)
                this._list.add_child(this._sectionLabel(account.label));

            if (!res || res.error) {
                anyError = true;
                this._list.add_child(new St.Label({
                    text: `Erro ao carregar: ${res?.error ?? 'sem resposta'}`,
                    style_class: 'painel-mail-empty',
                    x_expand: true,
                }));
                continue;
            }

            total += res.unreadCount;
            this._list.add_child(this._sectionLabel(
                `Não lidos (${res.unreadCount})`));
            if (!res.unread.length) {
                this._list.add_child(new St.Label({
                    text: 'Tudo em dia 🎉',
                    style_class: 'painel-mail-empty',
                }));
            }
            for (const m of res.unread)
                this._list.add_child(this._messageRow(account, m));

            if (res.read.length && this._mailFilter === 'all') {
                this._list.add_child(this._sectionLabel('Lidos recentemente'));
                for (const m of res.read)
                    this._list.add_child(this._messageRow(account, m));
            }
        }

        this._setBadge(total, anyError);
    }

    _setBadge(count, error) {
        this._icon.icon_name = count > 0 ? 'mail-unread-symbolic' : 'mail-read-symbolic';
        this._badge.visible = count > 0;
        if (error && count === 0)
            this._icon.icon_name = 'mail-send-receive-symbolic';
        this._card.setIcon(this._icon.icon_name);
        this._card.setTitle('E-mail');
        this._card.setActive(count > 0);
        this._card.setDetail(count > 0
            ? `${count} não lido${count > 1 ? 's' : ''}`
            : (error ? 'Erro ao atualizar' : 'Tudo em dia'));
        if (!error && this._settings?.get_boolean('gdm-show-mail') !== false)
            publishGdmStatus({unreadMail: {count, ts: Date.now()}});
    }

    _sectionLabel(text) {
        return new St.Label({text, style_class: 'painel-mail-header'});
    }

    _actionButton(icon, name, cb) {
        const b = new St.Button({
            style_class: 'icon-button flat painel-mail-action',
            can_focus: true,
            accessible_name: name,
            child: new St.Icon({icon_name: icon, icon_size: 14}),
        });
        b.connect('clicked', () => cb());
        return b;
    }

    // Arquivar / lixeira: some da lista na hora e o servidor é avisado depois.
    async _doAction(account, msg, action, row) {
        row.get_parent()?.remove_child(row);
        row.destroy();
        const res = this._data.get(account.id);
        if (res) {
            res.unread = res.unread.filter(m => m !== msg);
            res.read = res.read.filter(m => m !== msg);
            if (!msg.seen && res.unreadCount > 0)
                res.unreadCount--;
            this._setBadge([...this._data.values()].reduce((n, r) => n + (r.unreadCount ?? 0), 0), false);
        }
        try {
            const conn = await imapSettings(account.obj);
            await mailAction({...conn, uid: msg.uid, action});
        } catch (e) {
            console.error(`[meny] ${action}: ${e.message}`);
            Main.notify('E-mail', `Não foi possível ${action === 'trash' ? 'excluir' : 'arquivar'}: ${e.message}`);
            this._lastFetch = 0;
        }
    }

    // círculo colorido com a inicial do remetente (cor estável por endereço)
    _avatar(msg) {
        const palette = ['#e5584c', '#e08a3c', '#c9a227', '#4fa86b', '#3a9bb5',
            '#5d7bd6', '#9a62c9', '#c9568e'];
        let h = 0;
        for (const ch of (msg.from.address || msg.from.name))
            h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        const color = palette[h % palette.length];
        const initial = (msg.from.name || '?').trim().charAt(0).toUpperCase() || '?';
        const label = new St.Label({
            text: initial,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'color: white; font-weight: bold;',
        });
        const bin = new St.Bin({
            child: label,
            width: 30,
            height: 30,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: msg.seen ? 120 : 255,
            style: `background-color: ${color}; border-radius: 99px; margin-right: 10px;`,
        });
        return bin;
    }

    _messageRow(account, msg) {
        const row = new St.Button({
            style_class: `painel-mail-item ${msg.seen ? 'painel-mail-read' : 'painel-mail-unread'}`,
            can_focus: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });

        const box = new St.BoxLayout({x_expand: true});
        box.add_child(this._avatar(msg));

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'painel-mail-text',
        });
        const from = new St.Label({text: msg.from.name, style_class: 'painel-mail-from'});
        const subject = new St.Label({text: msg.subject, style_class: 'painel-mail-subject'});
        for (const l of [from, subject])
            l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(from);
        text.add_child(subject);
        if (msg.preview && this._settings.get_boolean('mail-preview')) {
            const preview = new St.Label({text: msg.preview, style_class: 'painel-mail-preview'});
            preview.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(preview);
        }
        box.add_child(text);

        const side = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.START,
            x_align: Clutter.ActorAlign.END,
        });
        side.add_child(new St.Label({
            text: formatShortDate(msg.date),
            style_class: 'painel-mail-date',
            x_align: Clutter.ActorAlign.END,
        }));
        const actions = new St.BoxLayout({style_class: 'painel-mail-actions', visible: false});
        actions.add_child(this._actionButton('folder-download-symbolic', 'Arquivar',
            () => this._doAction(account, msg, 'archive', row)));
        actions.add_child(this._actionButton('user-trash-symbolic', 'Mover para a lixeira',
            () => this._doAction(account, msg, 'trash', row)));
        side.add_child(actions);
        box.add_child(side);
        row.connect('notify::hover', () => (actions.visible = row.hover));
        row.set_child(box);

        row.connect('clicked', () => {
            this.menu.close(true);
            if (!msg.seen && this._settings.get_boolean('mail-mark-read'))
                this._markRead(account, msg);
            openMailApp();
        });
        return row;
    }

    async _markRead(account, msg) {
        try {
            const conn = await imapSettings(account.obj);
            await markSeen({...conn, uid: msg.uid});
            msg.seen = true;
            const res = this._data.get(account.id);
            if (res && res.unreadCount > 0)
                res.unreadCount--;
            this._lastFetch = 0; // próxima abertura do menu atualiza
        } catch (e) {
            console.error(`[meny] marcar como lida: ${e.message}`);
        }
    }

    // Avisa só de mensagens que apareceram depois da primeira leitura.
    _notifyNew(results) {
        for (const account of this._accounts) {
            const res = results.get(account.id);
            if (!res || res.error)
                continue;
            const known = this._known.get(account.id);
            const current = new Set(res.unread.map(m => m.uid));
            if (known && this._settings.get_boolean('mail-notify')) {
                const vip = this._settings.get_strv('mail-vip').map(v => v.trim().toLowerCase()).filter(Boolean);
                const isVip = m => !vip.length ||
                    vip.some(v => (m.from.address ?? '').toLowerCase().includes(v) ||
                        (m.from.name ?? '').toLowerCase().includes(v));
                const fresh = res.unread.filter(m => !known.has(m.uid) && isVip(m));
                for (const m of fresh.slice(0, 3))
                    this._mailNotify(account, m.from.name || m.from.address || 'Nova mensagem', m.subject || '(sem assunto)');
                if (fresh.length > 3)
                    this._mailNotify(account, `+${fresh.length - 3} mensagens novas`, 'Abra o e-mail para ver todas.');
            }
            this._known.set(account.id, current);
        }
    }

    // Notificação própria: origem "E-mail" com ícone de carta, remetente em destaque,
    // assunto no corpo e botão para abrir o app de e-mail.
    _mailNotify(account, title, body) {
        try {
            if (!this._mailSource) {
                this._mailSource = new MessageTray.Source({title: 'E-mail', iconName: 'mail-unread-symbolic'});
                this._mailSource.connect('destroy', () => (this._mailSource = null));
                Main.messageTray.add(this._mailSource);
            }
            const n = new MessageTray.Notification({
                source: this._mailSource,
                title,
                body: `${body}\n${account.label ?? account.email ?? ''}`.trim(),
                iconName: 'mail-unread-symbolic',
                urgency: MessageTray.Urgency.NORMAL,
            });
            n.connect('activated', () => openMailApp());
            n.addAction('Abrir e-mail', () => openMailApp());
            this._mailSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] notificação de e-mail: ${e.message}`);
            Main.notify(title, body);
        }
    }

    destroy() {
        this._mailSource?.destroy();
        this._mailSource = null;
        this._destroyed = true;
        if (this._startId)
            GLib.source_remove(this._startId);
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._startId = this._timerId = 0;
        this._settings?.disconnectObject(this);
        this._goa = null;
        super.destroy();
    }
});
