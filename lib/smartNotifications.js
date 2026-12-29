// Notificações Inteligentes por App (ShellDeck Liquid Glass):
// Estiliza e enriquece dinamicamente o NotificationBanner nativo do GNOME 51 (Main.messageTray._bannerBin)
// conforme a categoria do aplicativo: WhatsApp/Mensagens, Calendário/Reuniões, Antigravity/Claude/Dev,
// E-mail e Pílula Compacta (Galaxy/Downloads/Sistema), sem monkey-patching e 100% reversível no disable().
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const MEETING_URL_RE = /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|teams\.microsoft\.com\/[^\s<>")]+|(?:[a-z0-9-]+\.)*zoom\.us\/(?:j|wc|my)\/[^\s<>")]+)/i;
const PRIVACY_MASK = 'Mensagem privada · passe o mouse para ler';

function classifyNotification(notif) {
    const src = notif?.source;
    const appId = String(src?.app?.get_id?.() || '').toLowerCase();
    const srcTitle = String(src?.title || '').toLowerCase();
    const iconName = String(src?.iconName || '').toLowerCase();
    const title = String(notif?.title || '');
    const body = String(notif?.body || '');
    const hay = `${appId} ${srcTitle} ${iconName}`;
    const textLow = `${title} ${body}`.toLowerCase();

    if (/whatsapp|zapzap|whatsdesk|wasistlos/.test(hay) || (/gsconnect|kdeconnect/.test(hay) && /whatsapp/.test(textLow)))
        return {category: 'chat', variant: 'whatsapp', appId, srcTitle};
    if (/telegram|discord|signal|slack|element|fractal|polari|chat/.test(hay))
        return {category: 'chat', variant: 'chat', appId, srcTitle};

    // Microsoft Teams: só classifica como Agenda se for lembrete/link de reunião; mensagens vão para Mensagem (chat)
    if (/\bteams\b|teams-for-linux|ms-teams|microsoft.*teams/.test(hay)) {
        const titleLow = title.toLowerCase();
        const bodyLow = body.toLowerCase();
        const isMeeting = MEETING_URL_RE.test(`${title} ${body}`)
            || /reuni[aã]o|meeting|lembrete|reminder|calend[aá]rio/.test(titleLow)
            || /come[cç]a em|come[cç]ando agora|starts? in|starting now|iniciando (?:em|agora)|entrar na reuni[aã]o|join (?:the )?meeting/.test(bodyLow);
        if (isMeeting)
            return {category: 'calendar', variant: /agora|min|começ|inici|urgent|faltam|starting now/.test(textLow) ? 'urgent' : 'normal', appId, srcTitle};
        return {category: 'chat', variant: 'chat', appId, srcTitle};
    }

    if (/calendar|agenda|evolution|gnome-calendar|meet|zoom/.test(hay) || MEETING_URL_RE.test(`${title} ${body}`))
        return {category: 'calendar', variant: /agora|min|começ|inici|urgent|faltam/.test(textLow) ? 'urgent' : 'normal', appId, srcTitle};

    if (/antigravity|claude|cursor|code|vscode|ptyxis|terminal|konsole|alacritty|kitty|wezterm|podman|docker|github|gitlab|dev/.test(hay))
        return {category: 'ai', variant: 'ai', appId, srcTitle};

    if (/mail|thunderbird|geary|gmail|outlook|correio|e-mail/.test(hay))
        return {category: 'mail', variant: 'mail', appId, srcTitle};

    // Ecossistema Mobile (Google Pixel, Samsung Galaxy e Android via GSConnect/Quick Share)
    const isQuickShare = /quick\s*share|rquickshare|galaxy\s*drop/.test(hay) || /quick\s*share|galaxy\s*drop/.test(textLow);
    if (isQuickShare)
        return {category: 'galaxy', variant: 'galaxy-quickshare', appId, srcTitle};

    const isEcosystem = /pixel|galaxy|gsconnect|kdeconnect|s26|buds|watch/.test(hay)
        || /pixel\s*\d|pixel\s*buds|pixel\s*watch|galaxy|s26\s*ultra|buds\s*4|galaxy\s*watch/.test(textLow);
    if (isEcosystem) {
        if (/buds|\banc\b|transpar[eê]ncia|som ambiente|modo ambiente|estojo/.test(`${hay} ${textLow}`))
            return {category: 'galaxy', variant: 'galaxy-buds', appId, srcTitle};
        if (/watch|passos|batimento|\bbpm\b|sono/.test(`${hay} ${textLow}`))
            return {category: 'galaxy', variant: 'galaxy-watch', appId, srcTitle};
        if (/pixel|s26|gsconnect|kdeconnect|celular|hotspot|dex|desktop|webcam|s\s*pen|c[oó]pia|tocar/.test(`${hay} ${textLow}`))
            return {category: 'galaxy', variant: 'galaxy-s26', appId, srcTitle};
        return {category: 'galaxy', variant: 'galaxy-hub', appId, srcTitle};
    }

    if (/download|bateria|battery|power|bluetooth|network|shelldeck|meny/.test(hay))
        return {category: 'system', variant: 'compact', appId, srcTitle};

    return {category: 'default', variant: 'default', appId, srcTitle};
}

