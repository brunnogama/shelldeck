// Notificações Personalizadas no Topo Centro (Todas as Notificações) — ShellDeck Liquid Glass
// 5 estilos testáveis de animação nascendo do ícone simbólico no topo centro e expandindo para a direita:
//   1. unfold   — Liquid Unfold (gota circular que estica suavemente para a direita)
//   2. ribbon   — Gaveta / Bandeira Deslizante (ícone fixo + faixa saindo de trás + barra de progresso)
//   3. pulse    — Pulso + Micro-animação Temática (ripple luminoso + balanço/lift + shimmer especular)
//   4. twostage — Expansão em 2 Estágios (discreto no 1º estágio → expande com ações rápidas no hover)
//   5. livepill — Integrada à Live Pill (nasce da Ilha Dinâmica no topo centro e restaura ao sair)
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {RoundedBlur} from './blur.js';

const ICON_PILL_SIZE = 44;
const FULL_WIDTH = 412;
const COMPACT_WIDTH = 224;
const PILL_HEIGHT = 48;
const COMPACT_HEIGHT = 36;
const LIVEPILL_HEIGHT = 54;
const EXPANDED_HEIGHT = 102;
const MAX_EXPANDED_HEIGHT = 188;
const LIVEPILL_START_W = 148;
const MAX_QUEUE = 6;
const TICK_MS = 16;
const PRIVACY_MASK = 'Mensagem privada · passe o mouse para ler';

const STYLE_CLASSES = ['sd-comm-s-unfold', 'sd-comm-s-ribbon', 'sd-comm-s-pulse', 'sd-comm-s-twostage', 'sd-comm-s-livepill'];

const STYLE_LABELS = {
    unfold:   'Liquid Unfold',
    ribbon:   'Gaveta Deslizante',
    pulse:    'Pulso & Shimmer',
    twostage: '2 Estágios (Hover)',
    livepill: 'Live Pill Unificada',
};

const KIND_THEMES = {
    whatsapp: {accent: '#6ee7b7', cls: 'sd-comm-wa',   icon: 'mail-message-new-symbolic',                 tag: 'WhatsApp', wiggle: true},
    chat:     {accent: '#93c5fd', cls: 'sd-comm-chat', icon: 'mail-message-new-symbolic',                 tag: 'Mensagem', wiggle: true},
    mail:     {accent: '#93c5fd', cls: 'sd-comm-mail', icon: 'mail-unread-symbolic',                      tag: 'E-mail',   wiggle: false},
    calendar: {accent: '#d8b4fe', cls: 'sd-comm-cal',  icon: 'x-office-calendar-symbolic',                tag: 'Agenda',   wiggle: true},
    ai:       {accent: '#c4b5fd', cls: 'sd-comm-ai',   icon: 'utilities-terminal-symbolic',               tag: 'IA · Dev', wiggle: false},
    galaxy:   {accent: '#e2e8f0', cls: 'sd-comm-sys',  icon: 'phone-symbolic',                            tag: 'Mobile',   wiggle: false},
    system:   {accent: '#e2e8f0', cls: 'sd-comm-sys',  icon: 'preferences-system-notifications-symbolic', tag: 'Sistema',  wiggle: false},
    default:  {accent: '#e2e8f0', cls: 'sd-comm-sys',  icon: 'preferences-system-notifications-symbolic', tag: 'Aviso',    wiggle: false},
};

const ALL_THEME_CLASSES = ['sd-comm-wa', 'sd-comm-chat', 'sd-comm-mail', 'sd-comm-vip', 'sd-comm-cal', 'sd-comm-ai', 'sd-comm-sys'];

