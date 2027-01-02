// Applet WhatsApp dinâmico: aparece na área de applets dinâmicos apenas quando há mensagens novas.
// Agrupa notificações por conversa (ZapZap, WhatsApp Desktop, WhatsApp Web PWA e GSConnect/celular),
// permite resposta direta inline (via GSConnect/Galaxy quando disponível, ou abrindo a conversa com
// resposta pronta no clipboard) e segue a UI ShellDeck Neutral Glass.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';

const MATCH_APP = /whatsapp|zapzap/i;
const IGNORE_BODY = /verificando novas mensagens|checking for new messages|whatsapp web est[aá] ativo|whatsapp web is currently active/i;
const MAX_THREADS = 12;
const MAX_MSGS_PER_THREAD = 4;
// Janela para casar a mesma mensagem vinda do app de desktop e do celular
const MIRROR_WINDOW_MS = 60000;

function findApp() {
    return Gio.AppInfo.get_all().find(a => MATCH_APP.test(`${a.get_id()} ${a.get_name()}`) && a.should_show());
}

function findWhatsappWindow() {
    try {
        const wins = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
        return wins.find(w => {
            const id = `${w.get_gtk_application_id?.() ?? ''} ${w.get_wm_class?.() ?? ''} ${w.get_title?.() ?? ''}`;
            return MATCH_APP.test(id);
        }) ?? null;
    } catch (_e) {
        return null;
    }
}

// Extrai replyId real quando a notificação veio do celular via GSConnect
function extractGsconnectReplyId(notif) {
    let replyId = null;
    try {
        const inspect = target => {
            if (!target || replyId)
                return;
            try {
                const unpacked = target.deepUnpack?.();
                if (!Array.isArray(unpacked) || unpacked.length < 4)
                    return;
                const [, actionName, hasParam, innerVar] = unpacked;
                if (actionName === 'replyNotification' && hasParam && innerVar) {
                    const inner = innerVar.deepUnpack?.() ?? innerVar;
                    if (Array.isArray(inner) && typeof inner[0] === 'string' && inner[0])
                        replyId = inner[0];
                }
            } catch (_e) {}
        };
        inspect(notif?._defaultActionTarget);
        if (!replyId && Array.isArray(notif?._actions)) {
            for (const act of notif._actions)
                inspect(act?.target);
        }
    } catch (_e) {}
    return replyId;
}

// O GSConnect entrega o aviso do celular como título "WhatsApp" e corpo
// "Contato: mensagem". Sem separar, o replyId nunca chega à conversa do contato.
function parsePhoneNotification(title, body) {
    const match = /^whatsapp( business)?$/i.test(title) ? body.match(/^(.+?):\s+([\s\S]+)$/) : null;
    if (!match)
        return {title, body};
    const contact = match[1].replace(/\s*\(\d+ (novas )?(mensagens|messages)\)$/i, '').trim();
    return {title: contact || title, body: match[2]};
}

function initialsOf(name) {
    const clean = (name ?? '').replace(/[^\p{L}\p{N}\s]/gu, '').trim();
    if (!clean)
        return 'W';
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2)
        return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    return clean.slice(0, 2).toUpperCase();
}

