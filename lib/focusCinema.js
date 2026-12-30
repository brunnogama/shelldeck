// Focus Cinema — Borda Luminosa Adaptativa na Janela Ativa (ShellDeck)
// Acompanha a janela focada em tempo real no compositor Wayland (GNOME Shell 51),
// com cor adaptativa (Accent do GNOME, cor por aplicativo ou personalizada) e
// transição suave ao trocar de janela.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';

const GNOME_ACCENT_RGB = {
    blue:   [53, 132, 228],
    teal:   [33, 144, 164],
    green:  [58, 148, 74],
    yellow: [200, 136, 0],
    orange: [237, 91, 0],
    red:    [230, 45, 66],
    pink:   [213, 97, 153],
    purple: [145, 65, 172],
    slate:  [111, 131, 150],
};

// Mapa curado de cores harmônicas para aplicativos comuns no Fedora/Linux
const APP_COLOR_MAP = [
    [/^(code|codium|vscode|code-oss)/,             [59, 130, 246]],   // VS Code (azul)
    [/^(cursor|antigravity|zed|windsurf)/,         [129, 140, 248]],  // IDEs IA (índigo)
    [/firefox/,                                    [249, 115, 22]],   // Firefox (laranja)
    [/brave/,                                      [251, 84, 43]],    // Brave (coral)
    [/chrom(e|ium)|vivaldi|zen/,                   [66, 133, 244]],   // Chrome/Chromium
    [/ptyxis|terminal|kitty|alacritty|wezterm|ghostty|foot|konsole/, [20, 184, 166]], // Terminal (ciano-esmeralda)
    [/spotify/,                                    [34, 197, 94]],    // Spotify (verde)
    [/discord|vesktop|armcord/,                    [99, 102, 241]],   // Discord (índigo)
    [/obsidian/,                                   [168, 85, 247]],   // Obsidian (roxo)
    [/telegram/,                                   [56, 189, 248]],   // Telegram (azul céu)
    [/whatsapp/,                                   [37, 211, 102]],   // WhatsApp (verde)
    [/nautilus|files|thunar|dolphin/,              [96, 165, 250]],   // Arquivos (azul suave)
    [/libreoffice/,                                [16, 185, 129]],   // LibreOffice (esmeralda)
    [/gimp|inkscape|krita/,                        [245, 158, 11]],   // Design (âmbar)
    [/blender/,                                    [251, 146, 60]],   // Blender (laranja)
    [/steam|lutris|heroic/,                        [14, 165, 233]],   // Jogos (azul vivo)
    [/slack/,                                      [225, 29, 72]],    // Slack (carmim)
    [/\bobs\b|com\.obsproject\.studio/,            [139, 92, 246]],   // OBS (violeta)
];

