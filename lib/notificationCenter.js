// Central Unificada de Notificações no Padrão GNOME Shell — ShellDeck
//
// Recursos:
//  - Visual 100% padrão GNOME Shell / Libadwaita (superfície limpa, sem degradês/halos)
//  - Posicionamento único e centralizado logo abaixo do relógio (coordenado com a Live Pill)
//  - Prioridade total às ações reais da notificação (notif.actions via activate()); clique no corpo ativa/abre
//  - Ações contextuais inteligentes:
//      * Detector automático de Código 2FA / OTP (Copiar código em 1 clique)
//      * Resposta Rápida Inline (Quick Reply) para GSConnect/celular e notificações compatíveis
//      * Entrar em reuniões (Meet / Zoom / Teams)
//      * Abrir arquivo / Mostrar na pasta (Downloads, Capturas, Quick Share)
//      * Copiar saída/erro (IA / Dev) + badge de status discreto
//  - Empilhamento inteligente (Stacking) com expansão/recolhimento e "Limpar tudo"
//  - Agrupamento por conversa/app (empilha mensagens recentes no mesmo card)
//  - Suporte a avatares e miniaturas (notif.gicon / image)
//  - Controles rápidos inline: Adiar (Snooze 5m/15m/1h) e Silenciar app (1h / sempre)
//  - Modo Privacidade automático (configuração ou compartilhamento de tela)
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {RoundedBlur} from './blur.js';
import {minutesUntilTomorrow9am} from './notificationSmart.js';

const CARD_WIDTH_BASE = 460;
const CARD_RADIUS_BASE = 16;
const MAX_VISIBLE_EXPANDED = 4;
const MAX_STACK_PREVIEWS = 2;
const MAX_ITEMS = 12;
const MAX_GROUP_LINES = 3;
const PRIVACY_MASK = 'Conteúdo oculto · passe o mouse para ler';