function detectAiStatus(textLow) {
    if (/aprova|permiss|aguard|waiting|confirm|approval|permission|input|review|pergunta/.test(textLow))
        return {label: '⏳ Aguardando', cls: 'sd-notif-badge-warn'};
    if (/erro|error|fail|falh|exception|crash|panic|denied|negad/.test(textLow))
        return {label: '✕ Erro', cls: 'sd-notif-badge-err'};
    if (/conclu|done|finish|sucesso|passed|pronto|complete|built|enviad|sucess/.test(textLow))
        return {label: '✓ Concluído', cls: 'sd-notif-badge-ok'};
    return null;
}

function findMatchingWindow(appId, srcTitle) {
    const cleanId = appId.replace(/\.desktop$/, '');
    const actors = global.get_window_actors();
    for (const actor of actors) {
        const win = actor.get_meta_window?.();
        if (!win) continue;
        const wmClass = String(win.get_wm_class?.() || '').toLowerCase();
        const gtkId = String(win.get_gtk_application_id?.() || '').toLowerCase();
        const wTitle = String(win.get_title?.() || '').toLowerCase();
        if (cleanId && (gtkId === cleanId || wmClass === cleanId || gtkId.includes(cleanId) || wmClass.includes(cleanId)))
            return win;
        if (srcTitle && srcTitle.length >= 3 && (wmClass.includes(srcTitle) || wTitle.includes(srcTitle)))
            return win;
    }
    return null;
}

export class SmartNotificationsController {
    constructor(settings) {
        this._settings = settings;
        this._enabled = false;
        this._destroyed = false;
        this._recentCounts = new Map(); // key -> {count, ts}
        this._trackedNotifs = new Set();
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._destroyed = false;
        const bin = Main.messageTray?._bannerBin;
        if (bin) {
            bin.connectObject('child-added', (_b, banner) => {
                if (this._destroyed)
                    return;
                const smartOn = this._settings?.get_boolean('smart-notifications-enabled');
                const commOn = this._settings?.get_boolean('comm-notif-enabled');
                if (smartOn || commOn)
                    this._enhanceBanner(banner, smartOn, commOn);
            }, this);
        }
    }

    _trackBurst(key) {
        const now = Date.now();
        for (const [k, v] of this._recentCounts) {
            if (now - v.ts > 20_000)
                this._recentCounts.delete(k);
        }
        const prev = this._recentCounts.get(key);
        const count = (prev && (now - prev.ts <= 20_000)) ? prev.count + 1 : 1;
        this._recentCounts.set(key, {count, ts: now});
        return count;
    }

