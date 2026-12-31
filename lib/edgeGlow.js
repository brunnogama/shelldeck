// Ambient Glow & Borda Reativa da Tela (ShellDeck — Edge Lighting)
// Desenha uma onda luminosa suave e periférica nas 4 bordas do monitor principal em eventos úteis
// (notificações, abertura do Gemini IA, automações do ShellDeck Rules), com 0% de CPU quando inativo.
import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const RAINBOW_STOPS = [
    [0.22, 0.74, 0.97], // ciano
    [0.55, 0.36, 0.96], // violeta
    [0.93, 0.28, 0.60], // magenta
    [0.98, 0.45, 0.28], // coral
];

function parseRgb(color) {
    if (typeof color === 'string') {
        const m = color.trim().match(/^#([0-9a-f]{6})$/i);
        if (m) {
            const n = parseInt(m[1], 16);
            return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
        }
    }
    return [0.22, 0.74, 0.97];
}

function lerpColor(t) {
    const n = RAINBOW_STOPS.length;
    const pos = ((t % 1) + 1) % 1 * n;
    const i0 = Math.floor(pos) % n;
    const i1 = (i0 + 1) % n;
    const f = pos - Math.floor(pos);
    const c0 = RAINBOW_STOPS[i0];
    const c1 = RAINBOW_STOPS[i1];
    return [
        c0[0] + (c1[0] - c0[0]) * f,
        c0[1] + (c1[1] - c0[1]) * f,
        c0[2] + (c1[2] - c0[2]) * f,
    ];
}

export class EdgeGlowController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._inOverview = false;
        this._notifSettings = null;
        this._sources = new Map(); // MessageTray.Source -> owner object

        this._canvas = null;
        this._tickId = 0;
        this._pulse = null; // {startUs, durationUs, rainbow, rgb}
        this._lastNotifPulseMs = 0;
    }

    enable() {
        this._inOverview = Boolean(Main.overview.visible);
        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        } catch (_e) {
            this._notifSettings = null;
        }

        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                this._stopPulse();
            },
            'hidden', () => {
                this._inOverview = false;
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._syncGeometry(),
            this
        );
        this._settings.connectObject(
            'changed::edge-glow-enabled', () => {
                if (!this._settings.get_boolean('edge-glow-enabled'))
                    this._stopPulse();
            },
            this
        );

        // Escuta novas notificações no MessageTray
        try {
            for (const src of Main.messageTray.getSources?.() ?? [])
                this._trackSource(src);
            Main.messageTray.connectObject(
                'source-added', (_tray, src) => this._trackSource(src),
                'source-removed', (_tray, src) => this._untrackSource(src),
                this
            );
        } catch (e) {
            console.error(`[meny] edgeGlow messageTray: ${e.message}`);
        }
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this._stopPulse();
    }

    _trackSource(src) {
        if (this._destroyed || !src || this._sources.has(src))
            return;
        const owner = {};
        this._sources.set(src, owner);
        src.connectObject(
            'notification-added', (_s, notif) => this._onNotification(notif),
            'destroy', () => this._untrackSource(src),
            owner
        );
    }

    _untrackSource(src) {
        const owner = this._sources.get(src);
        if (!owner)
            return;
        this._sources.delete(src);
        try { src.disconnectObject(owner); } catch (_e) {}
    }

    _onNotification(notif) {
        if (this._destroyed || this._locked || this._inOverview)
            return;
        if (!this._settings.get_boolean('edge-glow-enabled') ||
            !this._settings.get_boolean('edge-glow-on-notify'))
            return;
        // Respeita Não Perturbe global, política por app e notificações LOW (exceto CRITICAL)
        const isCritical = notif?.urgency === MessageTray.Urgency.CRITICAL;
        if (!isCritical) {
            if (notif?.urgency === MessageTray.Urgency.LOW)
                return;
            if (notif?.source?.policy?.showBanners === false)
                return;
            if (this._notifSettings && !this._notifSettings.get_boolean('show-banners'))
                return;
        }

        const now = Date.now();
        if (!isCritical && now - this._lastNotifPulseMs < 1200)
            return;
        this._lastNotifPulseMs = now;

        const style = this._settings.get_string('edge-glow-style');
        if (isCritical)
            this.pulse('#ff453a', {duration: 1400});
        else if (style === 'rainbow')
            this.pulse('rainbow', {duration: 1300});
        else
            this.pulse('#38bdf8', {duration: 1200});
    }

    _isReducedMotion() {
        try {
            const st = St.Settings.get();
            if (!st.enable_animations)
                return 'off';
            if (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE)
                return 'reduce';
        } catch (_e) {}
        return 'full';
    }

    _ensureCanvas() {
        if (this._edges)
            return true;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return false;
        this._edges = {};
        for (const side of ['top', 'bottom', 'left', 'right']) {
            const area = new St.DrawingArea({
                reactive: false,
                can_focus: false,
                visible: false,
            });
            area.connect('repaint', a => this._drawEdge(a, side));
            Main.layoutManager.addChrome(area, {affectsStruts: false, trackFullscreen: false});
            this._edges[side] = area;
        }
        this._syncGeometry();
        return true;
    }

    _getBandWidth() {
        const intensity = Math.max(20, Math.min(100, this._settings.get_int('edge-glow-intensity'))) / 100;
        return Math.round(16 + 24 * intensity);
    }

    _syncGeometry() {
        if (!this._edges)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const band = this._getBandWidth();
        this._edges.top.set_position(mon.x, mon.y);
        this._edges.top.set_size(mon.width, band);

        this._edges.bottom.set_position(mon.x, mon.y + mon.height - band);
        this._edges.bottom.set_size(mon.width, band);

        this._edges.left.set_position(mon.x, mon.y);
        this._edges.left.set_size(band, mon.height);

        this._edges.right.set_position(mon.x + mon.width - band, mon.y);
        this._edges.right.set_size(band, mon.height);
    }

    _setEdgesVisible(visible) {
        if (!this._edges)
            return;
        for (const area of Object.values(this._edges))
            area.visible = visible;
    }

    _queueEdgesRepaint() {
        if (!this._edges)
            return;
        for (const area of Object.values(this._edges))
            area.queue_repaint();
    }

    /**
     * Dispara uma onda luminosa suave nas bordas do monitor principal.
     * @param {string} color '#RRGGBB' ou 'rainbow'
     * @param {{duration?: number, source?: string}} opts
     */
    pulse(color = 'rainbow', {duration = 1250, source = 'generic'} = {}) {
        if (this._destroyed || this._locked || this._inOverview)
            return;
        if (!this._settings.get_boolean('edge-glow-enabled'))
            return;
        if (source === 'ai' && !this._settings.get_boolean('edge-glow-on-ai'))
            return;
        // Não vaza pulsos durante compartilhamento/gravação de tela
        if (global._shelldeck?.livePill?._tasks?.has?.('screenshare'))
            return;
        const motion = this._isReducedMotion();
        if (motion === 'off')
            return;
        if (!this._ensureCanvas())
            return;

        this._syncGeometry();
        const durMs = Math.max(400, Math.min(2500, duration));
        const rainbow = color === 'rainbow';
        this._pulse = {
            startUs: GLib.get_monotonic_time(),
            durationUs: durMs * 1000,
            rainbow,
            rgb: rainbow ? RAINBOW_STOPS[0] : parseRgb(color),
            reduced: motion === 'reduce',
        };
        this._setEdgesVisible(true);
        this._queueEdgesRepaint();

        if (!this._tickId) {
            this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                if (this._destroyed || !this._pulse || !this._edges?.top?.visible) {
                    this._tickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const elapsed = GLib.get_monotonic_time() - this._pulse.startUs;
                if (elapsed >= this._pulse.durationUs) {
                    this._pulse = null;
                    this._setEdgesVisible(false);
                    this._tickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._queueEdgesRepaint();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _stopPulse() {
        this._pulse = null;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._setEdgesVisible(false);
    }

    _drawEdge(area, side) {
        const cr = area.get_context();
        try {
            if (!this._pulse)
                return;
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;

            const elapsed = GLib.get_monotonic_time() - this._pulse.startUs;
            const t = Math.max(0, Math.min(1, elapsed / this._pulse.durationUs));

            // Envelope suave: ataque rápido (0..0.18) e decaimento orgânico (0.18..1)
            const env = t < 0.18
                ? Math.sin((t / 0.18) * (Math.PI / 2))
                : Math.pow(Math.cos(((t - 0.18) / 0.82) * (Math.PI / 2)), 1.35);

            const intensity = Math.max(20, Math.min(100, this._settings.get_int('edge-glow-intensity'))) / 100;
            const alpha = env * (0.18 + 0.34 * intensity);
            if (alpha <= 0.004)
                return;

            const phase = this._pulse.reduced ? 0 : t * 1.1;
            const offset = side === 'top' ? 0.0 : side === 'right' ? 0.25 : side === 'bottom' ? 0.50 : 0.75;
            const c = this._pulse.rainbow ? lerpColor(phase + offset) : this._pulse.rgb;

            let grad;
            if (side === 'top')
                grad = new Cairo.LinearGradient(0, 0, 0, h);
            else if (side === 'bottom')
                grad = new Cairo.LinearGradient(0, h, 0, 0);
            else if (side === 'left')
                grad = new Cairo.LinearGradient(0, 0, w, 0);
            else
                grad = new Cairo.LinearGradient(w, 0, 0, 0);

            grad.addColorStopRGBA(0, c[0], c[1], c[2], alpha);
            grad.addColorStopRGBA(1, c[0], c[1], c[2], 0);
            cr.setSource(grad);
            cr.rectangle(0, 0, w, h);
            cr.fill();

            // Filete luminoso sutil na borda externa
            cr.setLineWidth(2);
            cr.setSourceRGBA(c[0], c[1], c[2], Math.min(0.85, alpha * 1.45));
            if (side === 'top') {
                cr.moveTo(0, 1);
                cr.lineTo(w, 1);
            } else if (side === 'bottom') {
                cr.moveTo(0, h - 1);
                cr.lineTo(w, h - 1);
            } else if (side === 'left') {
                cr.moveTo(1, 0);
                cr.lineTo(1, h);
            } else {
                cr.moveTo(w - 1, 0);
                cr.lineTo(w - 1, h);
            }
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopPulse();
        for (const src of [...this._sources.keys()])
            this._untrackSource(src);
        try { Main.messageTray.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._notifSettings = null;
        if (this._edges) {
            for (const area of Object.values(this._edges)) {
                try { Main.layoutManager.removeChrome(area); } catch (_e) {}
                try { area.destroy(); } catch (_e) {}
            }
            this._edges = null;
        }
    }
}