const MEETING_URL_RE = /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|teams\.microsoft\.com\/[^\s<>")]+|(?:[a-z0-9-]+\.)*zoom\.us\/(?:j|wc|my)\/[^\s<>")]+)/i;
const FILE_PATH_RE = /(?:\/home\/[^\s"'<>|]+|~\/[^\s"'<>|]+)/;

// Ações genéricas que não precisam virar botão redundante quando o próprio clique no card já abre
const GENERIC_OPEN_RE = /^(?:abrir|open|ver|view|mostrar|show|ir para janela|abrir conversa|abrir e-mail|abrir whatsapp)$/i;

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function getScaleFactor() {
    try {
        return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
    } catch (_e) {
        return 1;
    }
}

function stripMarkup(text) {
    return String(text || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

function formatRelTime(tsMs) {
    const diff = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (diff < 45)
        return 'agora';
    const min = Math.floor(diff / 60);
    if (min < 60)
        return `${min} min`;
    const hr = Math.floor(min / 60);
    return `${hr} h`;
}

/**
 * Detecta códigos 2FA / OTP (4 a 8 dígitos, ou G-123456, ou 123-456 / 123 456)
 * exigindo proximidade direta com palavras-chave inequívocas de OTP/código.
 */
export function detectOtpCode(title, body) {
    const text = `${title || ''}\n${body || ''}`;

    // 1) Formato prefixado Google (ex.: G-482910)
    const gMatch = text.match(/\bG-(\d{5,8})(?![:\d/.,]\d|\d)/i);
    if (gMatch)
        return gMatch[1];

    // Rejeita contextos claramente não-OTP imediatamente antes da palavra "código/code"
    const NEG_BEFORE = '(?:erro|error|falha|fail(?:ed)?|status|http|exit|cupom|coupon|voucher|desconto|promo(?:[cç][aã]o)?|pedido|order|protocolo|fatura|boleto)\\s*[:\\-]?\\s*$';
    const negBeforeRe = new RegExp(NEG_BEFORE, 'i');
    // Rejeita contextos claramente não-OTP imediatamente depois do número (ex.: "código 10013 de erro")
    const negAfterRe = /^\s*(?:de\s+(?:erro|falha|status|cupom|pedido)|error\b|lines?\b|linhas?\b)/i;

    // Palavras-chave específicas de código de verificação/OTP/PIN
    const KW = '(?:c[oó]digo|(?:verification|security|auth(?:entication)?|login|one[- ]time|confirm(?:ation)?|your|use\\s+the)\\s+code|passcode|one[- ]time\\s+password|\\botp\\b|\\b2fa\\b|\\bmfa\\b|\\bpin\\b|token\\s+de\\s+(?:verifica[cç][aã]o|acesso|seguran[cç]a)|senha\\s+tempor[aá]ria)';

    // Complemento opcional curto entre palavra-chave e o número (até 6 palavras)
    // Ex.: " WhatsApp: ", " de acesso ao banco é ", " de segurança do WhatsApp Business: "
    const COMP = '(?:\\s+(?!(?:d[eo]\\s+)?(?:erro|falha|status|cupom|desconto|pedido|protocolo|rastreio|fatura|boleto|review|fonte|source|coverage|base)\\b)[a-zA-ZÀ-ÿ0-9_-]+){0,6}';
    const SEP = '(?:\\s*[:=–—-]\\s*|\\s+(?:[eé]|is|was|foi)\\s+(?:o\\s+|your\\s+|seu\\s+|sua\\s+)?|\\s+)';

    // Rejeita números que fazem parte de decimais/horários/datas (ex.: 1500,00 / 14:30 / 12/05 / v1.2345)
    // mas aceita "Código:482910" e pontuação final normal ("482910.")
    const NUM_SPLIT = '(?<!\\d[.,:/-])(?<!\\d)(\\d{3})[-\\s](\\d{3})(?!(?:[.,:/-]\\d)|\\d)';
    const NUM_PLAIN = '(?<!\\d[.,:/-])(?<!\\d)(\\d{4,8})(?!(?:[.,:/-]\\d)|\\d)';

    // 2) Palavra-chave (+ complemento curto) seguida de código separado
    const afterSplitRe = new RegExp(`(${KW})${COMP}${SEP}${NUM_SPLIT}`, 'ig');
    for (const m of text.matchAll(afterSplitRe)) {
        const before = text.slice(Math.max(0, m.index - 40), m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
        if (negBeforeRe.test(before) || negAfterRe.test(after))
            continue;
        return `${m[2]}${m[3]}`;
    }

    // 3) Palavra-chave (+ complemento curto) seguida de código numérico
    const afterPlainRe = new RegExp(`(${KW})${COMP}${SEP}${NUM_PLAIN}`, 'ig');
    for (const m of text.matchAll(afterPlainRe)) {
        const before = text.slice(Math.max(0, m.index - 40), m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
        if (negBeforeRe.test(before) || negAfterRe.test(after))
            continue;
        return m[2];
    }

    // 4) Código imediatamente antes da palavra-chave (ex.: "482910 é o seu código de verificação")
    const beforeRe = new RegExp(`${NUM_PLAIN}\\s+(?:[eé]\\s+(?:o\\s+)?(?:seu\\s+)?|is\\s+(?:your\\s+)?)(${KW})`, 'i');
    const mBefore = text.match(beforeRe);
    if (mBefore)
        return mBefore[1];

    return null;
}

function classifyNotification(notif) {
    const src = notif?.source;
    const appId = String(src?.app?.get_id?.() || '').toLowerCase();
    const srcTitle = String(src?.title || '').trim();
    const srcLow = srcTitle.toLowerCase();
    const iconName = String(src?.iconName || '').toLowerCase();
    const title = String(notif?.title || '');
    const body = String(notif?.body || '');
    const hay = `${appId} ${srcLow} ${iconName}`;
    const textLow = `${title} ${body}`.toLowerCase();

    if (src?._shelldeckOwn && src?._shelldeckKind) {
        const isQuickShareOwn = /quick\s*share|rquickshare|galaxy\s*drop/.test(textLow);
        if (isQuickShareOwn)
            return {category: 'galaxy', variant: 'galaxy-quickshare', appId, appName: srcTitle || 'Quick Share'};
        const isDeviceOwn = src._shelldeckKind !== 's26'
            || /bateria|battery|carreg|hotspot|webcam|dex|localizar/.test(textLow);
        return {
            category: 'galaxy',
            variant: isDeviceOwn ? 'galaxy-device' : 'galaxy-message',
            appId,
            appName: srcTitle || 'Smartphone',
        };
    }

    if (/whatsapp|zapzap|whatsdesk|wasistlos/.test(hay) || (/gsconnect|kdeconnect/.test(hay) && /whatsapp/.test(textLow)))
        return {category: 'chat', variant: 'whatsapp', appId, appName: srcTitle || 'WhatsApp'};
    if (/telegram|discord|signal|slack|element|fractal|polari|chat|sms|mensagen|messages/.test(hay))
        return {category: 'chat', variant: 'chat', appId, appName: srcTitle || 'Mensagem'};

    if (/\bteams\b|teams-for-linux|ms-teams|microsoft.*teams/.test(hay)) {
        const isMeeting = MEETING_URL_RE.test(`${title} ${body}`)
            || /reuni[aã]o|meeting|lembrete|reminder|calend[aá]rio/.test(title.toLowerCase())
            || /come[cç]a em|come[cç]ando agora|starts? in|starting now|entrar na reuni[aã]o|join (?:the )?meeting/.test(body.toLowerCase());
        if (isMeeting)
            return {category: 'calendar', variant: /agora|min|começ|inici|urgent|faltam|starting now/.test(textLow) ? 'urgent' : 'normal', appId, appName: srcTitle || 'Teams'};
        return {category: 'chat', variant: 'chat', appId, appName: srcTitle || 'Teams'};
    }

    if (/calendar|agenda|evolution|gnome-calendar|meet|zoom/.test(hay) || MEETING_URL_RE.test(`${title} ${body}`))
        return {category: 'calendar', variant: /agora|min|começ|inici|urgent|faltam/.test(textLow) ? 'urgent' : 'normal', appId, appName: srcTitle || 'Agenda'};

    if (/antigravity|claude|cursor|code|vscode|ptyxis|terminal|konsole|alacritty|kitty|wezterm|podman|docker|github|gitlab|dev/.test(hay))
        return {category: 'ai', variant: 'ai', appId, appName: srcTitle || 'Dev'};

    if (/mail|thunderbird|geary|gmail|outlook|correio|e-mail/.test(hay))
        return {category: 'mail', variant: 'mail', appId, appName: srcTitle || 'E-mail'};

    const isQuickShare = /quick\s*share|rquickshare|galaxy\s*drop/.test(hay) || /quick\s*share|galaxy\s*drop/.test(textLow);
    if (isQuickShare)
        return {category: 'galaxy', variant: 'galaxy-quickshare', appId, appName: srcTitle || 'Quick Share'};

    const srcIconBase = String(src?.icon?.get_file?.()?.get_basename?.() || '').toLowerCase();
    const isEcosystem = /pixel|galaxy|gsconnect|kdeconnect|s26|buds|watch|smartphone|smartwatch|phone-symbolic/.test(`${hay} ${srcIconBase}`);
    if (isEcosystem) {
        const isDeviceTelemetry = /buds|watch|bateria|battery|carreg|hotspot|webcam|dex/.test(`${hay} ${textLow}`);
        return {
            category: 'galaxy',
            variant: isDeviceTelemetry ? 'galaxy-device' : 'galaxy-message',
            appId,
            appName: srcTitle || 'Smartphone',
        };
    }

    if (/download|bateria|battery|power|bluetooth|network|shelldeck|meny|screenshot|captura/.test(hay))
        return {category: 'system', variant: 'system', appId, appName: srcTitle || 'Sistema'};

    return {category: 'default', variant: 'default', appId, appName: srcTitle || 'Notificação'};
}

function detectAiStatus(textLow) {
    if (/aprova|permiss|aguard|waiting|confirm|approval|permission|input|review|pergunta/.test(textLow))
        return {label: 'Aguardando', tone: 'warn'};
    if (/erro|error|fail|falh|exception|crash|panic|denied|negad/.test(textLow))
        return {label: 'Erro', tone: 'err'};
    if (/conclu|done|finish|sucesso|passed|pronto|complete|built|enviad/.test(textLow))
        return {label: 'Concluído', tone: 'ok'};
    return null;
}

function findMatchingWindow(appId, srcTitle) {
    const cleanId = String(appId || '').replace(/\.desktop$/, '').toLowerCase();
    const cleanTitle = String(srcTitle || '').toLowerCase();
    if (!cleanId && cleanTitle.length < 3)
        return null;
    for (const actor of global.get_window_actors()) {
        const win = actor.get_meta_window?.();
        if (!win)
            continue;
        const wmClass = String(win.get_wm_class?.() || '').toLowerCase();
        const gtkId = String(win.get_gtk_application_id?.() || '').toLowerCase();
        if (cleanId && (gtkId === cleanId || wmClass === cleanId || gtkId.includes(cleanId) || wmClass.includes(cleanId)))
            return win;
        if (!cleanId && cleanTitle.length >= 3 && wmClass.includes(cleanTitle))
            return win;
    }
    return null;
}

/**
 * Tenta encontrar o item correspondente no GalaxyHub (GSConnect) ou extrair replyId direto da notificação GTK.
 */
function resolveQuickReplyHandler(notif) {
    const galaxy = global._shelldeck?.galaxy;
    if (galaxy?.replyToNotification) {
        const recent = galaxy.state?.s26?.recentNotifications ?? [];
        const matched = recent.find(r => r.notifRef === notif);
        if (matched?.replyId)
            return text => galaxy.replyToNotification(matched, text);

        // Extrai replyId diretamente dos targets de ação do GSConnect
        let replyId = null;
        const inspectTarget = target => {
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
        inspectTarget(notif?._defaultActionTarget);
        if (!replyId && Array.isArray(notif?._actions)) {
            for (const act of notif._actions)
                inspectTarget(act?.target);
        }
        if (replyId)
            return text => galaxy.replyToNotification({replyId, notifRef: notif}, text);
    }
    return null;
}

function isMediaThumbnailGicon(gicon) {
    if (!gicon)
        return false;
    if (gicon instanceof Gio.FileIcon) {
        const path = gicon.get_file?.()?.get_path?.() || '';
        if (/-symbolic\.svg$/i.test(path))
            return false;
        return true;
    }
    if (gicon instanceof Gio.BytesIcon)
        return true;
    const typeName = gicon.constructor?.$gtype?.name || '';
    return /Pixbuf|BytesIcon/.test(typeName);
}

function normalizeAppKey(appId, appName) {
    const raw = (appId || appName || 'sistema').toLowerCase().replace(/\.desktop$/, '').trim();
    return raw || 'sistema';
}

export class NotificationCenterController {
    constructor(settings, extDir, getManager, getLivePill) {
        this._settings = settings;
        this._extDir = extDir;
        this._getManager = getManager;
        this._getLivePill = getLivePill;

        this._destroyed = false;
        this._locked = false;
        this._nextId = 1;
        this._lastShownItemId = null;

        // Cached local symbolic icons
        this._waGicon = null;
        this._geminiGicon = null;
        this._claudeGicon = null;

        // Container root no topo-centro abaixo do relógio
        this._root = null;
        this._stackBox = null;
        this._footerRow = null;
        this._expandBtn = null;
        this._clearAllBtn = null;

        // Estado das notificações
        this._items = []; // mais recente primeiro [0]
        this._pendingSnoozed = []; // adiadas que venceram durante bloqueio/tela cheia
        this._expanded = false;
        this._hover = false;
        this._replyingItemId = null;
        this._suppressingLivePill = false;

        // Timers & tracking
        this._trackedNotifs = new Set();
        this._mutedUntil = new Map(); // appKey -> epoch ms
        this._snoozeTimers = new Set();
        this._ephemeralTimers = new Set();
        this._tickId = 0;
        this._layoutIdleId = 0;
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this.dismissAll();
        } else {
            this._flushPendingSnoozed();
        }
    }

    enable() {
        this._destroyed = false;
        this._locked = Boolean(Main.sessionMode.isLocked);
        this._waGicon = this._loadLocalGicon('assets', 'whatsapp-symbolic.svg');
        this._geminiGicon = this._loadLocalGicon('icons', 'gemini-symbolic.svg');
        this._claudeGicon = this._loadLocalGicon('assets', 'claude-symbolic.svg');

        this._build();

        // Intercepta banners nativos do GNOME Shell para unificar tudo no topo-centro
        const bin = Main.messageTray?._bannerBin;
        if (bin) {
            bin.connectObject('child-added', (_b, banner) => {
                if (this._destroyed)
                    return;
                this._onNativeBannerAdded(banner);
            }, this);
        }

        this._settings.connectObject(
            'changed::comm-notif-preview', () => this._onPreviewKey(),
            'changed::comm-notif-enabled', () => {
                if (!this._settings.get_boolean('comm-notif-enabled'))
                    this.dismissAll();
            },
            'changed::visual-style', () => this._renderStack(),
            'changed::notif-show-progress', () => this._renderStack(),
            'changed::notif-stack-enabled', () => this._renderStack(),
            this
        );

        Main.layoutManager.connectObject('monitors-changed', () => this._reposition(), this);
        Main.panel?.connectObject('notify::allocation', () => this._reposition(), this);
        global.display.connectObject('in-fullscreen-changed', () => {
            if (Main.layoutManager.primaryMonitor?.inFullscreen) {
                const keep = this._items.filter(it => it.isPreview || it.critical);
                if (keep.length !== this._items.length) {
                    for (const it of this._items) {
                        if (!keep.includes(it)) {
                            try { it.onDismiss?.(); } catch (_e) {}
                            this._destroyCardBlur(it);
                        }
                    }
                    this._items = keep;
                    this._syncReplyState();
                    this._renderStack();
                }
            } else {
                this._flushPendingSnoozed();
            }
        }, this);
        Main.overview.connectObject(
            'showing', () => {
                if (this._root)
                    this._root.visible = false;
                for (const it of this._items)
                    this._destroyCardBlur(it);
                this._setLivePillSuppressed(false);
            },
            'hidden', () => {
                if (!this._destroyed && !this._locked && this._items.length > 0)
                    this._renderStack();
            },
            this
        );
    }

    _loadLocalGicon(...parts) {
        try {
            const p = GLib.build_filenamev([this._extDir.get_path(), ...parts]);
            if (GLib.file_test(p, GLib.FileTest.IS_REGULAR))
                return Gio.FileIcon.new(Gio.File.new_for_path(p));
        } catch (_e) {}
        return null;
    }

    _build() {
        this._root = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-nc-root',
            reactive: true,
            track_hover: true,
            visible: false,
        });

        this._stackBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-nc-stack',
            x_expand: true,
        });
        this._root.add_child(this._stackBox);

        this._footerRow = new St.BoxLayout({
            style_class: 'sd-nc-footer',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._expandBtn = new St.Button({
            style_class: 'sd-nc-footer-btn',
            reactive: true,
            can_focus: true,
        });
        this._expandBtn.connect('clicked', () => {
            this._expanded = !this._expanded;
            this._renderStack();
        });

        this._clearAllBtn = new St.Button({
            label: 'Limpar tudo',
            style_class: 'sd-nc-footer-btn sd-nc-footer-clear',
            reactive: true,
            can_focus: true,
        });
        this._clearAllBtn.connect('clicked', () => this.dismissAll());

        this._footerRow.add_child(this._expandBtn);
        this._footerRow.add_child(this._clearAllBtn);
        this._root.add_child(this._footerRow);

        // Usa track_hover + notify::hover para não disparar falsos enter/leave entre filhos
        this._root.connect('notify::hover', () => {
            const hovered = Boolean(this._root?.hover);
            this._hover = hovered;
            if (hovered) {
                this._pauseAllTimers();
                this._revealHoveredCards(true);
            } else {
                this._revealHoveredCards(false);
                if (this._replyingItemId === null)
                    this._resumeAllTimers();
            }
        });

        Main.layoutManager.addChrome(this._root, {affectsStruts: false, trackFullscreen: false});
    }

    // ---- Interceptação do Banner Nativo do GNOME Shell ----

    _suppressNativeBanner(banner, notif = null) {
        if (!banner || !this._settings.get_boolean('comm-notif-replace-native'))
            return;
        try {
            banner.hide();
            banner.reactive = false;
            // Mantém notificações transitórias vivas enquanto estiverem no nosso card (destruídas no onDismiss),
            // e sempre adia _hideNotification(false) para fora de _showNotification liberando a fila do MessageTray.
            if (notif?.isTransient) {
                notif._sdWasTransient = true;
                notif.isTransient = false;
            }
            this._addEphemeralIdle(() => {
                try {
                    // Update que chegou com o banner ainda ativo não cria outro banner:
                    // o daemon religa isTransient e o card ficaria desatualizado.
                    if (notif?.isTransient) {
                        notif._sdWasTransient = true;
                        notif.isTransient = false;
                    }
                    const seen = banner._sdSnapshot;
                    if (seen && Main.messageTray?._banner === banner) {
                        const now = this._snapshot(notif);
                        if (now.length !== seen.length || now.some((v, i) => v !== seen[i])) {
                            banner._sdSnapshot = null;
                            banner._sdHandled = false;
                            banner._sdDeferred = true;
                            this._onNativeBannerAdded(banner);
                            if (banner._sdSnapshot)
                                return; // o reprocessamento agendou o próprio hide
                        }
                    }
                    if (Main.messageTray?._banner === banner &&
                        typeof Main.messageTray._hideNotification === 'function')
                        Main.messageTray._hideNotification(false);
                } catch (_e) {}
            });
        } catch (_e) {}
    }

    _snapshot(notif) {
        return [notif.title, notif.body, ...(notif.actions ?? [])];
    }

    _onNativeBannerAdded(banner) {
        if (!banner || banner._sdHandled)
            return;
        const notif = banner.notification;
        if (!notif)
            return;
        if (!this._settings.get_boolean('comm-notif-enabled'))
            return;

        // Em update (replaces_id) o banner nasce no meio do set() do daemon, antes de
        // clearActions()/addAction() e de isTransient: processa no próximo idle.
        if (notif._sdSeen && !banner._sdDeferred) {
            banner._sdDeferred = true;
            if (this._settings.get_boolean('comm-notif-replace-native'))
                banner.hide();
            this._addEphemeralIdle(() => {
                if (Main.messageTray?._banner === banner)
                    this._onNativeBannerAdded(banner);
            });
            return;
        }
        notif._sdSeen = true;

        banner._sdHandled = true;

        try {
            const info = classifyNotification(notif);
            const appKey = normalizeAppKey(info.appId, info.appName);
            const isCritical = notif.urgency === MessageTray.Urgency.CRITICAL;

            // Se o app foi silenciado pelo usuário (e não é crítica), suprime o popup nativo e não mostra card
            if (!isCritical && this._isAppMuted(appKey)) {
                this._suppressNativeBanner(banner, notif);
                if (notif._sdWasTransient) {
                    // Depois do idle que esconde o banner: destruir aqui, dentro de
                    // _showNotification, trava a fila do MessageTray.
                    this._addEphemeralIdle(() => {
                        try { notif.destroy(); } catch (_e) {}
                    });
                }
                return;
            }

            const title = String(notif.title || '');
            const body = String(notif.body || '');
            const textLow = `${title} ${body}`.toLowerCase();

            let notifDisposed = false;
            let createdItemId = null;
            this._trackedNotifs.add(notif);
            notif.connectObject('destroy', () => {
                notifDisposed = true;
                this._trackedNotifs.delete(notif);
                // Remove apenas as ações nativas pertencentes a esta notificação (preserva ações de outras agrupadas)
                if (createdItemId !== null && !this._destroyed) {
                    const liveItem = this._items.find(it => it.id === createdItemId);
                    if (liveItem && liveItem.actions.some(a => a.owner === notif)) {
                        liveItem.actions = liveItem.actions.filter(a => a.owner !== notif);
                        this._renderStack();
                    }
                }
            }, this);

            // Chama notif.activate() primeiro (abre conversa/item exato); só busca janela como fallback
            const openTarget = () => {
                if (!notifDisposed && typeof notif.activate === 'function') {
                    try {
                        notif.activate();
                        return;
                    } catch (_e) {}
                }
                const liveWin = findMatchingWindow(info.appId, info.appName);
                if (liveWin)
                    Main.activateWindow(liveWin);
            };

            // 1) Ações nativas reais da notificação (GNOME 51 Action tem label + activate())
            const actions = [];
            const seenLabels = new Set();
            const pushAction = (act) => {
                const lbl = String(act?.label || '').trim();
                if (!lbl)
                    return;
                const key = lbl.toLowerCase();
                if (seenLabels.has(key))
                    return;
                seenLabels.add(key);
                actions.push(act);
            };

            const inferNativeActionIcon = (label) => {
                const l = label.toLowerCase();
                if (/\b(galeria|fotos?|imagens?|imagem|photos?)\b/.test(l)) return 'folder-pictures-symbolic';
                if (/\b(pasta|folder|diret[óo]rio)\b|mostrar na pasta/.test(l)) return 'folder-open-symbolic';
                if (/\b(copiar|copy)\b/.test(l)) return 'edit-copy-symbolic';
                if (/\b(responder|reply)\b/.test(l)) return 'mail-reply-sender-symbolic';
                if (/\b(salvar|save)\b/.test(l)) return 'document-save-symbolic';
                if (/\b(fixar|pin)\b/.test(l)) return 'view-pin-symbolic';
                if (/\b(abrir|open|ver)\b/.test(l)) return 'external-link-symbolic';
                return null;
            };
            const NEGATIVE_ACTION_RE = /\b(recusar|rejeitar|cancelar|negar|dispensar|ignorar|apagar|remover|excluir|decline|reject|cancel|dismiss|delete|remove)\b/i;

            const nativeActions = Array.isArray(notif.actions) ? notif.actions : [];
            let hasPrimaryNative = false;
            for (const na of nativeActions) {
                const lbl = String(na?.label || '').trim();
                const hasInvoke = typeof na?.activate === 'function' || typeof na?.callback === 'function';
                if (!lbl || !hasInvoke)
                    continue;
                if (GENERIC_OPEN_RE.test(lbl) && nativeActions.length > 1)
                    continue;
                const iconName = inferNativeActionIcon(lbl);
                const isPrimary = !hasPrimaryNative && Boolean(iconName) && !NEGATIVE_ACTION_RE.test(lbl);
                if (isPrimary)
                    hasPrimaryNative = true;
                pushAction({
                    label: lbl,
                    iconName,
                    primary: isPrimary,
                    native: true,
                    owner: notif,
                    onClick: () => {
                        if (notifDisposed)
                            return;
                        try {
                            if (typeof na.activate === 'function')
                                na.activate();
                            else
                                na.callback();
                        } catch (_e) {}
                    },
                });
            }

            // 2) Resposta rápida inline (Quick Reply via GSConnect/celular)
            const onReply = resolveQuickReplyHandler(notif);

            // 3) Privacidade: SMS/mensagens do GSConnect também são sensíveis
            const isSensitive = info.category === 'chat' || info.category === 'mail' ||
                info.variant === 'galaxy-message' || Boolean(onReply);
            const screenShareOn = Boolean(global._shelldeck?.screenSharePrivacy);
            const privacyOn = Boolean(
                screenShareOn || (isSensitive && this._settings.get_boolean('smart-notifications-privacy'))
            );

            // 4) Detector automático de Código 2FA / OTP (oculta os dígitos no botão se privacidade ativa)
            const otpEnabled = this._settings.get_boolean('notif-otp-detect');
            const otpCode = otpEnabled ? detectOtpCode(title, body) : null;
            if (otpCode) {
                pushAction({
                    label: privacyOn ? 'Copiar código' : `Copiar ${otpCode}`,
                    iconName: 'edit-copy-symbolic',
                    primary: true,
                    feedbackLabel: 'Copiado',
                    onClick: () => {
                        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, otpCode);
                    },
                });
            }

            // 5) Ações contextuais de valor real (sem nunca injetar "Abrir" genérico!)
            let badgeText = null;
            let badgeTone = 'neutral';

            if (info.category === 'calendar') {
                if (info.variant === 'urgent') {
                    badgeText = 'Em breve';
                    badgeTone = 'warn';
                }
                const match = `${title} ${body}`.match(MEETING_URL_RE);
                if (match?.[0]) {
                    const url = match[0];
                    pushAction({
                        label: 'Entrar na reunião',
                        iconName: 'camera-web-symbolic',
                        primary: true,
                        onClick: () => Gio.AppInfo.launch_default_for_uri(url, null),
                    });
                }
            } else if (info.category === 'ai') {
                const st = detectAiStatus(textLow);
                if (st) {
                    badgeText = st.label;
                    badgeTone = st.tone;
                }
                if (body && actions.length < 3) {
                    pushAction({
                        label: 'Copiar saída',
                        iconName: 'edit-copy-symbolic',
                        primary: false,
                        feedbackLabel: 'Copiado',
                        onClick: () => {
                            St.Clipboard.get_default().set_text(
                                St.ClipboardType.CLIPBOARD,
                                title ? `${title}\n${body}` : body
                            );
                        },
                    });
                }
            } else if (info.category === 'galaxy' && (info.variant === 'galaxy-quickshare' || /recebid|enviad|arquivo|salvo|download/.test(textLow))) {
                const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                const dropDir = dlDir ? GLib.build_filenamev([dlDir, 'Galaxy Drop']) : null;
                const targetDir = (dropDir && GLib.file_test(dropDir, GLib.FileTest.IS_DIR)) ? dropDir : dlDir;
                if (targetDir) {
                    pushAction({
                        label: 'Mostrar na pasta',
                        iconName: 'folder-open-symbolic',
                        primary: true,
                        onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(targetDir, null), null),
                    });
                }
            } else if (actions.length === 0) {
                const pathMatch = `${title} ${body}`.match(FILE_PATH_RE);
                if (pathMatch?.[0]) {
                    const rawPath = pathMatch[0].replace(/^~\//, `${GLib.get_home_dir()}/`).replace(/[.,;)]+$/, '');
                    if (GLib.file_test(rawPath, GLib.FileTest.EXISTS)) {
                        const isDir = GLib.file_test(rawPath, GLib.FileTest.IS_DIR);
                        const dirToOpen = isDir ? rawPath : GLib.path_get_dirname(rawPath);
                        if (dirToOpen && GLib.file_test(dirToOpen, GLib.FileTest.IS_DIR)) {
                            pushAction({
                                label: isDir ? 'Abrir pasta' : 'Mostrar na pasta',
                                iconName: 'folder-open-symbolic',
                                primary: true,
                                onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(dirToOpen, null), null),
                            });
                        }
                    }
                } else if (/download|baixad/.test(textLow) && /conclu|salvo|complet/.test(textLow)) {
                    const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD);
                    if (dlDir) {
                        pushAction({
                            label: 'Abrir Downloads',
                            iconName: 'folder-download-symbolic',
                            primary: false,
                            onClick: () => Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(dlDir, null), null),
                        });
                    }
                }
            }

            // Ícone do app e possível avatar/miniatura
            const sourceIcon = notif?.source?.icon || null;
            const rawSourceIconName = notif?.source?.iconName || null;
            const notifGicon = notif?.gicon || null;
            const thumbnail = isMediaThumbnailGicon(notifGicon) ? notifGicon : null;

            const shown = this.show({
                kind: info.variant === 'whatsapp' ? 'whatsapp' : info.category,
                variant: info.variant,
                appId: info.appId,
                appName: info.appName,
                appKey,
                critical: isCritical,
                urgent: isCritical || (info.category === 'calendar' && info.variant === 'urgent'),
                sensitive: isSensitive,
                title,
                body,
                bodyMarkup: Boolean(notif.useBodyMarkup ?? notif.bodyMarkup ?? true),
                badgeText,
                badgeTone,
                iconName: rawSourceIconName,
                gicon: sourceIcon || (!thumbnail ? notifGicon : null),
                thumbnail,
                onClick: openTarget,
                onReply,
                actions,
                notifRef: notif,
                onDismiss: () => {
                    if (!notifDisposed) {
                        try {
                            if (notif._sdWasTransient)
                                notif.destroy();
                            else
                                notif.acknowledged = true;
                        } catch (_e) {}
                    }
                },
            });

            if (shown) {
                banner._sdSnapshot = this._snapshot(notif);
                createdItemId = this._lastShownItemId;
                this._suppressNativeBanner(banner, notif);
            }
        } catch (e) {
            console.error(`[meny] notificationCenter: ${e.message}`);
        }
    }

    // ---- API Pública (compatível com global._shelldeck.commNotify.show) ----

    show(payload) {
        if (this._destroyed || !this._root || this._locked || Main.sessionMode.isLocked)
            return false;
        const mon = Main.layoutManager.primaryMonitor;
        if (!payload?.isPreview && !payload?.critical && mon?.inFullscreen)
            return false;
        if (!payload?.isPreview && !this._settings.get_boolean('comm-notif-enabled'))
            return false;

        const kind = payload.kind || 'default';
        const appName = String(payload.appName || this._defaultAppName(kind)).trim();
        const appKey = payload.appKey || normalizeAppKey(payload.appId, appName);

        if (!payload.isPreview && !payload.critical && this._isAppMuted(appKey))
            return false;

        const vip = kind === 'mail' && (Boolean(payload.vip) || this._isMailVip(payload.title, payload.body));
        const durationSec = clamp(
            payload.durationSec ?? (this._settings.get_int('comm-notif-duration') || 6),
            2, 20
        );

        const cleanTitle = String(payload.title || appName).replace(/\s+/g, ' ').trim();
        const cleanBody = payload.bodyMarkup === false
            ? String(payload.body || '').trim()
            : stripMarkup(payload.body || '');

        const isSensitive = Boolean(payload.sensitive) || kind === 'whatsapp' || kind === 'chat' ||
            kind === 'mail' || payload.variant === 'galaxy-message' || Boolean(payload.onReply);
        const screenShareOn = Boolean(global._shelldeck?.screenSharePrivacy);
        const privacyOn = !payload.isPreview && Boolean(
            screenShareOn || (isSensitive && this._settings.get_boolean('smart-notifications-privacy'))
        );

        // Se o chamador direto enviou texto com 2FA, também oferece copiar código
        const actions = Array.isArray(payload.actions) ? [...payload.actions] : [];
        if (this._settings.get_boolean('notif-otp-detect') && !actions.some(a => /^copiar (?:\d|c[oó]digo)/i.test(a.label || ''))) {
            const otp = detectOtpCode(cleanTitle, cleanBody);
            if (otp) {
                actions.unshift({
                    label: privacyOn ? 'Copiar código' : `Copiar ${otp}`,
                    iconName: 'edit-copy-symbolic',
                    primary: true,
                    feedbackLabel: 'Copiado',
                    onClick: () => St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, otp),
                });
            }
        }

        // Agrupamento inteligente por conversa/app quando já existe card visível igual
        if (!payload.isPreview) {
            const existing = this._items.find(it =>
                !it.isPreview &&
                it.appKey === appKey &&
                it.title.toLowerCase() === cleanTitle.toLowerCase()
            );
            // A mesma notificação atualizada (replaces_id) não pode ser descartada:
            // remove os cards antigos dela sem chamar onDismiss().
            const ref = payload.notifRef || null;
            if (ref) {
                this._items = this._items.filter(it => {
                    if (it === existing || it.notifRef !== ref)
                        return true;
                    this._destroyCardBlur(it);
                    return false;
                });
                this._syncReplyState();
            }
            if (existing) {
                const isSameNotifUpdate = Boolean(ref && existing.notifRef === ref);
                if (!isSameNotifUpdate)
                    existing.count += 1;
                existing.timestamp = Date.now();
                if (isSameNotifUpdate) {
                    existing.lines = cleanBody ? [cleanBody] : [];
                } else if (cleanBody && existing.lines[existing.lines.length - 1] !== cleanBody) {
                    existing.lines.push(cleanBody);
                    if (existing.lines.length > MAX_GROUP_LINES)
                        existing.lines.shift();
                }
                existing.body = existing.lines.join('\n');
                // Respeita privacidade em novas mensagens agrupadas se o mouse não estiver sobre o card
                if (privacyOn && !this._hover) {
                    existing.privacyMasked = true;
                    existing.revealed = false;
                }
                // Substitui sempre pelas ações/handler da mensagem mais recente (evita botões obsoletos)
                if (!isSameNotifUpdate) {
                    try { existing.onDismiss?.(); } catch (_e) {}
                }
                existing.notifRef = ref;
                existing.onDismiss = payload.onDismiss || null;
                existing.actions = actions.slice(0, 3);
                existing.onClick = payload.onClick || existing.onClick;
                existing.onReply = payload.onReply || null;
                if (!existing.onReply && existing.subPanel === 'reply') {
                    existing.subPanel = null;
                    this._syncReplyState();
                }
                if (payload.thumbnail)
                    existing.thumbnail = payload.thumbnail;
                existing.durationMs = durationSec * 1000;
                existing.remainingMs = existing.durationMs;
                existing.timerStartUs = this._hover ? 0 : GLib.get_monotonic_time();

                // Mantém o card em resposta no topo se o usuário estiver digitando nele
                if (this._replyingItemId !== null && this._items[0]?.id === this._replyingItemId && existing.id !== this._replyingItemId) {
                    const rest = this._items.slice(1).filter(it => it !== existing);
                    this._items = [this._items[0], existing, ...rest];
                } else {
                    this._items = [existing, ...this._items.filter(it => it !== existing)];
                }
                this._lastShownItemId = existing.id;
                this._renderStack();
                this._startTick();
                return true;
            }
        }

        const item = {
            id: this._nextId++,
            kind,
            appId: String(payload.appId || ''),
            appName,
            appKey,
            vip,
            critical: Boolean(payload.critical),
            urgent: Boolean(payload.urgent || payload.critical),
            sensitive: isSensitive,
            title: cleanTitle || appName,
            body: cleanBody,
            lines: cleanBody ? [cleanBody] : [],
            privacyMasked: privacyOn && Boolean(cleanBody),
            revealed: false,
            badgeText: payload.badgeText || (vip ? 'VIP' : null),
            badgeTone: payload.badgeTone || (vip ? 'warn' : (payload.critical ? 'err' : 'neutral')),
            iconName: payload.iconName || null,
            gicon: payload.gicon || null,
            thumbnail: payload.thumbnail || null,
            onClick: payload.onClick || null,
            onReply: payload.onReply || null,
            onDismiss: payload.onDismiss || null,
            notifRef: payload.notifRef || null,
            actions: actions.slice(0, 3),
            durationMs: payload.critical ? 12000 : durationSec * 1000,
            remainingMs: payload.critical ? 12000 : durationSec * 1000,
            timerStartUs: this._hover ? 0 : GLib.get_monotonic_time(),
            timestamp: Date.now(),
            count: 1,
            isPreview: Boolean(payload.isPreview),
            animateIn: true,
            subPanel: null, // null | 'reply' | 'snooze' | 'mute'
            replyDraft: '',
            replyError: false,
            _cardActor: null,
            _progressActor: null,
            _bodyLabel: null,
            _blur: null,
        };

        // Se o usuário está digitando uma resposta no card do topo, insere o novo card logo abaixo
        // para não fechar nem roubar o foco do Quick Reply
        if (this._replyingItemId !== null && this._items[0]?.id === this._replyingItemId)
            this._items.splice(1, 0, item);
        else
            this._items.unshift(item);
        this._lastShownItemId = item.id;
        if (this._items.length > MAX_ITEMS) {
            const dropped = this._items.splice(MAX_ITEMS);
            for (const d of dropped) {
                try { d.onDismiss?.(); } catch (_e) {}
                this._destroyCardBlur(d);
            }
            this._syncReplyState();
        }

        if (!Main.overview.visible)
            this._renderStack();
        this._startTick();
        return true;
    }

    dismissAll() {
        for (const it of this._items) {
            try { it.onDismiss?.(); } catch (_e) {}
            this._destroyCardBlur(it);
        }
        this._items = [];
        this._expanded = false;
        this._replyingItemId = null;
        this._hover = false;
        this._stopTick();
        this._renderStack();
    }

    _dismissItem(itemId) {
        const idx = this._items.findIndex(it => it.id === itemId);
        if (idx < 0)
            return;
        const [removed] = this._items.splice(idx, 1);
        try { removed.onDismiss?.(); } catch (_e) {}
        this._destroyCardBlur(removed);
        this._syncReplyState();
        if (this._items.length <= 1)
            this._expanded = false;
        if (this._items.length === 0) {
            this._hover = false;
            this._stopTick();
        }
        this._renderStack();
    }

    /**
     * Garante que _replyingItemId nunca fique órfão e retoma timers quando o mouse não está sobre a pilha.
     */
    _syncReplyState() {
        if (this._replyingItemId === null)
            return;
        const activeReply = this._items.find(it => it.id === this._replyingItemId && it.subPanel === 'reply');
        if (!activeReply) {
            this._replyingItemId = null;
            this._hover = Boolean(this._root?.hover);
            if (!this._hover && this._items.length > 0)
                this._resumeAllTimers();
        }
    }

    // ---- Silenciar App & Adiar (Snooze) ----

    _isAppMuted(appKey) {
        if (!appKey)
            return false;
        const until = this._mutedUntil.get(appKey);
        if (until) {
            if (Date.now() < until)
                return true;
            this._mutedUntil.delete(appKey);
        }
        try {
            const list = this._settings.get_strv('notif-muted-apps');
            return list.includes(appKey);
        } catch (_e) {
            return false;
        }
    }

    _muteApp(appKey, permanent = false) {
        if (!appKey)
            return;
        if (permanent) {
            try {
                const list = this._settings.get_strv('notif-muted-apps');
                if (!list.includes(appKey))
                    this._settings.set_strv('notif-muted-apps', [...list, appKey]);
            } catch (e) {
                console.error(`[meny] mute app: ${e.message}`);
            }
        } else {
            this._mutedUntil.set(appKey, Date.now() + 3600_000);
        }
        this._items = this._items.filter(it => {
            if (it.appKey === appKey) {
                try { it.onDismiss?.(); } catch (_e) {}
                this._destroyCardBlur(it);
                return false;
            }
            return true;
        });
        this._syncReplyState();
        if (this._items.length === 0)
            this._stopTick();
        this._renderStack();
    }

    _snoozeItem(item, minutes) {
        const snapshot = {
            kind: item.kind,
            appId: item.appId,
            appName: item.appName,
            appKey: item.appKey,
            vip: item.vip,
            urgent: item.urgent,
            sensitive: item.sensitive,
            title: item.title,
            body: item.body,
            badgeText: 'Adiada',
            badgeTone: 'warn',
            iconName: item.iconName,
            gicon: item.gicon,
            thumbnail: item.thumbnail,
            onClick: item.onClick,
            onReply: item.onReply,
            actions: item.actions.filter(a => !a.native),
            isPreview: item.isPreview,
        };
        this._dismissItem(item.id);
        const delaySec = Math.max(10, Math.round(minutes * 60));
        const tid = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySec, () => {
            this._snoozeTimers.delete(tid);
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            // Se bloqueado ou em tela cheia, aguarda na fila para não perder o aviso adiado
            if (!this.show(snapshot))
                this._pendingSnoozed.push(snapshot);
            return GLib.SOURCE_REMOVE;
        });
        this._snoozeTimers.add(tid);
    }

    _flushPendingSnoozed() {
        if (this._destroyed || this._pendingSnoozed.length === 0)
            return;
        if (this._locked || Main.sessionMode.isLocked || Main.layoutManager.primaryMonitor?.inFullscreen)
            return;
        const queue = this._pendingSnoozed.splice(0);
        for (const snap of queue)
            this.show(snap);
    }

    // ---- Renderização da Pilha e dos Cards (Padrão GNOME Shell) ----

    _renderStack() {
        if (!this._root || !this._stackBox)
            return;

        for (const it of this._items) {
            this._destroyCardBlur(it);
            it._cardActor = null;
            it._progressActor = null;
            it._bodyLabel = null;
        }
        this._stackBox.destroy_all_children();

        if (this._items.length === 0 || Main.overview.visible || this._locked) {
            this._root.visible = false;
            this._footerRow.visible = false;
            this._setLivePillSuppressed(false);
            return;
        }

        this._setLivePillSuppressed(true);

        const stackEnabled = this._settings.get_boolean('notif-stack-enabled');
        const total = this._items.length;
        const fullRenderedIds = new Set();

        if (!stackEnabled) {
            const card = this._buildCard(this._items[0], false);
            this._items[0]._cardActor = card;
            fullRenderedIds.add(this._items[0].id);
            this._stackBox.add_child(card);
            this._footerRow.visible = total > 1;
            if (total > 1) {
                this._expandBtn.visible = false;
                this._clearAllBtn.label = `Limpar (${total})`;
            }
        } else if (this._expanded) {
            const visibleItems = this._items.slice(0, MAX_VISIBLE_EXPANDED);
            for (const it of visibleItems) {
                const card = this._buildCard(it, false);
                it._cardActor = card;
                fullRenderedIds.add(it.id);
                this._stackBox.add_child(card);
            }

            this._footerRow.visible = total > 1;
            this._expandBtn.visible = true;
            this._expandBtn.label = total > MAX_VISIBLE_EXPANDED
                ? `Recolher (+${total - MAX_VISIBLE_EXPANDED} ocultas)`
                : 'Recolher';
            this._clearAllBtn.label = `Limpar tudo (${total})`;
        } else {
            const mainCard = this._buildCard(this._items[0], false);
            this._items[0]._cardActor = mainCard;
            fullRenderedIds.add(this._items[0].id);
            this._stackBox.add_child(mainCard);

            const previews = this._items.slice(1, 1 + MAX_STACK_PREVIEWS);
            previews.forEach((it, idx) => {
                const mini = this._buildStackedPreview(it, idx);
                it._cardActor = mini;
                this._stackBox.add_child(mini);
            });

            if (total > 1) {
                this._footerRow.visible = true;
                this._expandBtn.visible = true;
                const extra = total - 1;
                this._expandBtn.label = `+${extra} ${extra === 1 ? 'notificação' : 'notificações'} · Expandir`;
                this._clearAllBtn.label = 'Limpar tudo';
            } else {
                this._footerRow.visible = false;
            }
        }

        // Garante que _replyingItemId nunca fique ativo se o card correspondente não estiver renderizado por completo
        if (this._replyingItemId !== null && !fullRenderedIds.has(this._replyingItemId)) {
            const target = this._items.find(it => it.id === this._replyingItemId);
            if (target && target.subPanel === 'reply')
                target.subPanel = null;
            this._syncReplyState();
        }

        this._root.visible = true;
        this._scheduleReposition();
    }

    _buildCard(item, isCompact = false) {
        const cardW = this._getCardWidth();
        const useBmsBlur = this._isBlurStyle() && this._hasBmsPopupBlur();
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: `sd-nc-card${item.critical ? ' sd-nc-card-critical' : ''}${useBmsBlur ? ' bms-popup-blur-target' : ''}`,
            width: cardW,
            reactive: true,
        });

        // 1) Cabeçalho padrão GNOME: [ícone 16px] [App] · [agora] [badge?]   [Snooze] [Silenciar] [×]
        const header = new St.BoxLayout({
            style_class: 'sd-nc-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        header.add_child(this._createAppIcon(item, 16));

        const appLbl = new St.Label({
            text: item.appName,
            style_class: 'sd-nc-app-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        appLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(appLbl);

        const timeLbl = new St.Label({
            text: `· ${formatRelTime(item.timestamp)}`,
            style_class: 'sd-nc-time',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        header.add_child(timeLbl);

        if (item.count > 1) {
            header.add_child(new St.Label({
                text: `+${item.count - 1}`,
                style_class: 'sd-nc-badge sd-nc-badge-count',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        if (item.badgeText) {
            header.add_child(new St.Label({
                text: item.badgeText,
                style_class: `sd-nc-badge sd-nc-badge-${item.badgeTone || 'neutral'}`,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        const snoozeBtn = new St.Button({
            style_class: `sd-nc-hdr-btn${item.subPanel === 'snooze' ? ' sd-nc-hdr-btn-active' : ''}`,
            reactive: true,
            can_focus: false,
            child: new St.Icon({icon_name: 'alarm-symbolic', icon_size: 13}),
        });
        snoozeBtn.connect('clicked', () => {
            item.subPanel = item.subPanel === 'snooze' ? null : 'snooze';
            this._syncReplyState();
            this._renderStack();
        });

        const muteBtn = new St.Button({
            style_class: `sd-nc-hdr-btn${item.subPanel === 'mute' ? ' sd-nc-hdr-btn-active' : ''}`,
            reactive: true,
            can_focus: false,
            child: new St.Icon({icon_name: 'notifications-disabled-symbolic', icon_size: 13}),
        });
        muteBtn.connect('clicked', () => {
            item.subPanel = item.subPanel === 'mute' ? null : 'mute';
            this._syncReplyState();
            this._renderStack();
        });

        const closeBtn = new St.Button({
            style_class: 'sd-nc-hdr-btn sd-nc-close',
            reactive: true,
            can_focus: false,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        closeBtn.connect('clicked', () => this._dismissItem(item.id));

        header.add_child(snoozeBtn);
        header.add_child(muteBtn);
        header.add_child(closeBtn);
        card.add_child(header);

        // 2) Corpo: [Ícone grande 32px] [Título + Corpo 2–3 linhas] [Miniatura/Avatar opcional 44px]
        const bodyRow = new St.BoxLayout({
            style_class: 'sd-nc-body-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
        });

        bodyRow.add_child(new St.Bin({
            style_class: 'sd-nc-icon-box',
            y_align: Clutter.ActorAlign.START,
            child: this._createAppIcon(item, 32),
        }));

        const textCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-nc-text-col',
            x_expand: true,
        });

        const titleLbl = new St.Label({
            text: item.title,
            style_class: 'sd-nc-title',
            x_expand: true,
        });
        titleLbl.clutter_text.line_wrap = true;
        titleLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        textCol.add_child(titleLbl);

        if (item.body) {
            const masked = item.privacyMasked && !item.revealed && !this._hover;
            const bodyLbl = new St.Label({
                text: masked ? PRIVACY_MASK : item.body,
                style_class: masked ? 'sd-nc-body sd-nc-body-muted' : 'sd-nc-body',
                x_expand: true,
            });
            bodyLbl.clutter_text.line_wrap = true;
            bodyLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            bodyLbl.clutter_text.ellipsize = (this._hover || item.revealed)
                ? Pango.EllipsizeMode.NONE
                : Pango.EllipsizeMode.END;
            if (!isCompact && !this._hover && !item.revealed)
                bodyLbl.style = 'max-height: 4.5em;';
            item._bodyLabel = bodyLbl;
            textCol.add_child(bodyLbl);
        }

        bodyRow.add_child(textCol);

        if (item.thumbnail) {
            bodyRow.add_child(new St.Bin({
                style_class: 'sd-nc-thumb',
                y_align: Clutter.ActorAlign.START,
                child: new St.Icon({
                    gicon: item.thumbnail,
                    icon_size: 44,
                    style_class: 'sd-nc-thumb-icon',
                }),
            }));
        }

        card.add_child(bodyRow);

        // 3) Sub-painel inline (Quick Reply, Snooze ou Silenciar App)
        if (item.subPanel === 'snooze') {
            card.add_child(this._buildSnoozeBar(item));
        } else if (item.subPanel === 'mute') {
            card.add_child(this._buildMuteBar(item));
        } else if (item.subPanel === 'reply' && item.onReply) {
            card.add_child(this._buildReplyBar(item));
        }

        // 4) Barra de ações reais da notificação (escondida se privada e ainda não revelada)
        const showActions = !(item.privacyMasked && !item.revealed && !this._hover);
        const hasQuickReply = Boolean(item.onReply && item.subPanel !== 'reply');
        if (showActions && (item.actions.length > 0 || hasQuickReply) && item.subPanel !== 'snooze' && item.subPanel !== 'mute') {
            const actionsBox = new St.BoxLayout({
                style_class: 'sd-nc-actions',
                x_expand: true,
            });

            if (hasQuickReply) {
                const replyBtn = new St.Button({
                    style_class: 'sd-nc-btn sd-nc-btn-primary',
                    x_expand: true,
                    reactive: true,
                    can_focus: true,
                    child: this._makeButtonContent('mail-reply-sender-symbolic', 'Responder'),
                });
                replyBtn.connect('clicked', () => {
                    item.subPanel = 'reply';
                    item.replyError = false;
                    this._replyingItemId = item.id;
                    this._pauseAllTimers();
                    this._renderStack();
                });
                actionsBox.add_child(replyBtn);
            }

            for (const act of item.actions.slice(0, hasQuickReply ? 2 : 3)) {
                const btn = new St.Button({
                    style_class: act.primary ? 'sd-nc-btn sd-nc-btn-primary' : 'sd-nc-btn',
                    x_expand: true,
                    reactive: true,
                    can_focus: true,
                    child: this._makeButtonContent(act.iconName, act.label),
                });
                btn.connect('clicked', () => {
                    try { act.onClick?.(); } catch (e) { console.error(`[meny] notif action: ${e.message}`); }
                    if (act.feedbackLabel) {
                        btn.child = this._makeButtonContent('emblem-ok-symbolic', act.feedbackLabel);
                        btn.reactive = false;
                        this._addEphemeralTimeout(650, () => this._dismissItem(item.id));
                    } else {
                        this._dismissItem(item.id);
                    }
                });
                actionsBox.add_child(btn);
            }

            card.add_child(actionsBox);
        }

        // 5) Barra de progresso ultra-discreta (2px) opcional na base do card
        if (this._settings.get_boolean('notif-show-progress')) {
            const track = new St.Widget({
                style_class: 'sd-nc-progress-track',
                x_expand: true,
                height: 2,
            });
            const fill = new St.Widget({
                style_class: 'sd-nc-progress-fill',
                height: 2,
                width: Math.round(cardW * clamp(item.remainingMs / item.durationMs, 0, 1)),
            });
            track.add_child(fill);
            item._progressActor = fill;
            card.add_child(track);
        }

        // Clique esquerdo no corpo ativa/abre a notificação; clique direito dispensa
        card.connect('button-press-event', (_a, ev) => {
            const btn = ev.get_button();
            if (btn === 3) {
                this._dismissItem(item.id);
                return Clutter.EVENT_STOP;
            }
            if (btn !== 1)
                return Clutter.EVENT_PROPAGATE;
            let src = ev.get_source();
            while (src && src !== card) {
                if (src instanceof St.Button || src instanceof St.Entry)
                    return Clutter.EVENT_PROPAGATE;
                src = src.get_parent();
            }
            if (item.onClick) {
                try { item.onClick(); } catch (e) { console.error(`[meny] notif click: ${e.message}`); }
            }
            this._dismissItem(item.id);
            return Clutter.EVENT_STOP;
        });

        // Animação limpa padrão GNOME na entrada (deslize curto + fade, sem exageros)
        if (item.animateIn) {
            item.animateIn = false;
            card.set({opacity: 0, translation_y: -12});
            card.ease({
                opacity: 255,
                translation_y: 0,
                duration: 190,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }

        return card;
    }

    _buildStackedPreview(item, depthIdx) {
        const scale = getScaleFactor();
        const w = Math.max(Math.round(300 * scale), this._getCardWidth() - Math.round((depthIdx + 1) * 16 * scale));
        const useBmsBlur = this._isBlurStyle() && this._hasBmsPopupBlur();
        const row = new St.BoxLayout({
            style_class: `sd-nc-stacked-card sd-nc-stacked-${depthIdx}${useBmsBlur ? ' bms-popup-blur-target' : ''}`,
            width: w,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: true,
        });

        row.add_child(this._createAppIcon(item, 16));

        const titleLbl = new St.Label({
            text: `${item.appName} · ${item.title}`,
            style_class: 'sd-nc-stacked-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        row.add_child(titleLbl);

        row.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 3) {
                this._dismissItem(item.id);
                return Clutter.EVENT_STOP;
            }
            this._expanded = true;
            this._renderStack();
            return Clutter.EVENT_STOP;
        });

        return row;
    }

    _buildSnoozeBar(item) {
        const bar = new St.BoxLayout({
            style_class: 'sd-nc-subbar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        bar.add_child(new St.Label({
            text: 'Adiar por:',
            style_class: 'sd-nc-subbar-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        for (const [lbl, mins] of [
            ['5 min', 5],
            ['15 min', 15],
            ['1 hora', 60],
            ['Próx. 9h', minutesUntilTomorrow9am()],
        ]) {
            const b = new St.Button({
                label: lbl,
                style_class: 'sd-nc-btn',
                x_expand: true,
                reactive: true,
                can_focus: true,
            });
            b.connect('clicked', () => this._snoozeItem(item, mins));
            bar.add_child(b);
        }
        return bar;
    }

    _buildMuteBar(item) {
        const bar = new St.BoxLayout({
            style_class: 'sd-nc-subbar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        bar.add_child(new St.Label({
            text: `Silenciar ${item.appName}:`,
            style_class: 'sd-nc-subbar-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const b1 = new St.Button({
            label: 'Por 1 hora',
            style_class: 'sd-nc-btn',
            x_expand: true,
            reactive: true,
            can_focus: true,
        });
        b1.connect('clicked', () => this._muteApp(item.appKey, false));

        const b2 = new St.Button({
            label: 'Sempre',
            style_class: 'sd-nc-btn sd-nc-btn-danger',
            x_expand: true,
            reactive: true,
            can_focus: true,
        });
        b2.connect('clicked', () => this._muteApp(item.appKey, true));

        bar.add_child(b1);
        bar.add_child(b2);
        return bar;
    }

    _buildReplyBar(item) {
        const bar = new St.BoxLayout({
            style_class: 'sd-nc-reply-bar',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const entry = new St.Entry({
            text: item.replyDraft || '',
            hint_text: item.replyError ? 'Não foi possível enviar · tente novamente' : 'Escrever resposta…',
            style_class: item.replyError ? 'sd-nc-reply-entry sd-nc-reply-entry-err' : 'sd-nc-reply-entry',
            x_expand: true,
            can_focus: true,
        });

        // Preserva o rascunho se _renderStack() rodar enquanto o usuário digita
        entry.clutter_text.connect('text-changed', () => {
            item.replyDraft = entry.get_text() || '';
            if (item.replyError)
                item.replyError = false;
        });

        const send = () => {
            const txt = (entry.get_text() || '').trim();
            if (!txt)
                return;
            let ok = true;
            try {
                const res = item.onReply?.(txt);
                if (res === false)
                    ok = false;
            } catch (e) {
                console.error(`[meny] quickReply: ${e.message}`);
                ok = false;
            }
            if (!ok) {
                item.replyError = true;
                this._renderStack();
                return;
            }
            item.replyDraft = '';
            item.replyError = false;
            item.subPanel = null;
            this._dismissItem(item.id);
            this._syncReplyState();
        };

        entry.clutter_text.connect('activate', send);
        entry.clutter_text.connect('key-press-event', (_a, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                item.subPanel = null;
                item.replyError = false;
                this._syncReplyState();
                this._renderStack();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const sendBtn = new St.Button({
            label: 'Enviar',
            style_class: 'sd-nc-btn sd-nc-btn-primary',
            reactive: true,
            can_focus: true,
        });
        sendBtn.connect('clicked', send);

        bar.add_child(entry);
        bar.add_child(sendBtn);

        this._addEphemeralIdle(() => {
            if (entry.mapped) {
                entry.grab_key_focus();
                const len = (item.replyDraft || '').length;
                if (len > 0)
                    entry.clutter_text.set_cursor_position(len);
            }
        });

        return bar;
    }

    _makeButtonContent(iconName, label) {
        if (!iconName)
            return new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER});
        const box = new St.BoxLayout({
            style_class: 'sd-nc-btn-inner',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(new St.Icon({icon_name: iconName, icon_size: 14}));
        box.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
        return box;
    }

    _createAppIcon(item, size) {
        const icon = new St.Icon({
            icon_size: size,
            style_class: size <= 18 ? 'sd-nc-hdr-icon' : 'sd-nc-main-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const idHay = `${item.appId} ${item.appName} ${item.title}`.toLowerCase();
        if (item.kind === 'whatsapp' && this._waGicon) {
            icon.gicon = this._waGicon;
        } else if (item.kind === 'ai' && /claude|anthropic/.test(idHay) && this._claudeGicon) {
            icon.gicon = this._claudeGicon;
        } else if (item.kind === 'ai' && /antigravity|gemini/.test(idHay) && this._geminiGicon) {
            icon.gicon = this._geminiGicon;
        } else if (item.gicon) {
            icon.gicon = item.gicon;
        } else if (item.iconName) {
            icon.icon_name = item.iconName;
        } else {
            icon.icon_name = this._defaultIconName(item.kind);
        }
        return icon;
    }

    _defaultIconName(kind) {
        const map = {
            whatsapp: 'mail-message-new-symbolic',
            chat: 'mail-message-new-symbolic',
            mail: 'mail-unread-symbolic',
            calendar: 'x-office-calendar-symbolic',
            ai: 'utilities-terminal-symbolic',
            galaxy: 'phone-symbolic',
            system: 'preferences-system-notifications-symbolic',
        };
        return map[kind] || 'preferences-system-notifications-symbolic';
    }

    _defaultAppName(kind) {
        const map = {
            whatsapp: 'WhatsApp',
            chat: 'Mensagem',
            mail: 'E-mail',
            calendar: 'Agenda',
            ai: 'IA · Dev',
            galaxy: 'Smartphone',
            system: 'Sistema',
        };
        return map[kind] || 'Notificação';
    }

    // ---- Posicionamento (sempre no centro, abaixo do relógio, HiDPI-aware) ----

    _getCardWidth() {
        const scale = getScaleFactor();
        const desired = Math.round(CARD_WIDTH_BASE * scale);
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return desired;
        return Math.min(desired, Math.max(Math.round(320 * scale), mon.width - Math.round(32 * scale)));
    }

    _scheduleReposition() {
        if (this._layoutIdleId)
            return;
        this._layoutIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutIdleId = 0;
            if (!this._destroyed)
                this._reposition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _reposition() {
        if (!this._root || !this._root.visible)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const scale = getScaleFactor();
        const panelH = Main.panel?.height ?? Math.round(32 * scale);
        const [, natW] = this._root.get_preferred_width(-1);
        const w = Math.max(this._getCardWidth(), Math.round(natW || this._getCardWidth()));
        const x = Math.round(mon.x + (mon.width - w) / 2);
        const y = Math.round(mon.y + panelH + Math.round(10 * scale));
        this._root.set_position(x, y);
        this._syncBlurs();
    }

    _isBlurStyle() {
        return this._settings?.get_string('visual-style') === 'gnome-blur';
    }

    _hasBmsPopupBlur() {
        try {
            return Boolean(global.blur_my_shell?._popup?.enabled);
        } catch (_e) {
            return false;
        }
    }

    _syncBlurs() {
        // Reaproveita o blur de cards que continuam com o mesmo ator visível: recriar RoundedBlur
        // (até 9 Shell.BlurEffect + sheen) a cada hover/notificação custa compilação de pipeline e FBOs.
        const canReuse = this._root?.visible && this._root.get_parent() && this._isBlurStyle() &&
            !this._hasBmsPopupBlur() && Shell.BlurEffect;
        for (const it of this._items) {
            const a = it._cardActor;
            if (canReuse && it._blur && it._blurActor === a && a?.visible && a.get_stage())
                continue;
            this._destroyCardBlur(it);
        }
        if (!this._root?.visible || !this._root.get_parent())
            return;
        if (!this._isBlurStyle())
            return;

        // Quando o Blur my Shell está ativo, delega o desfoque arredondado por shader GPU
        // via classe opt-in `bms-popup-blur-target` (sem faixas retangulares e sem desalinhamento).
        if (this._hasBmsPopupBlur()) {
            for (const item of this._items) {
                const actor = item._cardActor;
                if (actor && !actor.has_style_class_name('bms-popup-blur-target'))
                    actor.add_style_class_name('bms-popup-blur-target');
            }
            try {
                global.blur_my_shell._popup.queue_try_blur(this._root);
            } catch (_e) {}
            return;
        }

        if (!Shell.BlurEffect)
            return;

        const rad = Math.round(CARD_RADIUS_BASE * getScaleFactor());
        for (const item of this._items) {
            const actor = item._cardActor;
            if (!actor || !actor.visible)
                continue;
            if (item._blur) {
                item._blurSync?.();
                continue;
            }
            const [cw, ch] = actor.get_transformed_size();
            if (cw < 4 || ch < 4)
                continue;
            try {
                // Insere o blur como irmão de _root no uiGroup (nunca dentro do _stackBox!)
                const blur = new RoundedBlur(this._root, rad, {maxBands: 2, bindOpacity: false, radiusActor: actor});
                const syncOne = () => {
                    if (this._destroyed || !item._blur || !actor.get_stage() || !actor.visible)
                        return;
                    const [ax, ay] = actor.get_transformed_position();
                    const [aw, ah] = actor.get_transformed_size();
                    if (aw >= 4 && ah >= 4)
                        blur.layout(Math.round(ax), Math.round(ay), Math.round(aw), Math.round(ah));
                };
                item._blur = blur;
                item._blurSync = syncOne;
                item._blurOwner = {};
                item._blurActor = actor;
                actor.bind_property('opacity', blur._root, 'opacity', GObject.BindingFlags.SYNC_CREATE);
                if (blur._sheen)
                    actor.bind_property('opacity', blur._sheen, 'opacity', GObject.BindingFlags.SYNC_CREATE);
                this._root.bind_property('visible', blur._root, 'visible', GObject.BindingFlags.SYNC_CREATE);
                actor.connectObject('notify::allocation', syncOne, item._blurOwner);
                syncOne();
                // Acompanha a animação de entrada (translation_y: -12 -> 0 em 190ms)
                let ticks = 0;
                item._blurTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                    if (this._destroyed || !item._blur) {
                        item._blurTimerId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    syncOne();
                    if (++ticks >= 8) {
                        item._blurTimerId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                });
            } catch (_e) {}
        }
    }

    _destroyCardBlur(item) {
        if (!item)
            return;
        if (item._blurTimerId) {
            try { GLib.source_remove(item._blurTimerId); } catch (_e) {}
            item._blurTimerId = 0;
        }
        if (item._blurActor && item._blurOwner) {
            try { item._blurActor.disconnectObject(item._blurOwner); } catch (_e) {}
        }
        item._blurActor = null;
        item._blurOwner = null;
        item._blurSync = null;
        if (item._blur) {
            try { item._blur.destroy(); } catch (_e) {}
            item._blur = null;
        }
    }

    // ---- Temporizador, Hover & Privacidade ----

    _revealHoveredCards(reveal) {
        let needsRerender = false;
        for (const it of this._items) {
            if (it.privacyMasked) {
                if (reveal && !it.revealed) {
                    it.revealed = true;
                    needsRerender = true;
                } else if (!reveal && it.revealed && this._replyingItemId !== it.id) {
                    it.revealed = false;
                    needsRerender = true;
                }
            } else if (it._bodyLabel) {
                if (reveal) {
                    it._bodyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                    it._bodyLabel.style = null;
                } else {
                    it._bodyLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    it._bodyLabel.style = 'max-height: 4.5em;';
                }
            }
        }
        if (needsRerender)
            this._renderStack();
        else
            this._scheduleReposition();
    }

    _pauseAllTimers() {
        const now = GLib.get_monotonic_time();
        for (const it of this._items) {
            if (it.timerStartUs > 0) {
                const elapsedMs = (now - it.timerStartUs) / 1000;
                it.remainingMs = Math.max(1500, it.remainingMs - elapsedMs);
                it.timerStartUs = 0;
            }
        }
    }

    _resumeAllTimers() {
        const now = GLib.get_monotonic_time();
        for (const it of this._items) {
            it.remainingMs = Math.max(2000, it.remainingMs);
            it.timerStartUs = now;
        }
    }

    _addEphemeralTimeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._ephemeralTimers.delete(id);
            if (!this._destroyed)
                fn();
            return GLib.SOURCE_REMOVE;
        });
        this._ephemeralTimers.add(id);
    }

    _addEphemeralIdle(fn) {
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._ephemeralTimers.delete(id);
            if (!this._destroyed)
                fn();
            return GLib.SOURCE_REMOVE;
        });
        this._ephemeralTimers.add(id);
    }

    _startTick() {
        if (this._tickId)
            return;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (this._destroyed || this._items.length === 0) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._hover || this._replyingItemId !== null || Main.overview.visible)
                return GLib.SOURCE_CONTINUE;

            const now = GLib.get_monotonic_time();
            const cardW = this._getCardWidth();
            const expired = [];

            for (const it of this._items) {
                if (it.timerStartUs <= 0)
                    it.timerStartUs = now;
                const elapsedMs = (now - it.timerStartUs) / 1000;
                const left = it.remainingMs - elapsedMs;
                if (left <= 0) {
                    expired.push(it.id);
                } else if (it._progressActor) {
                    const frac = clamp(left / it.durationMs, 0, 1);
                    it._progressActor.width = Math.max(0, Math.round(cardW * frac));
                }
            }

            for (const id of expired)
                this._dismissItem(id);

            return this._items.length > 0 ? GLib.SOURCE_CONTINUE : (this._tickId = 0, GLib.SOURCE_REMOVE);
        });
    }

    _stopTick() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    // ---- Previews disparados pelas Preferências ----

    _onPreviewKey() {
        const raw = this._settings.get_string('comm-notif-preview');
        if (!raw || this._destroyed)
            return;
        const [target] = raw.split('|');

        if (target === 'whatsapp') {
            this.show({
                kind: 'whatsapp',
                appName: 'WhatsApp',
                isPreview: true,
                durationSec: 8,
                title: 'Ana Clara',
                body: 'Oi! Já saiu o novo visual das notificações no padrão GNOME? Ficou bem mais legível agora.',
                onReply: txt => {
                    Main.notify('Resposta enviada', `Para Ana Clara: "${txt}"`);
                    return true;
                },
                actions: [
                    {label: 'Marcar como lida', onClick: () => {}},
                ],
                onClick: () => this._findApplet('whatsapp')?.menu?.toggle?.(),
            });
        } else if (target === 'otp') {
            this.show({
                kind: 'chat',
                appName: 'Mensagens',
                iconName: 'mail-message-new-symbolic',
                isPreview: true,
                durationSec: 8,
                title: 'Google · Código de verificação',
                body: 'Use o código G-482910 para confirmar seu login. Não compartilhe com ninguém.',
            });
        } else if (target === 'mail' || target === 'mail-vip') {
            const vip = target === 'mail-vip';
            this.show({
                kind: 'mail',
                appName: 'E-mail',
                vip,
                isPreview: true,
                durationSec: 8,
                title: vip ? 'Diretoria · Aprovação Projeto' : 'GitHub · Pull Request #42',
                body: vip
                    ? 'Aprovado! Podemos seguir com o lançamento da nova versão ainda esta semana.'
                    : 'Novo comentário em "feat: unified gnome-shell notifications".',
                actions: [
                    {label: 'Marcar como lida', onClick: () => {}},
                    {label: 'Arquivar', onClick: () => {}},
                ],
                onClick: () => this._findApplet('mail')?.menu?.toggle?.(),
            });
        } else if (target === 'meeting') {
            this.show({
                kind: 'calendar',
                appName: 'Agenda',
                urgent: true,
                badgeText: 'Em breve',
                badgeTone: 'warn',
                isPreview: true,
                durationSec: 8,
                title: 'Daily de Produto · começa em 5 min',
                body: 'Reunião semanal de alinhamento — https://meet.google.com/abc-defg-hij',
                actions: [
                    {
                        label: 'Entrar na reunião',
                        iconName: 'camera-web-symbolic',
                        primary: true,
                        onClick: () => Gio.AppInfo.launch_default_for_uri('https://meet.google.com/abc-defg-hij', null),
                    },
                ],
            });
        } else if (target === 'ai') {
            this.show({
                kind: 'ai',
                appName: 'Antigravity',
                badgeText: 'Concluído',
                badgeTone: 'ok',
                isPreview: true,
                durationSec: 8,
                title: 'Build e testes finalizados',
                body: 'Todos os 24 testes passaram sem erros em 3,2s.',
                actions: [
                    {
                        label: 'Copiar saída',
                        iconName: 'edit-copy-symbolic',
                        feedbackLabel: 'Copiado',
                        onClick: () => St.Clipboard.get_default().set_text(
                            St.ClipboardType.CLIPBOARD,
                            'Todos os 24 testes passaram sem erros em 3,2s.'
                        ),
                    },
                ],
            });
        } else if (target === 'stack' || target === 'tour') {
            this.show({
                kind: 'system',
                appName: 'Downloads',
                iconName: 'folder-download-symbolic',
                isPreview: true,
                durationSec: 10,
                title: 'Download concluído',
                body: 'shelldeck-2.9.0.rpm foi salvo na pasta Downloads.',
                actions: [
                    {label: 'Mostrar na pasta', iconName: 'folder-open-symbolic', primary: true, onClick: () => {}},
                ],
            });
            this.show({
                kind: 'mail',
                appName: 'E-mail',
                isPreview: true,
                durationSec: 10,
                title: 'GitHub · Review solicitado',
                body: 'Você foi marcado como revisor em "refactor: notification center".',
                actions: [
                    {label: 'Marcar como lida', onClick: () => {}},
                    {label: 'Arquivar', onClick: () => {}},
                ],
            });
            this.show({
                kind: 'whatsapp',
                appName: 'WhatsApp',
                isPreview: true,
                durationSec: 10,
                title: 'Ana Clara',
                body: 'Testando a pilha inteligente com 3 notificações ao mesmo tempo!',
                onReply: txt => {
                    Main.notify('Resposta enviada', `Para Ana Clara: "${txt}"`);
                    return true;
                },
                actions: [
                    {label: 'Marcar como lida', onClick: () => {}},
                ],
            });
        } else if (target === 'grouped') {
            for (const msg of [
                'Oi! Conseguiu revisar a nova versão?',
                'Subi os ajustes de agrupamento das notificações.',
                'Me avisa quando testar para fecharmos a release!',
            ]) {
                this.show({
                    kind: 'whatsapp',
                    appName: 'WhatsApp',
                    isPreview: true,
                    durationSec: 10,
                    title: 'Ana Clara',
                    body: msg,
                    onReply: txt => {
                        Main.notify('Resposta enviada', `Para Ana Clara: "${txt}"`);
                        return true;
                    },
                    actions: [
                        {label: 'Marcar como lida', onClick: () => {}},
                    ],
                });
            }
        }
    }

    // ---- Helpers ----

    _isMailVip(title, body) {
        try {
            const vip = this._settings.get_strv('mail-vip').map(v => v.trim().toLowerCase()).filter(Boolean);
            if (!vip.length)
                return false;
            const hay = `${title || ''} ${body || ''}`.toLowerCase();
            return vip.some(v => hay.includes(v));
        } catch (_e) {
            return false;
        }
    }

    _findApplet(id) {
        return this._getManager?.()?.applets?.find(a => a.appletId === id) ?? null;
    }

    _setLivePillSuppressed(suppress) {
        if (this._suppressingLivePill === suppress)
            return;
        this._suppressingLivePill = suppress;
        try {
            this._getLivePill?.()?.setSuppressed?.(suppress);
        } catch (_e) {}
    }

    destroy() {
        this._destroyed = true;
        this._stopTick();
        if (this._layoutIdleId) {
            GLib.source_remove(this._layoutIdleId);
            this._layoutIdleId = 0;
        }
        for (const tid of this._snoozeTimers) {
            try { GLib.source_remove(tid); } catch (_e) {}
        }
        this._snoozeTimers.clear();
        for (const tid of this._ephemeralTimers) {
            try { GLib.source_remove(tid); } catch (_e) {}
        }
        this._ephemeralTimers.clear();
        for (const it of this._items)
            this._destroyCardBlur(it);
        this._items = [];
        this._pendingSnoozed = [];
        for (const n of this._trackedNotifs) {
            try { n.disconnectObject(this); } catch (_e) {}
        }
        this._trackedNotifs.clear();
        this._mutedUntil.clear();
        this._setLivePillSuppressed(false);

        try { Main.messageTray?._bannerBin?.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.panel?.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}

        if (this._root) {
            try { Main.layoutManager.removeChrome(this._root); } catch (_e) {}
            try { this._root.destroy(); } catch (_e) {}
            this._root = null;
            this._stackBox = null;
            this._footerRow = null;
        }
        this._waGicon = null;
        this._geminiGicon = null;
        this._claudeGicon = null;
    }
}