export const WhatsappApplet = GObject.registerClass(
class WhatsappApplet extends Applet {
    _init(ctx) {
        super._init('whatsapp', 'WhatsApp');
        this.menu.box.add_style_class_name('sd-wa-menu');
        this._ctx = ctx;
        this._threads = []; // [{id, from, messages: [{text, when, outgoing}], unread, lastWhen, replyId, notif}]
        this._unread = 0;
        this._isOpen = false;
        this._locked = false;
        this._expandedThreadId = null;
        this._statusFeedback = new Map(); // threadId -> string
        this._watched = new Set();
        this._trackedNotifs = new Set();
        this._feedbackTimers = new Set();

        const file = ctx.extensionDir.get_child('assets').get_child('whatsapp-symbolic.svg');
        this._gicon = new Gio.FileIcon({file});

        // Pílula dinâmica compacta: ícone + contador de mensagens novas
        const pillBox = new St.BoxLayout({
            style_class: 'sd-wa-pill-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon = new St.Icon({
            gicon: this._gicon,
            icon_size: 14,
            style_class: 'system-status-icon sd-wa-pill-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._countLbl = new St.Label({
            text: '',
            style_class: 'sd-wa-pill-count',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        pillBox.add_child(this._icon);
        pillBox.add_child(this._countLbl);
        this._iconBox.add_child(pillBox);

        // Lista direta de conversas (sem cabeçalho redundante com o nome do app)
        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-wa-list',
        });
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll sd-wa-scroll',
        });
        scroll.set_child(this._list);
        this.addWidget(scroll);

        // Rodapé discreto (só aparece quando há mais de 1 conversa)
        this._footer = new St.BoxLayout({
            x_expand: true,
            style_class: 'sd-wa-footer',
            visible: false,
        });
        const openAllBtn = new St.Button({
            label: 'Abrir app',
            style_class: 'sd-wa-footer-btn',
            can_focus: true,
            x_expand: true,
        });
        openAllBtn.connect('clicked', () => this._openApp());
        const readAllBtn = new St.Button({
            label: 'Marcar todas como lidas',
            style_class: 'sd-wa-footer-btn',
            can_focus: true,
            x_expand: true,
        });
        readAllBtn.connect('clicked', () => this._markAllRead());
        this._footer.add_child(openAllBtn);
        this._footer.add_child(readAllBtn);
        this.addWidget(this._footer);

        // Monitora notificações do sistema (desktop + GSConnect/celular) via MessageTray e BannerBin.
        // Notificações ainda vivas na central do GNOME já entram como não lidas para aparecerem na pílula.
        Main.messageTray.connectObject('source-added', (_t, src) => this._watch(src, false), this);
        for (const src of Main.messageTray.getSources())
            this._watch(src, false);
        Main.messageTray?._bannerBin?.connectObject('child-added', (_b, banner) => {
            const n = banner?.notification;
            if (n)
                this._trackNotification(n.source, n, false);
        }, this);

        this._render();
        this._syncVisibility();
    }

    afterPlace() {
        this._syncVisibility();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        this._syncVisibility();
    }

    _syncVisibility() {
        const show = !this._locked && (this._unread > 0 || this._isOpen);
        this.visible = show;
        if (this.container)
            this.container.visible = show;
        try { this._ctx?.manager?._layoutDynDock?.(); } catch (_e) {}
    }

    _isWhatsappSource(src) {
        if (!src)
            return false;
        const app = src.app?.get_id?.() ?? '';
        const icon = src.iconName ?? '';
        return MATCH_APP.test(`${src.title ?? ''} ${app} ${icon}`);
    }

    _isGsconnectSource(src) {
        if (!src)
            return false;
        const app = src.app?.get_id?.() ?? '';
        const icon = src.iconName ?? '';
        return /gsconnect|kdeconnect/i.test(`${src.title ?? ''} ${app} ${icon}`);
    }

    _isWhatsappNotification(src, n) {
        if (this._isWhatsappSource(src))
            return true;
        const rawId = typeof n?._id === 'string' ? n._id : '';
        if (/com\.whatsapp/i.test(rawId))
            return true;
        // ZapZap salva avatares em ~/.local/share/ZapZap/tmp/
        if (n?.gicon instanceof Gio.FileIcon) {
            const path = n.gicon.get_file()?.get_path?.() ?? '';
            if (/zapzap|whatsapp/i.test(path))
                return true;
        }
        if (this._isGsconnectSource(src)) {
            const title = `${n?.title ?? ''} ${src?.title ?? ''}`;
            return MATCH_APP.test(title);
        }
        return false;
    }

    _trackNotification(src, n, silent = false) {
        if (!n || this._trackedNotifs.has(n))
            return;
        if (!this._isWhatsappNotification(src, n))
            return;
        this._trackedNotifs.add(n);
        this._onNotification(n, silent);
        n.connectObject?.(
            'notify::body', () => this._onNotification(n, false),
            'destroy', () => {
                this._trackedNotifs.delete(n);
                for (const t of this._threads) {
                    if (t.notif === n)
                        t.notif = null;
                }
            },
            this
        );
    }

    _watch(src, initialSilent = true) {
        if (this._watched.has(src))
            return;
        if (!this._isWhatsappSource(src) && !this._isGsconnectSource(src))
            return;
        this._watched.add(src);
        src.connectObject(
            'notification-added', (_s, n) => this._trackNotification(src, n, false),
            'destroy', () => this._watched.delete(src),
            this
        );
        for (const n of src.notifications ?? [])
            this._trackNotification(src, n, initialSilent);
    }

    _onNotification(n, silent = false) {
        let rawFrom = (n?.title ?? 'WhatsApp').trim();
        let body = (n?.body ?? '').trim();
        const fromPhone = this._isGsconnectSource(n?.source);
        if (fromPhone)
            ({title: rawFrom, body} = parsePhoneNotification(rawFrom, body));
        if (!body || IGNORE_BODY.test(body))
            return;

        // Limpa prefixo "WhatsApp: " quando vem espelhado do celular
        const from = rawFrom.replace(/^whatsapp\s*[:·-]\s*/i, '').trim() || 'WhatsApp';
        const threadId = from.toLowerCase();
        const now = new Date();
        const replyId = extractGsconnectReplyId(n);
        const avatarGicon = n?.gicon ?? null;
        const appGicon = this._gicon;

        let thread = this._threads.find(t => t.id === threadId);
        if (!thread) {
            thread = {
                id: threadId,
                from,
                messages: [],
                unread: 0,
                lastWhen: now,
                replyId: null,
                notif: null,
                avatarGicon,
                appGicon,
            };
            this._threads.unshift(thread);
        } else {
            // Evita duplicata imediata de notify::body com o mesmo texto
            const last = thread.messages.at(-1);
            if (last && !last.outgoing && last.text === body && last.fromPhone === fromPhone &&
                (now.getTime() - last.when.getTime()) < 4000)
                return;
            // Mesma mensagem pela outra origem (desktop + celular): não repete,
            // só aproveita o canal de resposta do celular
            const twin = thread.messages.find(m => !m.outgoing && !m.mirrored && m.text === body &&
                m.fromPhone !== fromPhone && (now.getTime() - m.when.getTime()) < MIRROR_WINDOW_MS);
            if (twin) {
                twin.mirrored = true;
                if (replyId)
                    thread.replyId = replyId;
                // Para abrir a conversa, prefere a notificação do app de desktop
                if (!fromPhone || !thread.notif)
                    thread.notif = n;
                this._render();
                return;
            }
            // Move conversa para o topo
            const idx = this._threads.indexOf(thread);
            if (idx > 0) {
                this._threads.splice(idx, 1);
                this._threads.unshift(thread);
            }
        }

        thread.messages.push({text: body, when: now, outgoing: false, fromPhone});
        if (thread.messages.length > MAX_MSGS_PER_THREAD)
            thread.messages.splice(0, thread.messages.length - MAX_MSGS_PER_THREAD);
        thread.lastWhen = now;
        if (!fromPhone || !thread.notif)
            thread.notif = n;
        if (avatarGicon && (!fromPhone || !thread.avatarGicon))
            thread.avatarGicon = avatarGicon;
        if (replyId)
            thread.replyId = replyId;

        if (!silent)
            thread.unread++;

        if (this._threads.length > MAX_THREADS)
            this._threads.length = MAX_THREADS;

        this._recalcUnread();
        if (!silent && !this._expandedThreadId)
            this._expandedThreadId = thread.id;

        try {
            this._render();
        } catch (e) {
            console.error(`[meny] whatsapp render: ${e.message}`);
        }
        this._syncVisibility();
    }

    _recalcUnread() {
        this._unread = this._threads.reduce((acc, t) => acc + (t.unread || 0), 0);
    }

    _markThreadRead(threadId) {
        const t = this._threads.find(x => x.id === threadId);
        if (!t)
            return;
        t.unread = 0;
        this._recalcUnread();
        this._render();
        this._syncVisibility();
    }

    _markAllRead() {
        for (const t of this._threads)
            t.unread = 0;
        this._threads = [];
        this._expandedThreadId = null;
        this._recalcUnread();
        this._render();
        if (this._isOpen)
            this.menu.close(false);
        this._syncVisibility();
    }

    _setThreadFeedback(threadId, msg) {
        this._statusFeedback.set(threadId, msg);
        this._render();
        const tid = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
            this._feedbackTimers.delete(tid);
            if (this._statusFeedback.get(threadId) === msg) {
                this._statusFeedback.delete(threadId);
                this._render();
            }
            return GLib.SOURCE_REMOVE;
        });
        this._feedbackTimers.add(tid);
    }

    _sendReply(thread, rawText) {
        const text = (rawText ?? '').trim();
        if (!text)
            return;

        // 1) Resposta direta silenciosa via GSConnect/Galaxy (quando veio do celular com replyId)
        const galaxy = global._shelldeck?.galaxy;
        if (thread.replyId && galaxy?.replyToNotification) {
            const ok = galaxy.replyToNotification({replyId: thread.replyId}, text);
            if (ok) {
                thread.messages.push({text, when: new Date(), outgoing: true});
                if (thread.messages.length > MAX_MSGS_PER_THREAD)
                    thread.messages.splice(0, thread.messages.length - MAX_MSGS_PER_THREAD);
                thread.unread = 0;
                this._recalcUnread();
                this._setThreadFeedback(thread.id, '✓ Enviado');
                this._syncVisibility();
                return;
            }
        }

        // 2) Fallback desktop (WhatsApp Desktop / ZapZap / WhatsApp Web):
        //    copia a resposta para o clipboard e abre exatamente a conversa para Ctrl+V seguro.
        try {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        } catch (_e) {}

        thread.messages.push({text, when: new Date(), outgoing: true});
        if (thread.messages.length > MAX_MSGS_PER_THREAD)
            thread.messages.splice(0, thread.messages.length - MAX_MSGS_PER_THREAD);
        thread.unread = 0;
        this._recalcUnread();
        this._render();
        this._openThread(thread);
        Main.notify('WhatsApp', `Resposta para ${thread.from} copiada — pressione Ctrl+V na conversa`);
    }

    _openThread(thread) {
        this.menu.close(false);
        if (thread?.notif) {
            try {
                thread.notif.activate();
                return;
            } catch (_e) {}
        }
        this._openApp();
    }

    _openApp() {
        this.menu.close(false);
        try {
            const win = findWhatsappWindow();
            if (win) {
                Main.activateWindow(win, global.get_current_time());
                return;
            }
            const app = findApp();
            if (app)
                app.launch([], global.create_app_launch_context(0, -1));
            else
                Gio.AppInfo.launch_default_for_uri('https://web.whatsapp.com', global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] whatsapp: ${e.message}`);
        }
    }

    _render() {
        this._countLbl.text = this._unread > 99 ? '99+' : String(this._unread);
        this._countLbl.visible = this._unread > 0;
        if (this._footer)
            this._footer.visible = this._threads.length > 1;

        this._list.destroy_all_children();
        if (!this._threads.length) {
            const hint = findApp()
                ? 'Sem mensagens novas. Quando alguém enviar algo, o WhatsApp aparece aqui.'
                : 'Receba notificações do ZapZap, WhatsApp Web ou celular (GSConnect) para ler e responder aqui.';
            const empty = new St.Label({text: hint, style_class: 'sd-wa-empty', x_expand: true});
            empty.clutter_text.line_wrap = true;
            empty.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            this._list.add_child(empty);
            return;
        }

        // Mantém a primeira conversa não lida expandida por padrão
        if (!this._expandedThreadId || !this._threads.some(t => t.id === this._expandedThreadId))
            this._expandedThreadId = (this._threads.find(t => t.unread > 0) ?? this._threads[0])?.id ?? null;

        for (const thread of this._threads)
            this._list.add_child(this._buildThreadCard(thread));
    }

    _buildThreadCard(thread) {
        const expanded = this._expandedThreadId === thread.id;
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: `sd-wa-card${thread.unread > 0 ? ' sd-wa-card-unread' : ''}`,
        });

        // Cabeçalho da conversa (clicável para expandir/recolher resposta)
        const headRow = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-wa-head-row'});
        const headBtn = new St.Button({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            can_focus: true,
            style_class: 'sd-wa-head-btn',
        });
        const headInner = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-wa-head-inner'});

        // Avatar perfeitamente circular (foto real do remetente quando disponível + badge simbólico do app)
        const avatarStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: 36,
            height: 36,
            y_align: Clutter.ActorAlign.CENTER,
        });
        let avatarMain = null;
        const gicon = thread.avatarGicon;
        if (gicon instanceof Gio.FileIcon) {
            const uri = gicon.get_file()?.get_uri?.() ?? '';
            if (uri && /^file:\/\//.test(uri) && !/["'()\n\r]/.test(uri)) {
                avatarMain = new St.Widget({
                    width: 34,
                    height: 34,
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.START,
                    style_class: 'sd-wa-avatar-photo',
                    style: `background-image: url("${uri}"); background-size: cover;`,
                });
            }
        }
        if (!avatarMain && gicon) {
            avatarMain = new St.Bin({
                width: 34,
                height: 34,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.START,
                style_class: 'sd-wa-avatar',
                child: new St.Icon({
                    gicon,
                    icon_size: 28,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
        }
        if (!avatarMain) {
            avatarMain = new St.Bin({
                width: 34,
                height: 34,
                x_align: Clutter.ActorAlign.START,
                y_align: Clutter.ActorAlign.START,
                style_class: 'sd-wa-avatar',
                child: new St.Label({
                    text: initialsOf(thread.from),
                    style_class: 'sd-wa-avatar-txt',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
        }
        avatarStack.add_child(avatarMain);

        // Mini badge simbólico do aplicativo no canto inferior direito do avatar
        const appBadge = new St.Bin({
            width: 16,
            height: 16,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            style_class: 'sd-wa-app-badge',
            child: new St.Icon({
                gicon: thread.appGicon ?? this._gicon,
                icon_size: 10,
                style_class: 'sd-wa-app-badge-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        avatarStack.add_child(appBadge);
        headInner.add_child(avatarStack);

        const titleCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const nameRow = new St.BoxLayout({x_expand: true, style_class: 'sd-wa-name-row'});
        const fromLbl = new St.Label({
            text: thread.from,
            style_class: 'sd-wa-from',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        fromLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        nameRow.add_child(fromLbl);

        if (thread.unread > 0) {
            nameRow.add_child(new St.Label({
                text: String(thread.unread),
                style_class: 'sd-wa-unread-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        nameRow.add_child(new St.Label({
            text: thread.lastWhen.toLocaleTimeString('pt-BR', {hour: '2-digit', minute: '2-digit'}),
            style_class: 'sd-wa-time',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        titleCol.add_child(nameRow);

        const lastMsg = thread.messages.at(-1);
        if (!expanded && lastMsg) {
            const previewText = lastMsg.text.replace(/\s+/g, ' ').trim();
            const prev = new St.Label({
                text: `${lastMsg.outgoing ? 'Você: ' : ''}${previewText}`,
                style_class: 'sd-wa-preview',
                x_expand: true,
            });
            prev.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            prev.clutter_text.single_line_mode = true;
            titleCol.add_child(prev);
        }

        headInner.add_child(titleCol);
        headBtn.set_child(headInner);
        headBtn.connect('clicked', () => {
            this._expandedThreadId = expanded ? null : thread.id;
            this._render();
        });
        headRow.add_child(headBtn);

        if (thread.unread > 0) {
            const readBtn = new St.Button({
                style_class: 'sd-wa-icon-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Marcar conversa como lida',
                child: new St.Icon({icon_name: 'object-select-symbolic', icon_size: 13}),
            });
            readBtn.connect('clicked', () => this._markThreadRead(thread.id));
            headRow.add_child(readBtn);
        }

        const openBtn = new St.Button({
            style_class: 'sd-wa-icon-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Abrir conversa',
            child: new St.Icon({icon_name: 'go-next-symbolic', icon_size: 13}),
        });
        openBtn.connect('clicked', () => {
            this._markThreadRead(thread.id);
            this._openThread(thread);
        });
        headRow.add_child(openBtn);
        card.add_child(headRow);

        // Corpo expandido: últimas mensagens + campo de resposta inline
        if (expanded) {
            const msgsBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style_class: 'sd-wa-msgs',
            });
            for (const m of thread.messages) {
                const bubble = new St.Label({
                    text: `${m.outgoing ? 'Você: ' : ''}${m.text}`,
                    style_class: m.outgoing ? 'sd-wa-msg sd-wa-msg-out' : 'sd-wa-msg',
                    x_expand: true,
                });
                bubble.clutter_text.line_wrap = true;
                bubble.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                bubble.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                msgsBox.add_child(bubble);
            }
            card.add_child(msgsBox);

            // Campo de resposta inline
            const canDirectReply = Boolean(thread.replyId && global._shelldeck?.galaxy?.replyToNotification);
            const replyRow = new St.BoxLayout({x_expand: true, style_class: 'sd-wa-reply-row'});
            const entry = new St.Entry({
                hint_text: canDirectReply ? 'Responder agora...' : 'Escrever resposta (abre a conversa)...',
                style_class: 'sd-wa-entry',
                x_expand: true,
                can_focus: true,
            });
            const doSend = () => {
                const txt = entry.get_text();
                if (!txt?.trim())
                    return;
                entry.set_text('');
                this._sendReply(thread, txt);
            };
            entry.clutter_text.connect('activate', doSend);

            const sendBtn = new St.Button({
                style_class: 'sd-wa-send-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Enviar resposta',
                child: new St.Icon({icon_name: 'mail-send-symbolic', icon_size: 14}),
            });
            sendBtn.connect('clicked', doSend);
            replyRow.add_child(entry);
            replyRow.add_child(sendBtn);
            card.add_child(replyRow);

            const fb = this._statusFeedback.get(thread.id);
            if (fb) {
                card.add_child(new St.Label({
                    text: fb,
                    style_class: 'sd-wa-feedback',
                }));
            }
        }

        return card;
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        this._isOpen = Boolean(isOpen);
        if (this._isOpen)
            this._render();
        this._syncVisibility();
    }

    destroy() {
        for (const tid of this._feedbackTimers) {
            try { GLib.source_remove(tid); } catch (_e) {}
        }
        this._feedbackTimers.clear();
        Main.messageTray.disconnectObject(this);
        try { Main.messageTray?._bannerBin?.disconnectObject(this); } catch (_e) {}
        for (const src of this._watched) {
            try { src.disconnectObject(this); } catch (_e) {}
        }
        this._watched.clear();
        for (const n of this._trackedNotifs) {
            try { n.disconnectObject?.(this); } catch (_e) {}
        }
        this._trackedNotifs.clear();
        this._threads = [];
        super.destroy();
    }
});
