// Snap Zones Visuais (estilo FancyZones / macOS Sequoia):
// Segure Shift ao arrastar qualquer janela para exibir zonas translúcidas no monitor
// (adaptadas automaticamente para Widescreen 21:9 e 16:9) e encaixar a janela ao soltar.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const GAP = 8;

const LAYOUTS = {
    '3cols': {
        label: '3 Colunas',
        zones: [
            {name: 'Esquerda 33%', x: 0, y: 0, w: 1 / 3, h: 1},
            {name: 'Centro 34%', x: 1 / 3, y: 0, w: 1 / 3, h: 1},
            {name: 'Direita 33%', x: 2 / 3, y: 0, w: 1 / 3, h: 1},
        ],
    },
    'focus': {
        label: 'Foco Central (25 / 50 / 25)',
        zones: [
            {name: 'Lateral Esq. 25%', x: 0, y: 0, w: 0.25, h: 1},
            {name: 'Foco Central 50%', x: 0.25, y: 0, w: 0.50, h: 1},
            {name: 'Lateral Dir. 25%', x: 0.75, y: 0, w: 0.25, h: 1},
        ],
    },
    '60-40': {
        label: 'Principal 60 / 40',
        zones: [
            {name: 'Principal 60%', x: 0, y: 0, w: 0.60, h: 1},
            {name: 'Apoio 40%', x: 0.60, y: 0, w: 0.40, h: 1},
        ],
    },
    '50-50': {
        label: 'Metades 50 / 50',
        zones: [
            {name: 'Esquerda 50%', x: 0, y: 0, w: 0.50, h: 1},
            {name: 'Direita 50%', x: 0.50, y: 0, w: 0.50, h: 1},
        ],
    },
    'grid2x2': {
        label: 'Grade 2×2',
        zones: [
            {name: 'Sup. Esquerda', x: 0, y: 0, w: 0.5, h: 0.5},
            {name: 'Sup. Direita', x: 0.5, y: 0, w: 0.5, h: 0.5},
            {name: 'Inf. Esquerda', x: 0, y: 0.5, w: 0.5, h: 0.5},
            {name: 'Inf. Direita', x: 0.5, y: 0.5, w: 0.5, h: 0.5},
        ],
    },
};

const ULTRAWIDE_ORDER = ['3cols', 'focus', '60-40', 'grid2x2'];
const STANDARD_ORDER = ['50-50', '60-40', 'grid2x2', '3cols'];

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

