// Holofote de Tela & Ponteiro Laser de Apresentação (ShellDeck)
// - Holofote (Super+Alt+H): escurece suavemente o monitor atual exceto um círculo luminoso com borda macia
//   seguindo o cursor em tempo real (~60 fps, 100% pass-through de cliques/scroll).
// - Laser (Super+Shift+L): ponto laser luminoso + rastro de luz com decaimento orgânico (~450 ms).
// - 0% CPU quando desligado: canvas só existe/desenha enquanto um dos modos está ativo.
import Cairo from 'cairo';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const LASER_COLORS = {
    coral:   [1.00, 0.23, 0.19],
    cyan:    [0.22, 0.74, 0.97],
    emerald: [0.20, 0.83, 0.60],
    amber:   [0.98, 0.75, 0.14],
    violet:  [0.66, 0.33, 0.97],
};
const LASER_TRAIL_MS = 450;
const LASER_MAX_POINTS = 48;

export class ScreenSpotlightController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._inOverview = false;

        this._mode = null; // null | 'spotlight' | 'laser'
        this._spotKeybound = false;
        this._laserKeybound = false;

        this._canvas = null;
        this._monIndex = -1;
        this._monRect = null;
        this._tickId = 0;

        this._px = 0;
        this._py = 0;
        this._lastDrawnX = -1;
        this._lastDrawnY = -1;
        this._trail = []; // [{x, y, tMs}]
    }

    enable() {
        this._inOverview = Boolean(Main.overview.visible);

        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                if (this._mode)
                    this.stop();
            },
            'hidden', () => {
                this._inOverview = false;
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                if (this._mode)
                    this._syncMonitorForPointer();
            },
            this
        );
        this._settings.connectObject(
            'changed::spotlight-shortcut', () => this._bindKeys(),
            'changed::laser-shortcut', () => this._bindKeys(),
            'changed::spotlight-radius', () => this._canvas?.queue_repaint(),
            'changed::spotlight-dim-opacity', () => this._canvas?.queue_repaint(),
            'changed::laser-color', () => this._canvas?.queue_repaint(),
            this
        );

        this._bindKeys();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked && this._mode)
            this.stop();
    }

    get activeMode() {
        return this._mode;
    }

    _unbindKeys() {
        if (this._spotKeybound) {
            try { Main.wm.removeKeybinding('spotlight-shortcut'); } catch (_e) {}
            this._spotKeybound = false;
        }
        if (this._laserKeybound) {
            try { Main.wm.removeKeybinding('laser-shortcut'); } catch (_e) {}
            this._laserKeybound = false;
        }
    }

    _bindKeys() {
        this._unbindKeys();
        if (this._destroyed)
            return;

        const spotKeys = this._settings.get_strv('spotlight-shortcut');
        if (spotKeys?.some(k => k?.trim())) {
            try {
                Main.wm.addKeybinding(
                    'spotlight-shortcut',
                    this._settings,
                    Meta.KeyBindingFlags.NONE,
                    Shell.ActionMode.NORMAL,
                    () => this.toggle('spotlight')
                );
                this._spotKeybound = true;
            } catch (e) {
                console.error(`[meny] spotlight-shortcut: ${e.message}`);
            }
        }

        const laserKeys = this._settings.get_strv('laser-shortcut');
        if (laserKeys?.some(k => k?.trim())) {
            try {
                Main.wm.addKeybinding(
                    'laser-shortcut',
                    this._settings,
                    Meta.KeyBindingFlags.NONE,
                    Shell.ActionMode.NORMAL,
                    () => this.toggle('laser')
                );
                this._laserKeybound = true;
            } catch (e) {
                console.error(`[meny] laser-shortcut: ${e.message}`);
            }
        }
    }

    toggle(mode) {
        if (this._destroyed || this._locked || this._inOverview)
            return;
        if (this._mode === mode)
            this.stop();
        else
            this.start(mode);
    }

    start(mode) {
        if (this._destroyed || this._locked || this._inOverview)
            return;
        if (mode !== 'spotlight' && mode !== 'laser')
            return;

        this._mode = mode;
        this._trail = [];
        this._lastDrawnX = -1;
        this._lastDrawnY = -1;

        const [px, py] = global.get_pointer();
        this._px = px;
        this._py = py;

        if (!this._ensureCanvas()) {
            this._mode = null;
            return;
        }
        this._syncMonitorForPointer();
        this._canvas.visible = true;
        this._canvas.queue_repaint();

        if (!this._tickId) {
            this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
                if (this._destroyed || !this._mode || !this._canvas?.visible) {
                    this._tickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._onTick();
                return GLib.SOURCE_CONTINUE;
            });
        }

        // Indica na Live Pill (estático, clicável para desligar)
        try {
            global._shelldeck?.livePill?.setTask?.('presentation-fx', {
                icon: mode === 'spotlight' ? 'find-location-symbolic' : 'starred-symbolic',
                title: mode === 'spotlight' ? 'Holofote ativo' : 'Laser ativo',
                meta: 'Clique p/ sair',
                progress: 1,
                color: mode === 'spotlight' ? '#38bdf8' : '#ff453a',
                onClick: () => this.stop(),
            });
        } catch (_e) {}
    }

    stop() {
        const wasActive = Boolean(this._mode);
        this._mode = null;
        this._trail = [];
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._canvas)
            this._canvas.visible = false;
        if (wasActive) {
            try { global._shelldeck?.livePill?.clearTask?.('presentation-fx'); } catch (_e) {}
        }
    }

    _ensureCanvas() {
        if (this._canvas)
            return true;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return false;
        this._canvas = new St.DrawingArea({
            reactive: false,
            can_focus: false,
            visible: false,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
        });
        this._canvas.connect('repaint', area => this._draw(area));
        Main.layoutManager.addChrome(this._canvas, {affectsStruts: false, trackFullscreen: false});
        this._monIndex = mon.index;
        this._monRect = mon;
        return true;
    }

    _findMonitorAt(x, y) {
        for (const m of Main.layoutManager.monitors) {
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _syncMonitorForPointer() {
        if (!this._canvas)
            return;
        const mon = this._findMonitorAt(this._px, this._py);
        if (!mon)
            return;
        if (mon.index !== this._monIndex ||
            !this._monRect ||
            this._monRect.x !== mon.x || this._monRect.y !== mon.y ||
            this._monRect.width !== mon.width || this._monRect.height !== mon.height) {
            this._monIndex = mon.index;
            this._monRect = mon;
            this._canvas.set_position(mon.x, mon.y);
            this._canvas.set_size(mon.width, mon.height);
            this._trail = [];
        }
    }

    _onTick() {
        const [px, py] = global.get_pointer();
        const moved = px !== this._px || py !== this._py;
        this._px = px;
        this._py = py;
        this._syncMonitorForPointer();

        if (this._mode === 'spotlight') {
            if (moved)
                this._canvas.queue_repaint();
            return;
        }

        if (this._mode === 'laser') {
            const nowMs = GLib.get_monotonic_time() / 1000;
            if (moved) {
                const last = this._trail.at(-1);
                if (!last || Math.hypot(px - last.x, py - last.y) >= 2.5) {
                    this._trail.push({x: px, y: py, tMs: nowMs});
                    if (this._trail.length > LASER_MAX_POINTS)
                        this._trail.shift();
                }
            }
            // Remove pontos expirados
            while (this._trail.length > 0 && nowMs - this._trail[0].tMs > LASER_TRAIL_MS)
                this._trail.shift();

            if (moved || this._trail.length > 0)
                this._canvas.queue_repaint();
        }
    }

    _draw(area) {
        const cr = area.get_context();
        try {
            if (!this._mode || !this._monRect)
                return;
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;

            const lx = this._px - this._monRect.x;
            const ly = this._py - this._monRect.y;

            if (this._mode === 'spotlight')
                this._drawSpotlight(cr, w, h, lx, ly);
            else if (this._mode === 'laser')
                this._drawLaser(cr, lx, ly);
        } finally {
            cr.$dispose();
        }
    }

    _drawSpotlight(cr, w, h, cx, cy) {
        const radius = Math.max(80, Math.min(360, this._settings.get_int('spotlight-radius')));
        const dimPct = Math.max(35, Math.min(85, this._settings.get_int('spotlight-dim-opacity'))) / 100;
        const innerR = radius * 0.72;

        // 1) Véu escuro no monitor inteiro
        cr.setSourceRGBA(0, 0, 0, dimPct);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // 2) Recorte circular suave ao redor do cursor (DEST_OUT preserva a borda macia)
        cr.save();
        cr.setOperator(Cairo.Operator.DEST_OUT);
        const cutout = new Cairo.RadialGradient(cx, cy, innerR, cx, cy, radius);
        cutout.addColorStopRGBA(0, 0, 0, 0, 1.0);
        cutout.addColorStopRGBA(0.65, 0, 0, 0, 0.92);
        cutout.addColorStopRGBA(1, 0, 0, 0, 0.0);
        cr.setSource(cutout);
        cr.arc(cx, cy, radius, 0, Math.PI * 2);
        cr.fill();
        cr.restore();

        // 3) Anel luminoso sutil na borda do holofote
        cr.setLineWidth(1.5);
        cr.setSourceRGBA(1, 1, 1, 0.28);
        cr.arc(cx, cy, radius * 0.92, 0, Math.PI * 2);
        cr.stroke();
    }

    _drawLaser(cr, cx, cy) {
        const colorName = this._settings.get_string('laser-color');
        const [r, g, b] = LASER_COLORS[colorName] ?? LASER_COLORS.coral;
        const nowMs = GLib.get_monotonic_time() / 1000;
        const ox = this._monRect.x;
        const oy = this._monRect.y;

        cr.setLineJoin(Cairo.LineJoin.ROUND);

        // 1) Rastro luminoso com decaimento suave por segmento (BUTT na aura evita "contas" nos encontros)
        for (let i = 1; i < this._trail.length; i++) {
            const p0 = this._trail[i - 1];
            const p1 = this._trail[i];
            const age = (nowMs - p1.tMs) / LASER_TRAIL_MS;
            const life = Math.max(0, 1 - age);
            if (life <= 0.01)
                continue;

            // Aura externa
            cr.setLineCap(Cairo.LineCap.BUTT);
            cr.setLineWidth(2 + 8 * life);
            cr.setSourceRGBA(r, g, b, 0.36 * life * life);
            cr.moveTo(p0.x - ox, p0.y - oy);
            cr.lineTo(p1.x - ox, p1.y - oy);
            cr.stroke();

            // Núcleo brilhante
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(1.2 + 2.8 * life);
            cr.setSourceRGBA(1, 1, 1, 0.72 * life * life);
            cr.moveTo(p0.x - ox, p0.y - oy);
            cr.lineTo(p1.x - ox, p1.y - oy);
            cr.stroke();
        }

        // 2) Ponto laser no cursor (aura radial + núcleo branco vivo)
        const halo = new Cairo.RadialGradient(cx, cy, 1, cx, cy, 18);
        halo.addColorStopRGBA(0, 1, 1, 1, 0.95);
        halo.addColorStopRGBA(0.32, r, g, b, 0.85);
        halo.addColorStopRGBA(1, r, g, b, 0.0);
        cr.setSource(halo);
        cr.arc(cx, cy, 18, 0, Math.PI * 2);
        cr.fill();
    }

    destroy() {
        this._destroyed = true;
        this._unbindKeys();
        this.stop();
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        if (this._canvas) {
            try { Main.layoutManager.removeChrome(this._canvas); } catch (_e) {}
            try { this._canvas.destroy(); } catch (_e) {}
            this._canvas = null;
        }
        this._monRect = null;
    }
}