function parseHexRgb(hex, fallback = [98, 160, 234]) {
    if (typeof hex !== 'string')
        return fallback;
    const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
    if (!m)
        return fallback;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hslToRgb(h, s, l) {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60)       { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else              { r = c; b = x; }
    return [
        Math.round((r + m) * 255),
        Math.round((g + m) * 255),
        Math.round((b + m) * 255),
    ];
}

function hashColorForApp(key) {
    const str = (key || 'app').toLowerCase();
    for (const [re, rgb] of APP_COLOR_MAP) {
        if (re.test(str))
            return rgb;
    }
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const hue = Math.abs(h) % 360;
    return hslToRgb(hue, 0.72, 0.60);
}

export class FocusGlowController {
    constructor(settings, onVisualInvalidated = null) {
        this._settings = settings;
        this._onVisualInvalidated = onVisualInvalidated;
        this._destroyed = false;
        this._border = null;
        this._trackedWin = null;
        this._winOwner = {};
        this._lastStyleKey = '';
        this._ifaceSettings = null;
        this._hasAccentKey = false;

        try {
            const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._ifaceSettings = iface;
            this._hasAccentKey = Boolean(iface.settings_schema?.has_key?.('accent-color'));
            if (this._hasAccentKey) {
                iface.connectObject('changed::accent-color', () => {
                    if (!this._destroyed)
                        this._onVisualInvalidated?.();
                }, this);
            }
        } catch (_e) {
            this._ifaceSettings = null;
        }
    }

    get actor() {
        return this._border;
    }

    _isGlowable(win) {
        if (!win || win.minimized || win.is_fullscreen?.() || win.is_skip_taskbar?.())
            return false;
        const wt = win.get_window_type?.();
        if (wt !== Meta.WindowType.NORMAL && wt !== Meta.WindowType.UTILITY)
            return false;
        const appId = win.get_gtk_application_id?.() ?? '';
        if (/com\.desktop\.ding/i.test(appId))
            return false;
        const activeWs = global.workspace_manager.get_active_workspace();
        if (activeWs && !win.is_on_all_workspaces?.() && win.get_workspace?.() !== activeWs)
            return false;
        return true;
    }

    _resolveColor(win) {
        const mode = this._settings.get_string('focus-glow-color-mode');
        if (mode === 'custom')
            return parseHexRgb(this._settings.get_string('focus-glow-custom-color'));

        if (mode === 'app') {
            const key = win.get_wm_class_instance?.() ||
                win.get_wm_class?.() ||
                win.get_gtk_application_id?.() ||
                win.get_title?.() ||
                'app';
            return hashColorForApp(key);
        }

        // 'accent' (padrão): cor de destaque nativa do GNOME
        if (this._ifaceSettings && this._hasAccentKey) {
            try {
                const name = this._ifaceSettings.get_string('accent-color');
                if (GNOME_ACCENT_RGB[name])
                    return GNOME_ACCENT_RGB[name];
            } catch (_e) {}
        }
        return GNOME_ACCENT_RGB.blue;
    }

    _ensureActor(comp) {
        if (!comp || comp.get_parent() !== global.window_group)
            return false;
        if (!this._border) {
            this._border = new St.Widget({
                style_class: 'sd-focus-glow',
                reactive: false,
                can_focus: false,
                visible: false,
            });
            global.window_group.insert_child_above(this._border, comp);
        } else if (this._border.get_parent() !== global.window_group) {
            try { this._border.get_parent()?.remove_child(this._border); } catch (_e) {}
            global.window_group.insert_child_above(this._border, comp);
        } else {
            global.window_group.set_child_above_sibling(this._border, comp);
        }
        return true;
    }

    _trackWindow(win) {
        if (this._trackedWin === win)
            return false;
        this._untrackWindow();
        this._trackedWin = win;
        const onGeometry = () => {
            if (!this._destroyed && this._trackedWin === win)
                this._updateVisual(win, false);
        };
        const onState = () => {
            if (!this._destroyed)
                this._onVisualInvalidated?.();
        };
        win.connectObject(
            'position-changed', onGeometry,
            'size-changed', onGeometry,
            'notify::minimized', onState,
            'notify::fullscreen', onState,
            'notify::maximized-horizontally', onGeometry,
            'notify::maximized-vertically', onGeometry,
            'workspace-changed', onState,
            'unmanaged', () => {
                if (this._trackedWin === win)
                    this.hide();
            },
            this._winOwner
        );
        return true;
    }

    _untrackWindow() {
        if (!this._trackedWin)
            return;
        try { this._trackedWin.disconnectObject(this._winOwner); } catch (_e) {}
        this._trackedWin = null;
    }

    _updateVisual(win, animate = false) {
        if (this._destroyed || !this._isGlowable(win)) {
            this._hideActor();
            return;
        }
        try {
            const r = win.get_frame_rect();
            if (!r || r.width <= 0 || r.height <= 0) {
                this._hideActor();
                return;
            }
            const comp = win.get_compositor_private?.();
            if (!this._ensureActor(comp)) {
                this._hideActor();
                return;
            }

            const flatEdges = Boolean(
                win.is_maximized?.() ||
                win.maximized_horizontally ||
                win.maximized_vertically
            );
            const [cr, cg, cb] = this._resolveColor(win);
            const bw = Math.max(1, Math.min(5, this._settings.get_int('focus-glow-width')));
            const intensity = Math.max(15, Math.min(100, this._settings.get_int('focus-glow-intensity'))) / 100;

            const borderAlpha = Math.min(0.95, 0.38 + 0.52 * intensity).toFixed(2);
            const outerAlpha = Math.min(0.68, 0.16 + 0.44 * intensity).toFixed(2);
            const insetAlpha = Math.min(0.45, 0.12 + 0.28 * intensity).toFixed(2);
            const specAlpha = Math.min(0.32, 0.08 + 0.20 * intensity).toFixed(2);
            const outerBlur = Math.round(10 + 16 * intensity);
            const outerSpread = Math.max(1, Math.round(bw * 0.8));
            const innerSpread = Math.round(6 + 8 * intensity);

            const styleKey = `${flatEdges ? 1 : 0}|${cr},${cg},${cb}|${bw}|${intensity.toFixed(2)}`;
            if (styleKey !== this._lastStyleKey) {
                this._lastStyleKey = styleKey;
                if (flatEdges) {
                    this._border.style =
                        `border: ${bw}px solid rgba(${cr}, ${cg}, ${cb}, ${borderAlpha}); ` +
                        `border-radius: 0px; ` +
                        `background-color: transparent; ` +
                        `box-shadow: inset 0 0 ${innerSpread}px rgba(${cr}, ${cg}, ${cb}, ${insetAlpha});`;
                } else {
                    this._border.style =
                        `border: ${bw}px solid rgba(${cr}, ${cg}, ${cb}, ${borderAlpha}); ` +
                        `border-radius: 13px; ` +
                        `background-color: transparent; ` +
                        `box-shadow: 0 0 ${outerBlur}px ${outerSpread}px rgba(${cr}, ${cg}, ${cb}, ${outerAlpha}), ` +
                        `inset 0 0 ${innerSpread}px rgba(255, 255, 255, ${specAlpha});`;
                }
            }

            if (flatEdges) {
                this._border.set_position(r.x, r.y);
                this._border.set_size(r.width, r.height);
            } else {
                this._border.set_position(r.x - bw, r.y - bw);
                this._border.set_size(r.width + bw * 2, r.height + bw * 2);
            }

            const shouldAnimate = animate || !this._border.visible;
            if (shouldAnimate) {
                this._border.remove_all_transitions();
                this._border.opacity = 0;
                this._border.visible = true;
                this._border.ease({
                    opacity: 255,
                    duration: 170,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                this._border.visible = true;
                if (this._border.opacity < 255 && !this._border.get_transition('opacity'))
                    this._border.opacity = 255;
            }
        } catch (_e) {
            this._hideActor();
        }
    }

    sync({focusDimActive, locked, inOverview}) {
        if (this._destroyed || locked || inOverview) {
            this.hide();
            return;
        }
        const mode = this._settings.get_string('focus-glow-mode');
        const wantGlow = mode === 'always' || (mode === 'focus-only' && focusDimActive);
        if (!wantGlow) {
            this.hide();
            return;
        }
        const focusWin = global.display.get_focus_window();
        if (!focusWin) {
            this.hide();
            return;
        }
        // Rastreia a janela focada antes de checar _isGlowable para receber
        // notify::fullscreen / notify::minimized / workspace-changed quando ela voltar a ser elegível.
        const isNew = this._trackWindow(focusWin);
        if (!this._isGlowable(focusWin)) {
            this._hideActor();
            return;
        }
        this._updateVisual(focusWin, isNew);
    }

    _hideActor() {
        if (!this._border)
            return;
        try {
            this._border.remove_all_transitions();
            this._border.visible = false;
        } catch (_e) {}
    }

    hide() {
        this._untrackWindow();
        this._hideActor();
    }

    destroy() {
        this._destroyed = true;
        this._untrackWindow();
        try { this._ifaceSettings?.disconnectObject(this); } catch (_e) {}
        this._ifaceSettings = null;
        if (this._border) {
            try {
                this._border.remove_all_transitions();
                this._border.destroy();
            } catch (_e) {}
            this._border = null;
        }
        this._lastStyleKey = '';
    }
}