export class SnapZonesController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._grabWin = null;
        this._pollId = 0;
        this._keyCapId = 0;
        this._overlay = null;
        this._monIdx = -1;
        this._wa = null;
        this._zones = [];
        this._hoverIdx = -1;
        this._layoutKey = null;
        this._snapTimeoutId = 0;
    }

    enable() {
        this._destroyed = false;
        global.display.connectObject(
            'grab-op-begin', (_d, win, op) => this._onGrabBegin(win, op),
            'grab-op-end', (_d, win) => this._onGrabEnd(win),
            this
        );
    }

    _isMoveOp(op) {
        return op === Meta.GrabOp.MOVING ||
            op === Meta.GrabOp.MOVING_UNCONSTRAINED ||
            op === Meta.GrabOp.KEYBOARD_MOVING;
    }

    _monitorIndexAt(px, py) {
        const mons = Main.layoutManager.monitors;
        for (let i = 0; i < mons.length; i++) {
            const m = mons[i];
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return i;
        }
        return Main.layoutManager.primaryIndex;
    }

    _defaultLayoutForMonitor(monIdx) {
        const pref = this._settings.get_string('snap-zones-layout') || 'auto';
        if (pref !== 'auto' && LAYOUTS[pref])
            return pref;
        const m = Main.layoutManager.monitors[monIdx];
        const aspect = m ? (m.width / Math.max(1, m.height)) : 1.78;
        return aspect >= 2.0 ? '3cols' : '50-50';
    }

    _cycleLayout() {
        const m = Main.layoutManager.monitors[this._monIdx];
        const order = (m && m.width / Math.max(1, m.height) >= 2.0) ? ULTRAWIDE_ORDER : STANDARD_ORDER;
        const idx = order.indexOf(this._layoutKey);
        this._layoutKey = order[(idx + 1) % order.length];
        this._rebuildZones();
        this._overlay?.queue_repaint();
    }

    _computeWorkArea(monIdx) {
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);
        const res = {x: wa.x, y: wa.y, width: wa.width, height: wa.height};
        // Se for o monitor primário e a dock estiver sempre visível (sem intellihide), reserva o espaço dela
        if (monIdx === Main.layoutManager.primaryIndex && this._settings.get_boolean('dock-enabled')) {
            const intellihide = this._settings.get_boolean('dock-intellihide');
            if (!intellihide) {
                const dockH = global._shelldeck?.dock?.getReservedHeight?.() ?? 0;
                if (dockH > 0)
                    res.height = Math.max(200, res.height - dockH);
            }
        }
        return res;
    }

    _rebuildZones() {
        if (this._monIdx < 0) return;
        this._wa = this._computeWorkArea(this._monIdx);
        const def = LAYOUTS[this._layoutKey] ?? LAYOUTS['3cols'];
        const wa = this._wa;
        this._zones = def.zones.map(z => {
            const x = Math.round(wa.x + z.x * wa.width + GAP);
            const y = Math.round(wa.y + z.y * wa.height + GAP);
            const x2 = Math.round(wa.x + (z.x + z.w) * wa.width - GAP);
            const y2 = Math.round(wa.y + (z.y + z.h) * wa.height - GAP);
            return {name: z.name, x, y, w: Math.max(80, x2 - x), h: Math.max(80, y2 - y)};
        });
    }

    _showOverlay(monIdx) {
        if (this._overlay && this._monIdx === monIdx)
            return;
        this._hideOverlay();
        this._monIdx = monIdx;
        if (!this._layoutKey)
            this._layoutKey = this._defaultLayoutForMonitor(monIdx);
        this._rebuildZones();

        const mon = Main.layoutManager.monitors[monIdx];
        if (!mon) return;
        const area = new St.DrawingArea({
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: false,
        });
        area.connect('repaint', a => this._draw(a, mon));
        Main.layoutManager.addTopChrome(area, {affectsStruts: false, trackFullscreen: false});
        this._overlay = area;

        // Tab alterna o layout das zonas em tempo real enquanto arrasta
        this._keyCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._overlay) return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS &&
                (ev.get_key_symbol() === Clutter.KEY_Tab || ev.get_key_symbol() === Clutter.KEY_ISO_Left_Tab)) {
                this._cycleLayout();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _hideOverlay() {
        if (this._keyCapId) {
            try { global.stage.disconnect(this._keyCapId); } catch (_e) {}
            this._keyCapId = 0;
        }
        if (this._overlay) {
            try { Main.layoutManager.removeChrome(this._overlay); } catch (_e) {}
            try { this._overlay.destroy(); } catch (_e) {}
            this._overlay = null;
        }
        this._monIdx = -1;
        this._hoverIdx = -1;
        this._zones = [];
    }

    _draw(area, mon) {
        const cr = area.get_context();
        const def = LAYOUTS[this._layoutKey] ?? LAYOUTS['3cols'];

        for (let i = 0; i < this._zones.length; i++) {
            const z = this._zones[i];
            const rx = z.x - mon.x;
            const ry = z.y - mon.y;
            const active = i === this._hoverIdx;

            roundedRect(cr, rx, ry, z.w, z.h, 16);
            if (active)
                cr.setSourceRGBA(0.39, 0.82, 1.0, 0.24);
            else
                cr.setSourceRGBA(0.08, 0.10, 0.14, 0.34);
            cr.fillPreserve();

            cr.setLineWidth(active ? 2.4 : 1.4);
            if (active)
                cr.setSourceRGBA(0.45, 0.86, 1.0, 0.92);
            else
                cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.stroke();

            // Rótulo centralizado da zona
            cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(active ? 16 : 13);
            const ext = cr.textExtents(z.name);
            const cx = rx + z.w / 2;
            const cy = ry + z.h / 2;
            const pw = ext.width + 24;
            const ph = active ? 34 : 28;
            roundedRect(cr, cx - pw / 2, cy - ph / 2, pw, ph, 999);
            cr.setSourceRGBA(0.06, 0.08, 0.12, active ? 0.82 : 0.62);
            cr.fill();
            cr.setSourceRGBA(1, 1, 1, active ? 0.98 : 0.78);
            cr.moveTo(cx - ext.width / 2 - (ext.xBearing ?? 0), cy - ext.height / 2 - (ext.yBearing ?? 0));
            cr.showText(z.name);
        }

        // Pílula de dica no topo do monitor
        const tip = `Snap Zones: ${def.label}  ·  Tab para alternar layout`;
        cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
        cr.setFontSize(12);
        const te = cr.textExtents(tip);
        const tw = te.width + 28;
        const th = 28;
        const tx = Math.round((mon.width - tw) / 2);
        const ty = Math.max(8, (this._wa ? (this._wa.y - mon.y) : 32) + 12);
        roundedRect(cr, tx, ty, tw, th, 999);
        cr.setSourceRGBA(0.07, 0.09, 0.14, 0.88);
        cr.fill();
        cr.setSourceRGBA(0.45, 0.86, 1.0, 0.96);
        cr.moveTo(tx + 14 - (te.xBearing ?? 0), ty + th / 2 - te.height / 2 - (te.yBearing ?? 0));
        cr.showText(tip);

        cr.$dispose();
    }

    _onGrabBegin(win, op) {
        if (this._destroyed || Main.sessionMode.isLocked || Main.overview.visible)
            return;
        if (!this._settings.get_boolean('snap-zones-enabled'))
            return;
        if (!win || !this._isMoveOp(op))
            return;
        if (win.get_window_type?.() !== Meta.WindowType.NORMAL || !win.allows_resize?.())
            return;

        this._grabWin = win;
        this._layoutKey = null;
        if (this._pollId) { GLib.source_remove(this._pollId); this._pollId = 0; }

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 28, () => {
            if (this._destroyed || !this._grabWin) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const [px, py, mods] = global.get_pointer();
            const shiftHeld = !!(mods & Clutter.ModifierType.SHIFT_MASK);
            if (shiftHeld) {
                const monIdx = this._monitorIndexAt(px, py);
                if (!this._overlay || this._monIdx !== monIdx) {
                    this._layoutKey = this._defaultLayoutForMonitor(monIdx);
                    this._showOverlay(monIdx);
                }
                let hit = -1;
                for (let i = 0; i < this._zones.length; i++) {
                    const z = this._zones[i];
                    if (px >= z.x && px <= z.x + z.w && py >= z.y && py <= z.y + z.h) {
                        hit = i;
                        break;
                    }
                }
                if (hit !== this._hoverIdx) {
                    this._hoverIdx = hit;
                    this._overlay?.queue_repaint();
                }
            } else if (this._overlay) {
                this._hideOverlay();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onGrabEnd(win) {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        const targetWin = win || this._grabWin;
        const zone = (this._overlay && this._hoverIdx >= 0) ? {...this._zones[this._hoverIdx]} : null;
        this._grabWin = null;
        this._hideOverlay();

        if (!zone || !targetWin || this._destroyed)
            return;
        if (this._snapTimeoutId) { GLib.source_remove(this._snapTimeoutId); this._snapTimeoutId = 0; }
        this._snapTimeoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._snapTimeoutId = 0;
            if (this._destroyed || !targetWin) return GLib.SOURCE_REMOVE;
            try {
                if (targetWin.is_maximized?.())
                    targetWin.unmaximize();
                targetWin.move_resize_frame(true, zone.x, zone.y, zone.w, zone.h);
            } catch (e) {
                console.error(`[meny] snapZones: ${e.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) { GLib.source_remove(this._pollId); this._pollId = 0; }
        if (this._snapTimeoutId) { GLib.source_remove(this._snapTimeoutId); this._snapTimeoutId = 0; }
        this._hideOverlay();
        this._grabWin = null;
        try { global.display.disconnectObject(this); } catch (_e) {}
    }
}