function hexToRgb(hex) {
    const clean = String(hex || '#4da6ff').replace('#', '');
    if (clean.length !== 6)
        return [0.3, 0.65, 1.0];
    return [
        parseInt(clean.slice(0, 2), 16) / 255,
        parseInt(clean.slice(2, 4), 16) / 255,
        parseInt(clean.slice(4, 6), 16) / 255,
    ];
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function stripMarkup(text) {
    return String(text || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

function easeOutExpo(t) {
    return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

function easeOutBack(t) {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export class CommNotifyController {
    constructor(settings, extDir, getManager, getLivePill) {
        this._settings = settings;
        this._extDir = extDir;
        this._getManager = getManager;
        this._getLivePill = getLivePill;
        this._destroyed = false;
        this._locked = false;
        this._gen = 0;

        // Cached symbolic icons (WhatsApp, Antigravity/Gemini, Claude)
        this._waGicon = null;
        this._geminiGicon = null;
        this._claudeGicon = null;

        // UI Actors
        this._wrap = null;
        this._blur = null;
        this._fxCanvas = null;
        this._innerClip = null;
        this._rippleCanvas = null;
        this._inner = null;
        this._iconWrap = null;
        this._icon = null;
        this._dot = null;
        this._countBadge = null;
        this._clipBox = null;
        this._contentCol = null;
        this._headerRow = null;
        this._titleLbl = null;
        this._tagLbl = null;
        this._bodyLbl = null;
        this._actionsRow = null;
        this._closeBtn = null;

        // State
        this._queue = [];
        this._active = null;
        this._hover = false;
        this._stage2Open = false;
        this._dismissing = false;
        this._suppressingLivePill = false;

        // Animation & Timers
        this._tickId = 0;
        this._phaseTimerId = 0;
        this._dismissTimerId = 0;
        this._tourTimerId = 0;
        this._dismissStartUs = 0;
        this._durationMs = 5000;
        this._remainingMs = 5000;

        // Animated geometry (current vs target)
        this._anchorX = 0;
        this._anchorY = 0;
        this._curW = ICON_PILL_SIZE;
        this._curH = PILL_HEIGHT;
        this._fromW = ICON_PILL_SIZE;
        this._toW = ICON_PILL_SIZE;
        this._fromH = PILL_HEIGHT;
        this._toH = PILL_HEIGHT;
        this._morphStartUs = 0;
        this._morphDurMs = 340;
        this._morphMode = 'expo';

        // Visual FX state
        this._accent = '#25d366';
        this._rippleProg = 1;
        this._shimmerProg = 1;
        this._progressFrac = 1;
        this._wiggleStartUs = 0;
        this._dotPhase = 0;
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this.dismissAll();
    }

    enable() {
        this._destroyed = false;
        this._locked = Boolean(Main.sessionMode.isLocked);
        this._waGicon = this._loadLocalGicon('assets', 'whatsapp-symbolic.svg');
        this._geminiGicon = this._loadLocalGicon('icons', 'gemini-symbolic.svg');
        this._claudeGicon = this._loadLocalGicon('assets', 'claude-symbolic.svg');
        this._build();

        this._settings.connectObject(
            'changed::comm-notif-preview', () => this._onPreviewKey(),
            'changed::comm-notif-enabled', () => {
                if (!this._settings.get_boolean('comm-notif-enabled'))
                    this.dismissAll();
            },
            'changed::visual-style', () => {
                if (this._active && this._wrap?.visible) {
                    this._syncBlur(this._active.style);
                    this._applyGeometry(this._curW, this._curH);
                }
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                this._recomputeAnchor();
                if (this._active && this._wrap?.visible)
                    this._applyGeometry(this._curW, this._curH);
            },
            this
        );
        global.display.connectObject(
            'in-fullscreen-changed', () => {
                if (Main.layoutManager.primaryMonitor?.inFullscreen && this._active && !this._active.isPreview)
                    this.dismissAll();
            },
            this
        );
        Main.overview.connectObject(
            'showing', () => {
                if (this._active)
                    this._dismissCurrent(true);
            },
            'hidden', () => {
                if (!this._destroyed && !this._locked && !Main.sessionMode.isLocked &&
                    !Main.layoutManager.primaryMonitor?.inFullscreen &&
                    !this._active && this._queue.length > 0) {
                    const next = this._queue.shift();
                    this._presentItem(next);
                }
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
        this._rippleCanvas = new St.DrawingArea({
            width: 92,
            height: 92,
            reactive: false,
            visible: false,
        });
        this._rippleCanvas.connect('repaint', area => this._drawRipple(area));
        Main.layoutManager.addChrome(this._rippleCanvas, {affectsStruts: false, trackFullscreen: false});

        const wrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'popup-menu-content sd-comm-wrap',
            reactive: true,
            clip_to_allocation: false,
            visible: false,
        });
        wrap.set_pivot_point(0.5, 0.5);

        this._fxCanvas = new St.DrawingArea({x_expand: true, y_expand: true, reactive: false});
        this._fxCanvas.connect('repaint', area => this._drawFx(area));
        wrap.add_child(this._fxCanvas);

        this._inner = new St.BoxLayout({
            style_class: 'sd-comm-inner',
            x_expand: true,
            y_expand: true,
            y_align: Clutter.ActorAlign.FILL,
        });

        this._iconWrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-comm-icon-wrap',
            width: ICON_PILL_SIZE,
            height: PILL_HEIGHT,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._iconWrap.set_pivot_point(0.5, 0.5);

        this._icon = new St.Icon({
            icon_name: 'preferences-system-notifications-symbolic',
            icon_size: 20,
            style_class: 'sd-comm-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._icon.set_pivot_point(0.5, 0.5);
        this._iconWrap.add_child(this._icon);

        this._dot = new St.Widget({
            style_class: 'sd-comm-dot',
            width: 8,
            height: 8,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        this._iconWrap.add_child(this._dot);

        this._countBadge = new St.Label({
            text: '',
            style_class: 'sd-comm-count',
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.END,
            visible: false,
        });
        this._iconWrap.add_child(this._countBadge);

        this._inner.add_child(this._iconWrap);

        this._clipBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            clip_to_allocation: true,
            x_expand: true,
            y_expand: true,
        });

        this._contentCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-comm-content',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._headerRow = new St.BoxLayout({
            style_class: 'sd-comm-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._titleLbl = new St.Label({
            text: '',
            style_class: 'sd-comm-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._tagLbl = new St.Label({
            text: '',
            style_class: 'sd-comm-tag',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._closeBtn = new St.Button({
            style_class: 'sd-comm-close',
            reactive: true,
            can_focus: false,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
        });
        this._closeBtn.connect('clicked', () => this._dismissCurrent(false));

        this._headerRow.add_child(this._titleLbl);
        this._headerRow.add_child(this._tagLbl);
        this._headerRow.add_child(this._closeBtn);

        this._bodyLbl = new St.Label({
            text: '',
            style_class: 'sd-comm-body',
            x_expand: true,
        });
        this._bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._actionsRow = new St.BoxLayout({
            style_class: 'sd-comm-actions',
            x_expand: true,
            visible: false,
        });

        this._contentCol.add_child(this._headerRow);
        this._contentCol.add_child(this._bodyLbl);
        this._contentCol.add_child(this._actionsRow);
        this._clipBox.add_child(this._contentCol);
        this._inner.add_child(this._clipBox);

        // Contêiner intermediário com clip_to_allocation: recorta _inner/_iconWrap sem cortar o box-shadow do wrap
        this._innerClip = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
        });
        this._innerClip.add_child(this._inner);
        wrap.add_child(this._innerClip);

        wrap.connect('enter-event', () => {
            this._hover = true;
            this._pauseDismissTimer();
            if (this._active && !this._dismissing && !this._stage2Open) {
                const needsReveal = this._active.privacyMasked || this._active.style === 'twostage' || Boolean(this._active.body);
                if (needsReveal || this._actionsRow.get_n_children() > 0)
                    this._openStage2();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('leave-event', () => {
            this._hover = false;
            if (this._active && !this._dismissing)
                this._scheduleDismiss(Math.max(1800, Math.min(this._remainingMs, 2600)));
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('button-press-event', (_a, ev) => {
            const btn = ev.get_button();
            if (btn === 3) {
                this._dismissCurrent(false);
                return Clutter.EVENT_STOP;
            }
            if (btn !== 1)
                return Clutter.EVENT_PROPAGATE;
            let src = ev.get_source();
            while (src && src !== wrap) {
                if (src instanceof St.Button)
                    return Clutter.EVENT_PROPAGATE;
                src = src.get_parent();
            }
            if (this._active?.onClick) {
                try { this._active.onClick(); } catch (e) { console.error(`[meny] commNotify click: ${e.message}`); }
            }
            this._dismissCurrent(false);
            return Clutter.EVENT_STOP;
        });

        Main.layoutManager.addChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
    }

    // ---- API Pública ----

    /**
     * Exibe uma notificação animada personalizada no topo centro.
     * Retorna true se foi exibida ou enfileirada; false se ignorada (locked, overview, fullscreen, desativada).
     */
    show(payload) {
        if (this._destroyed || !this._wrap || this._locked || Main.sessionMode.isLocked || Main.overview.visible)
            return false;
        const mon = Main.layoutManager.primaryMonitor;
        if (!payload?.isPreview && mon?.inFullscreen)
            return false;
        if (!payload?.isPreview && !this._settings.get_boolean('comm-notif-enabled'))
            return false;

        const kind = KIND_THEMES[payload.kind] ? payload.kind : 'default';
        const theme = KIND_THEMES[kind];
        const vip = kind === 'mail' && (Boolean(payload.vip) || this._isMailVip(payload.title, payload.body));
        const urgent = Boolean(payload.urgent);
        const style = payload.style || this._settings.get_string('comm-notif-style') || 'unfold';
        const durationSec = clamp(
            payload.durationSec ?? (this._settings.get_int('comm-notif-duration') || 5),
            2, 15
        );

        const cleanTitle = String(payload.title || theme.tag).replace(/\s+/g, ' ').trim();
        const cleanBody = payload.bodyMarkup === false
            ? String(payload.body || '').replace(/\s+/g, ' ').trim()
            : stripMarkup(payload.body || '');

        // Respeita o Modo Privacidade em mensagens (WhatsApp / Chat) ou Modo Compartilhamento de Tela ativo
        const isChatKind = kind === 'whatsapp' || kind === 'chat';
        const privacyOn = !payload.isPreview && isChatKind &&
            Boolean(this._settings.get_boolean('smart-notifications-privacy') || global._shelldeck?.screenSharePrivacy);

        const item = {
            kind,
            appId: String(payload.appId || ''),
            vip,
            urgent,
            style,
            title: cleanTitle || theme.tag,
            body: cleanBody,
            privacyMasked: privacyOn && Boolean(cleanBody),
            badgeText: payload.badgeText || (vip ? '★ VIP' : (urgent ? 'Em breve' : theme.tag)),
            iconName: payload.iconName || null,
            gicon: payload.gicon || null,
            accent: payload.accent || (vip ? '#f6cf78' : (urgent ? '#fca5a5' : theme.accent)),
            onClick: payload.onClick || null,
            actions: Array.isArray(payload.actions) ? payload.actions : [],
            durationMs: durationSec * 1000,
            count: 1,
            isPreview: Boolean(payload.isPreview),
        };

        // Agrupa contador se já existe notificação ativa do mesmo app, remetente e categoria
        if (!item.isPreview && this._active && !this._dismissing &&
            this._active.kind === item.kind &&
            this._active.appId === item.appId &&
            this._active.title === item.title) {
            this._active.count = (this._active.count || 1) + 1;
            if (item.body)
                this._active.body = item.body;
            // Não expõe o texto se ainda está mascarado por privacidade ou no estágio 1 do twostage
            const bodyHidden = (this._active.privacyMasked || this._active.style === 'twostage') && !this._stage2Open;
            if (!bodyHidden) {
                this._bodyLbl.text = this._active.body;
                if (this._stage2Open) {
                    const targetW = FULL_WIDTH + 20;
                    const hasActions = this._actionsRow.get_n_children() > 0;
                    const targetH = this._computeStage2Height(targetW, hasActions);
                    this._startMorph(this._curW, targetW, this._curH, targetH, 200, 'expo');
                }
            }

            this._countBadge.text = String(this._active.count);
            this._countBadge.visible = true;
            this._wiggleStartUs = GLib.get_monotonic_time();
            if (this._active.style === 'pulse')
                this._triggerRipple();
            if (!this._hover)
                this._scheduleDismiss(item.durationMs);
            return true;
        }

        // Previews interrompem imediatamente a anterior para feedback instantâneo
        if (item.isPreview && this._active) {
            this._queue = [];
            this._presentItem(item);
            return true;
        }

        if (this._active) {
            if (this._queue.length >= MAX_QUEUE)
                return false; // Fila cheia: deixa o GNOME lidar ou descarta sem engolir notificação mais antiga
            this._queue.push(item);
            return true;
        }

        this._presentItem(item);
        return true;
    }

    dismissAll() {
        this._clearTour();
        this._queue = [];
        if (this._active)
            this._dismissCurrent(true);
    }

    // ---- Preview / Tour disparado pelas Preferências ----

    _onPreviewKey() {
        const raw = this._settings.get_string('comm-notif-preview');
        if (!raw || this._destroyed)
            return;
        const [target, styleArg] = raw.split('|');
        this._clearTour();

        if (target === 'tour') {
            this._runTour();
            return;
        }

        const style = styleArg && styleArg !== 'current'
            ? styleArg
            : (this._settings.get_string('comm-notif-style') || 'unfold');

        if (target === 'whatsapp')
            this._fireSample('whatsapp', style, false);
        else if (target === 'mail')
            this._fireSample('mail', style, false);
        else if (target === 'mail-vip')
            this._fireSample('mail', style, true);
        else if (target === 'ai')
            this._fireSample('ai', style, false);
        else if (target === 'system')
            this._fireSample('system', style, false);
    }

    _fireSample(kind, style, vip = false, durationSec = 5) {
        const styleName = STYLE_LABELS[style] || style;
        if (kind === 'whatsapp') {
            this.show({
                kind: 'whatsapp',
                style,
                isPreview: true,
                durationSec,
                title: 'Ana Clara',
                body: 'Cheguei aqui! Pode confirmar se deu certo o teste das animações?',
                badgeText: styleName,
                actions: [
                    {label: '👍', onClick: () => {}},
                    {label: 'Já vejo', onClick: () => {}},
                    {label: '↗ Abrir', primary: true, onClick: () => this._findApplet('whatsapp')?.menu?.toggle?.()},
                ],
                onClick: () => this._findApplet('whatsapp')?.menu?.toggle?.(),
            });
        } else if (kind === 'mail') {
            this.show({
                kind: 'mail',
                vip,
                style,
                isPreview: true,
                durationSec,
                title: vip ? 'Diretoria · Aprovação Projeto' : 'GitHub · Pull Request #42',
                body: vip
                    ? 'Aprovado! Podemos seguir com o lançamento ainda esta semana.'
                    : 'Novo comentário em "feat: custom top-center notifications".',
                badgeText: vip ? `★ VIP · ${styleName}` : styleName,
                actions: [
                    {label: '✓ Lida', onClick: () => {}},
                    {label: 'Arquivar', onClick: () => {}},
                    {label: '↗ Abrir', primary: true, onClick: () => this._findApplet('mail')?.menu?.toggle?.()},
                ],
                onClick: () => this._findApplet('mail')?.menu?.toggle?.(),
            });
        } else if (kind === 'ai') {
            this.show({
                kind: 'ai',
                style,
                isPreview: true,
                durationSec,
                title: 'Antigravity · Build concluído',
                body: 'Todos os 24 testes passaram sem erros em 3,2s.',
                badgeText: `✓ ${styleName}`,
                actions: [
                    {label: 'Copiar', onClick: () => {}},
                    {label: '↗ Ir para janela', primary: true, onClick: () => {}},
                ],
            });
        } else {
            this.show({
                kind: 'system',
                style,
                isPreview: true,
                durationSec,
                iconName: 'folder-download-symbolic',
                title: 'Download concluído',
                body: 'shelldeck-2.1.0.rpm foi salvo em ~/Downloads.',
                badgeText: styleName,
                actions: [
                    {label: '📂 Abrir pasta', primary: true, onClick: () => {}},
                ],
            });
        }
    }

    _runTour() {
        const sequence = [
            {kind: 'whatsapp', style: 'unfold',   vip: false},
            {kind: 'mail',     style: 'ribbon',   vip: false},
            {kind: 'whatsapp', style: 'pulse',    vip: false},
            {kind: 'mail',     style: 'twostage', vip: true},
            {kind: 'ai',       style: 'livepill', vip: false},
        ];
        let idx = 0;
        const step = () => {
            if (this._destroyed || this._locked || idx >= sequence.length) {
                this._tourTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const s = sequence[idx++];
            this._fireSample(s.kind, s.style, s.vip, 3.6);
            if (idx < sequence.length) {
                this._tourTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 4300, step);
            } else {
                this._tourTimerId = 0;
            }
            return GLib.SOURCE_REMOVE;
        };
        step();
    }

    _clearTour() {
        if (this._tourTimerId) {
            GLib.source_remove(this._tourTimerId);
            this._tourTimerId = 0;
        }
    }

    // ---- Apresentação e Animação dos 5 Estilos ----

    _recomputeAnchor() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const panelH = Main.panel?.height ?? 32;
        this._anchorX = Math.round(mon.x + mon.width / 2 - ICON_PILL_SIZE / 2);
        this._anchorY = Math.round(mon.y + panelH + 8);
    }

    _triggerRipple() {
        this._rippleProg = 0;
        this._destroyBlur();
        if (this._rippleCanvas) {
            const mon = Main.layoutManager.primaryMonitor;
            const curX = this._wrap?.visible
                ? this._wrap.x
                : (mon ? Math.round(mon.x + (mon.width - this._curW) / 2) : this._anchorX);
            const curH = this._curH || PILL_HEIGHT;
            this._rippleCanvas.set_position(
                Math.round(curX + ICON_PILL_SIZE / 2 - 46),
                Math.round(this._anchorY + curH / 2 - 46)
            );
            this._rippleCanvas.visible = true;
            this._rippleCanvas.queue_repaint();
        }
    }

    _presentItem(item) {
        this._clearTimers();
        this._gen++;
        this._active = item;
        this._dismissing = false;
        this._hover = false;
        this._stage2Open = false;
        this._durationMs = item.durationMs;
        this._remainingMs = item.durationMs;
        this._progressFrac = 1;

        this._recomputeAnchor();

        const theme = KIND_THEMES[item.kind] || KIND_THEMES.default;
        this._accent = item.accent || theme.accent;

        for (const cls of ALL_THEME_CLASSES)
            this._wrap.remove_style_class_name(cls);
        for (const sCls of STYLE_CLASSES)
            this._wrap.remove_style_class_name(sCls);
        this._wrap.add_style_class_name(theme.cls);
        this._wrap.add_style_class_name(`sd-comm-s-${item.style}`);
        if (item.vip)
            this._wrap.add_style_class_name('sd-comm-vip');

        // Ícone simbólico dedicado para WhatsApp, E-mail, Claude e Antigravity/Gemini;
        // demais priorizam iconName simbólico (-symbolic) e usam fallback seguro do tema.
        const idHay = `${item.appId} ${item.title}`.toLowerCase();
        if (item.kind === 'whatsapp' && this._waGicon) {
            this._icon.gicon = this._waGicon;
            this._icon.icon_name = null;
        } else if (item.kind === 'mail') {
            this._icon.gicon = null;
            this._icon.icon_name = item.vip ? 'mail-mark-important-symbolic' : 'mail-unread-symbolic';
        } else if (item.kind === 'ai' && /claude|anthropic/.test(idHay) && this._claudeGicon) {
            this._icon.gicon = this._claudeGicon;
            this._icon.icon_name = null;
        } else if (item.kind === 'ai' && /antigravity|gemini/.test(idHay) && this._geminiGicon) {
            this._icon.gicon = this._geminiGicon;
            this._icon.icon_name = null;
        } else if (item.iconName && item.iconName.endsWith('-symbolic')) {
            this._icon.gicon = null;
            this._icon.icon_name = item.iconName;
        } else if (item.gicon && item.kind !== 'ai') {
            this._icon.gicon = item.gicon;
            this._icon.icon_name = null;
        } else {
            this._icon.gicon = null;
            this._icon.icon_name = theme.icon;
        }
        this._icon.style = this._accent && this._accent !== '#e2e8f0'
            ? `color: ${this._accent};`
            : null;
        this._icon.rotation_angle_z = 0;
        this._icon.translation_y = 0;

        this._dot.visible = (item.kind === 'whatsapp' || item.kind === 'chat') &&
            (item.style === 'pulse' || item.style === 'unfold');
        this._dot.style = `background-color: ${this._accent};`;

        this._countBadge.visible = item.count > 1;
        this._countBadge.text = item.count > 1 ? String(item.count) : '';

        this._titleLbl.text = item.title;
        this._tagLbl.text = item.badgeText;
        this._tagLbl.style = null;

        // Reseta quebra de linha do corpo para 1 linha compacta na entrada
        this._bodyLbl.clutter_text.line_wrap = false;
        this._bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        const isTwoStage = item.style === 'twostage';
        if (item.privacyMasked) {
            this._bodyLbl.text = PRIVACY_MASK;
            this._bodyLbl.visible = true;
            this._bodyLbl.add_style_class_name('sd-comm-body-muted');
        } else if (isTwoStage) {
            // Estilo 4 (2 Estágios): nasce ultra-compacto sem corpo até passar o mouse!
            this._bodyLbl.text = '';
            this._bodyLbl.visible = false;
            this._bodyLbl.remove_style_class_name('sd-comm-body-muted');
        } else {
            this._bodyLbl.text = item.body;
            this._bodyLbl.visible = Boolean(item.body);
            this._bodyLbl.remove_style_class_name('sd-comm-body-muted');
        }

        // Ações rápidas (mostradas ao expandir no hover)
        this._actionsRow.destroy_all_children();
        this._actionsRow.visible = false;
        const actions = item.actions.length ? item.actions : this._defaultActions(item);
        for (const act of actions.slice(0, 3)) {
            const b = new St.Button({
                label: act.label,
                style_class: act.primary ? 'sd-comm-act-btn sd-comm-act-primary' : 'sd-comm-act-btn',
                reactive: true,
                can_focus: true,
            });
            b.connect('clicked', () => {
                try { act.onClick?.(); } catch (e) { console.error(`[meny] commNotify act: ${e.message}`); }
                this._dismissCurrent(false);
            });
            this._actionsRow.add_child(b);
        }

        if (item.style === 'livepill')
            this._setLivePillSuppressed(true);
        else
            this._setLivePillSuppressed(false);

        this._wrap.remove_all_transitions();
        this._contentCol.remove_all_transitions();
        this._iconWrap.remove_all_transitions();
        this._icon.remove_all_transitions();

        const targetW = isTwoStage ? COMPACT_WIDTH : (item.style === 'livepill' ? 424 : FULL_WIDTH);
        const baseH = isTwoStage ? COMPACT_HEIGHT : (item.style === 'livepill' ? LIVEPILL_HEIGHT : PILL_HEIGHT);
        this._iconWrap.set_height(baseH);
        this._curH = item.style === 'livepill' ? 34 : baseH;
        this._fromH = this._curH;
        this._toH = baseH;
        this._rippleProg = 1;
        this._shimmerProg = 1;
        this._wiggleStartUs = 0;

        if (item.style === 'livepill') {
            this._curW = LIVEPILL_START_W;
            this._fromW = LIVEPILL_START_W;
            this._toW = targetW;
            this._wrap.set({opacity: 0, scale_x: 0.90, scale_y: 0.85, translation_y: -8});
            this._contentCol.set({opacity: 0, translation_x: -16});
        } else if (item.style === 'ribbon') {
            this._curW = ICON_PILL_SIZE;
            this._fromW = ICON_PILL_SIZE;
            this._toW = ICON_PILL_SIZE;
            this._wrap.set({opacity: 0, scale_x: 1, scale_y: 1, translation_y: -34});
            this._contentCol.set({opacity: 0, translation_x: -260});
        } else {
            this._curW = ICON_PILL_SIZE;
            this._fromW = ICON_PILL_SIZE;
            this._toW = ICON_PILL_SIZE;
            this._wrap.set({opacity: 0, scale_x: 0.48, scale_y: 0.48, translation_y: -12});
            this._contentCol.set({opacity: 0, translation_x: -22});
        }

        this._syncBlur(item.style);
        this._wrap.visible = true;
        this._applyGeometry(this._curW, this._curH);

        this._wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
            duration: item.style === 'ribbon' ? 190 : (item.style === 'livepill' ? 170 : 250),
            mode: item.style === 'ribbon' ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_OUT_BACK,
        });

        if (item.style === 'pulse') {
            this._triggerRipple();
            this._wiggleStartUs = GLib.get_monotonic_time();
        } else {
            this._rippleCanvas.visible = false;
        }

        const unfoldDelay = item.style === 'livepill' ? 75
            : (item.style === 'pulse' ? 250 : (item.style === 'ribbon' ? 140 : 200));
        const myGen = this._gen;

        this._phaseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, unfoldDelay, () => {
            this._phaseTimerId = 0;
            if (this._destroyed || !this._active || this._dismissing || myGen !== this._gen)
                return GLib.SOURCE_REMOVE;

            // Evita corrida: se o usuário já deu hover e abriu o estágio 2, não reduz de volta a altura
            if (!this._stage2Open) {
                this._startMorph(
                    this._curW, targetW,
                    this._curH, baseH,
                    item.style === 'ribbon' ? 280 : (item.style === 'unfold' ? 420 : 350),
                    item.style === 'unfold' ? 'back' : 'expo'
                );
            }

            this._contentCol.ease({
                opacity: 255,
                translation_x: 0,
                duration: item.style === 'ribbon' ? 260 : 320,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });

            if (item.style === 'pulse')
                this._shimmerProg = 0;

            return GLib.SOURCE_REMOVE;
        });

        this._startTick();
        this._scheduleDismiss(this._durationMs);
    }

    _computeStage2Height(targetW, hasActions) {
        const textAvailW = Math.max(180, targetW - ICON_PILL_SIZE - 24);
        let contentH = 0;
        try {
            const [, natColH] = this._contentCol.get_preferred_height(textAvailW);
            if (Number.isFinite(natColH) && natColH > 0)
                contentH = Math.ceil(natColH) + 14;
        } catch (_e) {}
        let bodyH = 20;
        try {
            const [, natH] = this._bodyLbl.get_preferred_height(textAvailW);
            if (Number.isFinite(natH) && natH > 0)
                bodyH = Math.ceil(natH);
        } catch (_e) {}
        const baseChromeH = hasActions ? 82 : 44;
        return clamp(
            Math.max(hasActions ? EXPANDED_HEIGHT : PILL_HEIGHT + 12, baseChromeH + bodyH, contentH),
            PILL_HEIGHT + 12,
            MAX_EXPANDED_HEIGHT
        );
    }

    _openStage2() {
        if (!this._active || this._stage2Open || this._dismissing)
            return;
        this._stage2Open = true;
        this._bodyLbl.text = this._active.body || this._active.title;
        this._bodyLbl.visible = true;
        this._bodyLbl.remove_style_class_name('sd-comm-body-muted');
        // Permite quebra de linha completa no hover para nunca cortar a mensagem com "..."
        this._bodyLbl.clutter_text.line_wrap = true;
        this._bodyLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;

        const hasActions = this._actionsRow.get_n_children() > 0;
        if (hasActions)
            this._actionsRow.visible = true;

        const targetW = FULL_WIDTH + 20;
        const targetH = this._computeStage2Height(targetW, hasActions);
        this._startMorph(this._curW, targetW, this._curH, targetH, 260, 'expo');
    }

    _startMorph(fromW, toW, fromH, toH, durMs, mode = 'expo') {
        this._fromW = fromW;
        this._toW = toW;
        this._fromH = fromH;
        this._toH = toH;
        this._morphDurMs = durMs;
        this._morphMode = mode;
        this._morphStartUs = GLib.get_monotonic_time();
    }

    _applyGeometry(w, h) {
        if (!this._wrap)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const rw = Math.max(ICON_PILL_SIZE, Math.round(w));
        const rh = Math.max(COMPACT_HEIGHT, Math.round(h));
        // Mantém a notificação sempre perfeitamente centralizada no topo conforme expande/recolhe
        let x = mon ? Math.round(mon.x + (mon.width - rw) / 2) : this._anchorX;
        const y = this._active?.style === 'livepill' ? Math.max(0, this._anchorY - 6) : this._anchorY;

        if (mon)
            x = clamp(x, mon.x + 12, Math.max(mon.x + 12, mon.x + mon.width - rw - 12));

        this._wrap.set_position(x, y);
        this._wrap.set_size(rw, rh);
        this._innerClip?.set_size(rw, rh);
        this._blur?.layout(x, y, rw, rh);
        if (this._rippleCanvas?.visible) {
            this._rippleCanvas.set_position(
                Math.round(x + ICON_PILL_SIZE / 2 - 46),
                Math.round(y + rh / 2 - 46)
            );
        }
        this._fxCanvas?.queue_repaint();
    }

    _startTick() {
        if (this._tickId)
            return;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => {
            if (this._destroyed || !this._wrap?.visible) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const now = GLib.get_monotonic_time();

            if (this._morphStartUs > 0) {
                const t = clamp((now - this._morphStartUs) / (this._morphDurMs * 1000), 0, 1);
                const k = this._morphMode === 'back'
                    ? easeOutBack(t)
                    : (this._morphMode === 'inout' ? easeInOutCubic(t) : easeOutExpo(t));
                this._curW = this._fromW + (this._toW - this._fromW) * k;
                this._curH = this._fromH + (this._toH - this._fromH) * k;
                this._applyGeometry(this._curW, this._curH);
                if (t >= 1)
                    this._morphStartUs = 0;
            }

            if (this._rippleProg < 1) {
                this._rippleProg = Math.min(1, this._rippleProg + 0.032);
                this._rippleCanvas?.queue_repaint();
                if (this._rippleProg >= 1 && this._rippleCanvas)
                    this._rippleCanvas.visible = false;
            }

            if (this._shimmerProg < 1) {
                this._shimmerProg = Math.min(1, this._shimmerProg + 0.028);
                this._fxCanvas?.queue_repaint();
            }

            if (this._wiggleStartUs > 0 && this._active) {
                const wt = (now - this._wiggleStartUs) / 1000;
                if (wt < 520) {
                    const p = wt / 520;
                    const theme = KIND_THEMES[this._active.kind] || KIND_THEMES.default;
                    if (theme.wiggle)
                        this._icon.rotation_angle_z = Math.sin(p * Math.PI * 4) * 14 * (1 - p);
                    else
                        this._icon.translation_y = -Math.sin(p * Math.PI) * 4.5;
                } else {
                    this._icon.rotation_angle_z = 0;
                    this._icon.translation_y = 0;
                    this._wiggleStartUs = 0;
                }
            }

            if (this._dot?.visible) {
                this._dotPhase = (this._dotPhase + 0.09) % (Math.PI * 2);
                this._dot.opacity = Math.round(165 + 90 * (0.5 + 0.5 * Math.sin(this._dotPhase)));
            }

            if (!this._hover && !this._dismissing && this._dismissStartUs > 0) {
                const elapsedMs = (now - this._dismissStartUs) / 1000;
                this._progressFrac = clamp(1 - elapsedMs / this._remainingMs, 0, 1);
                if (this._active?.style === 'ribbon')
                    this._fxCanvas?.queue_repaint();
            }

            return GLib.SOURCE_CONTINUE;
        });
    }

    _scheduleDismiss(ms) {
        this._pauseDismissTimer();
        this._remainingMs = Math.max(800, ms);
        this._dismissStartUs = GLib.get_monotonic_time();
        const myGen = this._gen;
        this._dismissTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(this._remainingMs), () => {
            this._dismissTimerId = 0;
            if (myGen === this._gen)
                this._dismissCurrent(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _pauseDismissTimer() {
        if (this._dismissTimerId) {
            if (this._dismissStartUs > 0) {
                const elapsed = (GLib.get_monotonic_time() - this._dismissStartUs) / 1000;
                this._remainingMs = Math.max(1200, this._remainingMs - elapsed);
            }
            GLib.source_remove(this._dismissTimerId);
            this._dismissTimerId = 0;
            this._dismissStartUs = 0;
        }
    }

    _dismissCurrent(immediate = false) {
        if (!this._active)
            return;
        if (this._dismissing && !immediate)
            return;
        this._pauseDismissTimer();
        if (this._phaseTimerId) {
            GLib.source_remove(this._phaseTimerId);
            this._phaseTimerId = 0;
        }

        const myGen = this._gen;
        if (immediate || !this._wrap) {
            this._finishDismiss(myGen);
            return;
        }

        this._dismissing = true;

        const style = this._active.style;
        const collapseW = style === 'livepill' ? LIVEPILL_START_W : ICON_PILL_SIZE;
        const collapseH = style === 'twostage' ? COMPACT_HEIGHT : (style === 'livepill' ? 34 : PILL_HEIGHT);

        this._actionsRow.visible = false;
        this._contentCol.ease({
            opacity: 0,
            translation_x: style === 'ribbon' ? -FULL_WIDTH * 0.7 : -18,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
        });
        this._startMorph(this._curW, collapseW, this._curH, collapseH, 240, 'inout');

        this._phaseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
            this._phaseTimerId = 0;
            if (this._destroyed || !this._wrap || myGen !== this._gen)
                return GLib.SOURCE_REMOVE;
            this._wrap.ease({
                opacity: 0,
                scale_x: 0.65,
                scale_y: 0.65,
                translation_y: -10,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                onComplete: () => {
                    if (!this._destroyed && myGen === this._gen)
                        this._finishDismiss(myGen);
                },
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _finishDismiss(expectedGen = this._gen) {
        if (expectedGen !== this._gen)
            return;
        this._gen++;
        this._clearTimers();
        this._active = null;
        this._dismissing = false;
        this._stage2Open = false;
        this._morphStartUs = 0;
        if (this._wrap) {
            this._wrap.remove_all_transitions();
            this._wrap.visible = false;
        }
        this._destroyBlur();
        if (this._rippleCanvas)
            this._rippleCanvas.visible = false;

        // Só retoma a fila se não estiver destruído, bloqueado, em tela cheia ou na Visão Geral
        if (!this._destroyed && !this._locked && !Main.sessionMode.isLocked &&
            !Main.overview.visible && !Main.layoutManager.primaryMonitor?.inFullscreen &&
            this._queue.length > 0) {
            const next = this._queue.shift();
            this._presentItem(next);
        } else {
            this._setLivePillSuppressed(false);
        }
    }

    // ---- Desenho Cairo (Glow, Shimmer, Progresso, Ripple) ----

    _drawFx(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w < 2 || h < 2)
                return;
            const [r, g, b] = hexToRgb(this._accent);
            const st = this._active?.style || 'unfold';
            const styleRad = st === 'ribbon' ? 12 : (st === 'twostage' ? 18 : (st === 'pulse' ? 22 : 24));
            const rad = Math.min(styleRad, h / 2);

            cr.newSubPath();
            cr.arc(w - rad, rad, rad, -Math.PI / 2, 0);
            cr.arc(w - rad, h - rad, rad, 0, Math.PI / 2);
            cr.arc(rad, h - rad, rad, Math.PI / 2, Math.PI);
            cr.arc(rad, rad, rad, Math.PI, 3 * Math.PI / 2);
            cr.closePath();
            cr.clip();

            // Brilho especular discreto no topo (estética gnome-blur)
            const topSpec = new Cairo.LinearGradient(0, 0, 0, Math.min(22, h * 0.45));
            topSpec.addColorStopRGBA(0, 1, 1, 1, st === 'livepill' ? 0.04 : 0.06);
            topSpec.addColorStopRGBA(1, 1, 1, 1, 0.0);
            cr.setSource(topSpec);
            cr.rectangle(0, 0, w, Math.min(22, h * 0.45));
            cr.fill();

            // Halo ambiental sutil atrás do ícone (mantido para acentos coloridos e estilo Pulse)
            const isNeutral = this._accent === '#e2e8f0';
            if (!isNeutral || st === 'pulse') {
                const haloAlpha = st === 'pulse' ? 0.20 : (st === 'livepill' ? 0.06 : 0.10);
                const haloRadius = st === 'pulse' ? 46 : 30;
                const grad = new Cairo.RadialGradient(ICON_PILL_SIZE / 2, h / 2, 2, ICON_PILL_SIZE / 2, h / 2, haloRadius);
                grad.addColorStopRGBA(0, r, g, b, haloAlpha);
                grad.addColorStopRGBA(1, r, g, b, 0.0);
                cr.setSource(grad);
                cr.rectangle(0, 0, Math.min(w, 104), h);
                cr.fill();
            }

            // Estilo 2 (Ribbon): filete lateral elegante + divisória + barra de progresso discreta
            if (st === 'ribbon') {
                cr.setSourceRGBA(r, g, b, 0.58);
                cr.rectangle(0, 0, 3, h);
                cr.fill();
                if (w > ICON_PILL_SIZE + 8) {
                    cr.setSourceRGBA(1, 1, 1, 0.09);
                    cr.rectangle(ICON_PILL_SIZE, 10, 1, h - 20);
                    cr.fill();

                    const barW = Math.max(0, (w - 3) * this._progressFrac);
                    cr.setSourceRGBA(1, 1, 1, 0.34);
                    cr.rectangle(3, h - 2.5, barW, 2.5);
                    cr.fill();
                }
            }

            // Estilo 3 (Pulse): shimmer especular sutil varrendo o vidro
            if (this._shimmerProg < 1) {
                const sx = -90 + (w + 180) * this._shimmerProg;
                const sGrad = new Cairo.LinearGradient(sx - 65, 0, sx + 65, h);
                sGrad.addColorStopRGBA(0, 1, 1, 1, 0);
                sGrad.addColorStopRGBA(0.5, 1, 1, 1, 0.16);
                sGrad.addColorStopRGBA(1, 1, 1, 1, 0);
                cr.setSource(sGrad);
                cr.rectangle(0, 0, w, h);
                cr.fill();
            }

            // Borda destacada apenas no estilo Pulse (nos demais a borda vem do tema do sistema)
            if (st === 'pulse') {
                cr.newSubPath();
                cr.arc(w - rad, rad, rad - 0.5, -Math.PI / 2, 0);
                cr.arc(w - rad, h - rad, rad - 0.5, 0, Math.PI / 2);
                cr.arc(rad, h - rad, rad - 0.5, Math.PI / 2, Math.PI);
                cr.arc(rad, rad, rad - 0.5, Math.PI, 3 * Math.PI / 2);
                cr.closePath();
                cr.setSourceRGBA(r, g, b, 0.34);
                cr.setLineWidth(1.2);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    _drawRipple(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const p = this._rippleProg;
            if (p >= 1)
                return;
            const [r, g, b] = hexToRgb(this._accent);
            const cx = w / 2;
            const cy = h / 2;
            // Onda principal
            const radius1 = 16 + p * 28;
            cr.setSourceRGBA(r, g, b, (1 - p) * 0.78);
            cr.setLineWidth(2.6 * (1 - p * 0.55));
            cr.arc(cx, cy, radius1, 0, Math.PI * 2);
            cr.stroke();
            // Segunda onda atrasada (efeito pulso duplo)
            if (p > 0.22) {
                const p2 = (p - 0.22) / 0.78;
                cr.setSourceRGBA(r, g, b, (1 - p2) * 0.55);
                cr.setLineWidth(1.8 * (1 - p2 * 0.5));
                cr.arc(cx, cy, 14 + p2 * 26, 0, Math.PI * 2);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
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

    _defaultActions(item) {
        if (item.kind === 'whatsapp') {
            return [{
                label: '↗ Abrir WhatsApp',
                primary: true,
                onClick: () => item.onClick ? item.onClick() : this._findApplet('whatsapp')?.menu?.toggle?.(),
            }];
        }
        if (item.kind === 'mail') {
            return [{
                label: '↗ Abrir E-mail',
                primary: true,
                onClick: () => item.onClick ? item.onClick() : this._findApplet('mail')?.menu?.toggle?.(),
            }];
        }
        if (item.onClick) {
            return [{
                label: '↗ Abrir',
                primary: true,
                onClick: () => item.onClick(),
            }];
        }
        return [];
    }

    _styleRadius(style) {
        if (style === 'ribbon')
            return 12;
        if (style === 'twostage')
            return 18;
        if (style === 'pulse')
            return 22;
        return 24;
    }

    _destroyBlur() {
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
    }

    _syncBlur(style) {
        this._destroyBlur();
        if (!this._wrap?.get_parent() || !Shell.BlurEffect)
            return;
        if (this._settings?.get_string('visual-style') !== 'gnome-blur')
            return;
        const rad = this._styleRadius(style);
        const blur = new RoundedBlur(this._wrap, rad);
        blur._root.set_pivot_point(0.5, 0.5);
        for (const prop of ['visible', 'scale-x', 'scale-y', 'translation-x', 'translation-y'])
            this._wrap.bind_property(prop, blur._root, prop, GObject.BindingFlags.SYNC_CREATE);
        this._blur = blur;
    }

    _setLivePillSuppressed(suppress) {
        if (this._suppressingLivePill === suppress)
            return;
        this._suppressingLivePill = suppress;
        try {
            this._getLivePill?.()?.setSuppressed?.(suppress);
        } catch (_e) {}
    }

    _clearTimers() {
        for (const k of ['_tickId', '_phaseTimerId', '_dismissTimerId']) {
            if (this[k]) {
                GLib.source_remove(this[k]);
                this[k] = 0;
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._gen++;
        this._clearTour();
        this._clearTimers();
        this._setLivePillSuppressed(false);
        this._queue = [];
        this._active = null;
        this._waGicon = null;
        this._geminiGicon = null;
        this._claudeGicon = null;

        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}

        this._destroyBlur();
        if (this._rippleCanvas) {
            try { Main.layoutManager.removeChrome(this._rippleCanvas); } catch (_e) {}
            try { this._rippleCanvas.destroy(); } catch (_e) {}
            this._rippleCanvas = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
            this._innerClip = null;
        }
    }
}