    _addHeaderBadge(banner, text, extraCls = '') {
        const header = banner?._header;
        if (!header || !text)
            return;
        const badge = new St.Label({
            text,
            style_class: extraCls ? `sd-notif-badge ${extraCls}` : 'sd-notif-badge',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const closeBtn = header.closeButton;
        if (closeBtn && closeBtn.get_parent() === header) {
            const idx = header.get_children().indexOf(closeBtn);
            header.insert_child_at_index(badge, Math.max(0, idx));
        } else {
            header.add_child(badge);
        }
    }

    _addActionBar(banner, actions) {
        if (!actions.length)
            return;
        const parent = banner.get_child?.();
        if (!parent || typeof parent.add_child !== 'function')
            return;
        const bar = new St.BoxLayout({
            style_class: 'sd-notif-actions',
            x_expand: true,
        });
        for (const {label, primary, onClick} of actions) {
            const btn = new St.Button({
                label,
                style_class: primary ? 'sd-notif-btn sd-notif-btn-primary' : 'sd-notif-btn',
                reactive: true,
                can_focus: true,
            });
            btn.connect('clicked', () => {
                try { onClick(); } catch (e) { console.error(`[meny] smartNotif action: ${e.message}`); }
                try { banner.close?.(); } catch (_e) {}
            });
            bar.add_child(btn);
        }
        parent.add_child(bar);
    }

    _enhanceBanner(banner, smartOn = true, commOn = false) {
        if (!banner || banner._sdEnhanced)
            return;
        const notif = banner.notification;
        if (!notif)
            return;
        banner._sdEnhanced = true;

        try {
            const info = classifyNotification(notif);
            const title = String(notif.title || '');
            const body = String(notif.body || '');
            const textLow = `${title} ${body}`.toLowerCase();

            // Redireciona notificações para o banner animado personalizado no topo centro.
            // Preserva o banner nativo apenas para notificações críticas (ex.: bateria crítica).
            // Botões nativos (como GSConnect/KDE Connect) são repassados diretamente para o banner animado.
            const scope = this._settings?.get_string('comm-notif-scope') || 'all';
            const isCritical = notif.urgency === MessageTray.Urgency.CRITICAL;
            const isCommTarget = !isCritical &&
                (scope === 'all' || info.variant === 'whatsapp' || info.category === 'mail');
            if (commOn && isCommTarget && global._shelldeck?.commNotify) {
                let notifDisposed = false;
                this._trackedNotifs.add(notif);
                notif.connectObject('destroy', () => {
                    notifDisposed = true;
                    this._trackedNotifs.delete(notif);
                }, this);
                const openTarget = () => {
                    const liveWin = findMatchingWindow(info.appId, info.srcTitle);
                    if (liveWin) {
                        Main.activateWindow(liveWin);
                    } else if (!notifDisposed) {
                        try { notif.activate?.(); } catch (_e) {}
                    }
                };
                const hasWinNow = Boolean(findMatchingWindow(info.appId, info.srcTitle));
                const commKind = info.variant === 'whatsapp' ? 'whatsapp' : info.category;
                const commActions = [];
                // Repassa ações nativas (ex.: GSConnect "Abrir", "Responder") evitando duplicar destaque primário
                const nativeActions = Array.isArray(notif.actions) ? notif.actions : [];
                for (const na of nativeActions.slice(0, 2)) {
                    const lbl = String(na?.label || '').trim();
                    if (lbl && typeof na?.callback === 'function') {
                        commActions.push({
                            label: lbl,
                            primary: false,
                            onClick: () => {
                                if (!notifDisposed) {
                                    try { na.callback(); } catch (_e) {}
                                }
                            },
                        });
                    }
                }
                let badgeText = null;
                const rawIconName = notif?.source?.iconName || null;
                let iconName = (rawIconName && rawIconName.endsWith('-symbolic')) ? rawIconName : null;
                const gicon = notif?.gicon || notif?.source?.icon || null;

                if (commKind === 'whatsapp' || commKind === 'chat') {
                    commActions.push({label: '↗ Abrir conversa', primary: true, onClick: openTarget});
                } else if (commKind === 'mail') {
                    commActions.push({label: '↗ Abrir e-mail', primary: true, onClick: openTarget});
                } else if (commKind === 'calendar') {
                    const match = `${title} ${body}`.match(MEETING_URL_RE);
                    if (match && match[0]) {
                        const url = match[0];
                        commActions.push({
                            label: '🎥 Entrar na reunião',
                            primary: true,
                            onClick: () => Gio.AppInfo.launch_default_for_uri(url, null),
                        });
                    }
                } else if (commKind === 'ai') {
                    const st = detectAiStatus(textLow);
                    if (st)
                        badgeText = st.label;
                    if (hasWinNow)
                        commActions.push({label: '↗ Ir para janela', primary: true, onClick: openTarget});
                    if (body) {
                        commActions.push({
                            label: 'Copiar',
                            primary: false,
                            onClick: () => {
                                St.Clipboard.get_default().set_text(
                                    St.ClipboardType.CLIPBOARD,
                                    title ? `${title}\n${body}` : body
                                );
                            },
                        });
                    }
                } else if (commKind === 'galaxy') {
                    if (info.variant === 'galaxy-buds')
                        iconName = 'audio-headphones-symbolic';
                    else if (info.variant === 'galaxy-quickshare')
                        iconName = 'send-to-symbolic';
                    else if (info.variant === 'galaxy-watch')
                        iconName = 'preferences-system-time-symbolic';
                    else
                        iconName = 'phone-symbolic';
                    if (info.variant === 'galaxy-quickshare' || /recebid|enviad|arquivo|salvo|download/.test(textLow)) {
                        const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                        const dropDir = dlDir ? GLib.build_filenamev([dlDir, 'Galaxy Drop']) : null;
                        const targetDir = (dropDir && GLib.file_test(dropDir, GLib.FileTest.IS_DIR)) ? dropDir : dlDir;
                        if (targetDir) {
                            commActions.push({
                                label: '📂 Abrir pasta',
                                primary: true,
                                onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(targetDir, null), null),
                            });
                        }
                    }
                } else {
                    if (notif?.source?.title)
                        badgeText = String(notif.source.title).slice(0, 18);
                    if (/captura|print|screenshot|recorte|\bocr\b/.test(textLow)) {
                        iconName = 'camera-photo-symbolic';
                        if (!badgeText || badgeText === 'Sistema')
                            badgeText = 'Captura';
                    } else if (/download|baixad|conclu/.test(textLow)) {
                        iconName = 'folder-download-symbolic';
                        const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                        if (dlDir) {
                            commActions.push({
                                label: '📂 Abrir Downloads',
                                primary: false,
                                onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(dlDir, null), null),
                            });
                        }
                    } else if (/bateria|battery|carreg/.test(textLow)) {
                        iconName = 'battery-good-symbolic';
                    } else if (/área de transferência|copiad/.test(textLow)) {
                        iconName = 'edit-copy-symbolic';
                    } else if (hasWinNow) {
                        commActions.push({label: '↗ Abrir', primary: true, onClick: openTarget});
                    }
                    if (!iconName)
                        iconName = 'preferences-system-notifications-symbolic';
                }

                if (commActions.length > 0 && !commActions.some(a => a.primary))
                    commActions[0].primary = true;

                const shown = global._shelldeck.commNotify.show({
                    kind: commKind,
                    appId: info.appId || info.srcTitle || '',
                    urgent: info.category === 'calendar' && info.variant === 'urgent',
                    title,
                    body,
                    bodyMarkup: Boolean(notif.useBodyMarkup ?? notif.bodyMarkup ?? true),
                    badgeText,
                    iconName,
                    gicon,
                    onClick: openTarget,
                    actions: commActions,
                });
                if (shown && this._settings?.get_boolean('comm-notif-replace-native')) {
                    try {
                        banner.hide();
                        banner.reactive = false;
                    } catch (_e) {}
                    return;
                }
            }

            if (!smartOn)
                return;

            banner.add_style_class_name('sd-notif');
            banner.add_style_class_name(`sd-notif-${info.category}`);
            if (info.variant && info.variant !== info.category)
                banner.add_style_class_name(`sd-notif-${info.variant}`);

            const actions = [];

            if (info.category === 'chat') {
                const burst = this._trackBurst(`${info.appId}|${title}`);
                const label = info.variant === 'whatsapp'
                    ? (burst > 1 ? `WhatsApp +${burst - 1}` : 'WhatsApp')
                    : (burst > 1 ? `+${burst - 1}` : 'Chat');
                this._addHeaderBadge(banner, label, 'sd-notif-badge-chat');

                // Modo Privacidade: oculta o corpo da mensagem (inclusive após atualizações) até passar o mouse
                const priv = this._settings?.get_boolean('smart-notifications-privacy') ||
                    Boolean(global._shelldeck?.screenSharePrivacy);
                if (priv && body && banner._bodyLabel) {
                    let realBody = body;
                    const applyMask = () => {
                        if (!banner._bodyLabel) return;
                        if (banner.hover) {
                            if (typeof banner._bodyLabel.setMarkup === 'function')
                                banner._bodyLabel.setMarkup(realBody.replace(/\n/g, ' '), false);
                            else
                                banner._bodyLabel.text = realBody;
                            banner._bodyLabel.remove_style_class_name('sd-notif-private');
                        } else {
                            banner._bodyLabel.text = PRIVACY_MASK;
                            banner._bodyLabel.add_style_class_name('sd-notif-private');
                        }
                    };
                    applyMask();
                    banner.connect('notify::hover', applyMask);
                    notif.connectObject('notify::body', () => {
                        realBody = String(notif.body || '');
                        applyMask();
                    }, banner);
                }

                const win = findMatchingWindow(info.appId, info.srcTitle);
                if (win) {
                    actions.push({
                        label: '↗ Abrir conversa',
                        primary: true,
                        onClick: () => Main.activateWindow(win),
                    });
                }
            } else if (info.category === 'calendar') {
                if (info.variant === 'urgent')
                    this._addHeaderBadge(banner, 'Em breve', 'sd-notif-badge-warn');
                else
                    this._addHeaderBadge(banner, 'Agenda', 'sd-notif-badge-cal');
                const match = `${title} ${body}`.match(MEETING_URL_RE);
                if (match && match[0]) {
                    const url = match[0];
                    actions.push({
                        label: '🎥 Entrar na reunião',
                        primary: true,
                        onClick: () => Gio.AppInfo.launch_default_for_uri(url, null),
                    });
                }
            } else if (info.category === 'ai') {
                const st = detectAiStatus(textLow);
                if (st)
                    this._addHeaderBadge(banner, st.label, st.cls);
                else
                    this._addHeaderBadge(banner, 'IA · Dev', 'sd-notif-badge-ai');
                if (banner._bodyLabel)
                    banner._bodyLabel.add_style_class_name('sd-notif-mono');
                const win = findMatchingWindow(info.appId, info.srcTitle);
                if (win) {
                    actions.push({
                        label: '↗ Ir para janela',
                        primary: true,
                        onClick: () => Main.activateWindow(win),
                    });
                }
                if (body) {
                    actions.push({
                        label: 'Copiar',
                        primary: false,
                        onClick: () => {
                            St.Clipboard.get_default().set_text(
                                St.ClipboardType.CLIPBOARD,
                                title ? `${title}\n${body}` : body
                            );
                        },
                    });
                }
            } else if (info.category === 'mail') {
                this._addHeaderBadge(banner, 'E-mail', 'sd-notif-badge-cal');
                const win = findMatchingWindow(info.appId, info.srcTitle);
                if (win) {
                    actions.push({
                        label: '↗ Abrir e-mail',
                        primary: true,
                        onClick: () => Main.activateWindow(win),
                    });
                }
            } else if (info.category === 'galaxy') {
                const gHub = global._shelldeck?.galaxy;
                const gState = gHub?.state;
                const phoneLbl = gState?.s26?.name && gState.s26.name !== 'Smartphone'
                    ? gState.s26.name
                    : (/pixel/i.test(`${info.srcTitle} ${textLow}`) ? 'Pixel' : 'Smartphone');
                const budsLbl = gState?.buds?.name && gState.buds.name !== 'Fones Buds'
                    ? gState.buds.name
                    : (/pixel/i.test(`${info.srcTitle} ${textLow}`) ? 'Pixel Buds' : 'Buds');
                const watchLbl = gState?.watch?.name && gState.watch.name !== 'Smartwatch'
                    ? gState.watch.name
                    : (/pixel/i.test(`${info.srcTitle} ${textLow}`) ? 'Pixel Watch' : 'Watch');
                const hubLbl = gHub?.getEcosystemTitle?.() || 'Ecossistema';
                const badgeMap = {
                    'galaxy-quickshare': ['⚡ Quick Share',     'sd-notif-badge-qs'],
                    'galaxy-s26':        [`📱 ${phoneLbl}`,     'sd-notif-badge-s26'],
                    'galaxy-buds':       [`🎧 ${budsLbl}`,      'sd-notif-badge-buds'],
                    'galaxy-watch':      [`⌚ ${watchLbl}`,     'sd-notif-badge-watch'],
                    'galaxy-hub':        [`✦ ${hubLbl}`,        'sd-notif-badge-s26'],
                };
                const [bLbl, bCls] = badgeMap[info.variant] ?? [`✦ ${hubLbl}`, 'sd-notif-badge-s26'];
                this._addHeaderBadge(banner, bLbl, bCls);

                if (info.variant === 'galaxy-quickshare' || /recebid|enviad|arquivo|salvo|download/.test(textLow)) {
                    const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                    const dropDir = dlDir ? GLib.build_filenamev([dlDir, 'Galaxy Drop']) : null;
                    const targetDir = (dropDir && GLib.file_test(dropDir, GLib.FileTest.IS_DIR)) ? dropDir : dlDir;
                    if (targetDir) {
                        actions.push({
                            label: '📂 Abrir pasta',
                            primary: true,
                            onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(targetDir, null), null),
                        });
                    }
                }
            } else if (info.category === 'system') {
                if (/download|baixad|conclu/.test(textLow)) {
                    const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                    if (dlDir) {
                        actions.push({
                            label: 'Abrir Downloads',
                            primary: false,
                            onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(dlDir, null), null),
                        });
                    }
                }
            }

            if (actions.length > 0)
                this._addActionBar(banner, actions);
        } catch (e) {
            console.error(`[meny] smartNotifications: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        this._enabled = false;
        this._recentCounts.clear();
        for (const n of this._trackedNotifs) {
            try { n.disconnectObject(this); } catch (_e) {}
        }
        this._trackedNotifs.clear();
        try { Main.messageTray?._bannerBin?.disconnectObject(this); } catch (_e) {}
    }
}
