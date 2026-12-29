// Menu Radial Translúcido sob o Cursor (ideal para mapear no botão lateral do MX Master 3 ou Super+Shift+R).
// Deslize para uma das 8 fatias e clique (ou solte) para memória muscular instantânea.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SIZE = 264;
const INNER_R = 44;
const OUTER_R = 122;

export class RadialMenuController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._keybound = false;

        this._wrap = null;
        this._canvas = null;
        this._centerLbl = null;
        this._grab = null;
        this._capId = 0;
        this._cx = 0;
        this._cy = 0;
        this._hoverIdx = -1;
        this._slices = [];
    }

    enable() {
        this._destroyed = false;
        this._bindKey();
        this._settings.connectObject(
            'changed::radial-menu-enabled', () => this._bindKey(),
            'changed::radial-menu-shortcut', () => this._bindKey(),
            this
        );
    }

    _unbindKey() {
        if (this._keybound) {
            try { Main.wm.removeKeybinding('radial-menu-shortcut'); } catch (_e) {}
            this._keybound = false;
        }
    }

    _bindKey() {
        this._unbindKey();
        if (this._destroyed || !this._settings.get_boolean('radial-menu-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'radial-menu-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
            this._keybound = true;
        } catch (e) {
            console.error(`[meny] radial keybinding: ${e.message}`);
        }
    }

    toggle() {
        if (this._wrap) this.close();
        else this.open();
    }

    _buildSlices() {
        const sd = global._shelldeck;
        const hub = sd?.galaxy;
        return [
            {label: 'Gemini',     icon: 'starred-symbolic',                run: () => sd?.gemini?.open?.()},
            {label: 'Print+OCR',  icon: 'camera-photo-symbolic',           run: () => sd?.smartPrint?.start?.()},
            {label: 'Modo Foco',  icon: 'notifications-disabled-symbolic', run: () => hub?.setEcosystemFocus?.(!hub.state.focusActive, 'manual')},
            {label: hub?.state?.buds?.brand === 'pixel' ? 'Pixel Buds' : (hub?.state?.buds?.brand === 'samsung' ? 'Galaxy Buds' : 'Buds'), icon: 'audio-headphones-symbolic', run: () => hub?.toggleBudsConnection?.()},
            {label: hub?.state?.s26?.brand === 'samsung' ? 'Modo DeX' : 'Modo Desktop', icon: 'phone-symbolic', run: () => hub?.launchDex?.()},
            {label: 'Drop Shelf', icon: 'folder-documents-symbolic',       run: () => sd?.dropShelf?.toggle?.()},
            {label: 'Resumo',     icon: 'weather-few-clouds-symbolic',     run: () => sd?.morningBrief?.show?.(true)},
            {label: 'Próx. Área', icon: 'go-next-symbolic',                run: () => {
                const wm = global.workspace_manager;
                const next = (wm.get_active_workspace_index() + 1) % Math.max(1, wm.n_workspaces);
                wm.get_workspace_by_index(next)?.activate(global.get_current_time());
            }},
        ];
    }

    open() {
        if (this._destroyed || this._wrap || Main.sessionMode.isLocked) return;
        this._slices = this._buildSlices();
        this._hoverIdx = -1;

        const [px, py] = global.get_pointer();
        const mon = Main.layoutManager.monitors.find(
            m => px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height
        ) ?? Main.layoutManager.primaryMonitor;
        const half = SIZE / 2;
        const cx = mon ? Math.max(mon.x + half + 12, Math.min(px, mon.x + mon.width - half - 12)) : px;
        const cy = mon ? Math.max(mon.y + half + 12, Math.min(py, mon.y + mon.height - half - 12)) : py;
        this._cx = cx;
        this._cy = cy;

        const wrap = new St.Widget({
            width: SIZE,
            height: SIZE,
            reactive: true,
            layout_manager: new Clutter.FixedLayout(),
        });

        const canvas = new St.DrawingArea({width: SIZE, height: SIZE, reactive: false});
        canvas.connect('repaint', area => this._drawRing(area));
        wrap.add_child(canvas);

        // Posiciona ícones no centro de cada fatia
        const n = this._slices.length;
        const midR = (INNER_R + OUTER_R) / 2;
        this._slices.forEach((s, i) => {
            const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n;
            const ix = Math.round(half + Math.cos(ang) * midR - 10);
            const iy = Math.round(half + Math.sin(ang) * midR - 10);
            const ic = new St.Icon({
                icon_name: s.icon,
                icon_size: 20,
                style_class: 'sd-radial-icon',
                reactive: false,
            });
            ic.set_position(ix, iy);
            wrap.add_child(ic);
        });

        const centerLbl = new St.Label({
            text: 'Ações',
            style_class: 'sd-radial-center-lbl',
            reactive: false,
        });
        centerLbl.set_size(INNER_R * 1.9, 20);
        centerLbl.set_position(Math.round(half - INNER_R * 0.95), Math.round(half - 10));
        wrap.add_child(centerLbl);

        wrap.set_position(Math.round(cx - half), Math.round(cy - half));
        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        this._canvas = canvas;
        this._centerLbl = centerLbl;

        wrap.set_pivot_point(0.5, 0.5);
        wrap.set({opacity: 0, scale_x: 0.78, scale_y: 0.78});
        wrap.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_BACK});

        try {
            this._grab = Main.pushModal(wrap, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            this.close();
            return;
        }

        this._capId = wrap.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.MOTION) {
                const [mx, my] = ev.get_coords();
                const idx = this._sliceForPoint(mx, my);
                if (idx !== this._hoverIdx) {
                    this._hoverIdx = idx;
                    this._centerLbl.text = idx >= 0 ? this._slices[idx].label : 'Cancelar';
                    this._canvas?.queue_repaint();
                }
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_PRESS || t === Clutter.EventType.BUTTON_RELEASE) {
                if (t === Clutter.EventType.BUTTON_PRESS) {
                    const [mx, my] = ev.get_coords();
                    const idx = this._sliceForPoint(mx, my);
                    const chosen = idx >= 0 ? this._slices[idx] : null;
                    this.close();
                    if (chosen?.run) {
                        try { chosen.run(); } catch (e) { console.error(`[meny] radial: ${e.message}`); }
                    }
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                if (sym === Clutter.KEY_Escape) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Return && this._hoverIdx >= 0) {
                    const chosen = this._slices[this._hoverIdx];
                    this.close();
                    chosen?.run?.();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _sliceForPoint(mx, my) {
        const dx = mx - this._cx;
        const dy = my - this._cy;
        const dist = Math.hypot(dx, dy);
        if (dist < INNER_R || dist > OUTER_R + 36)
            return -1;
        const n = this._slices.length;
        const step = (2 * Math.PI) / n;
        let ang = Math.atan2(dy, dx) + Math.PI / 2 + step / 2;
        while (ang < 0) ang += 2 * Math.PI;
        return Math.floor(ang / step) % n;
    }

    _drawRing(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2, cy = h / 2;
        const n = this._slices.length;
        const step = (2 * Math.PI) / n;

        // Anel base translúcido escuro fosco
        cr.arc(cx, cy, OUTER_R, 0, Math.PI * 2);
        cr.arcNegative(cx, cy, INNER_R, Math.PI * 2, 0);
        cr.closePath();
        cr.setSourceRGBA(0.08, 0.09, 0.13, 0.82);
        cr.fill();

        // Fatia destacada sob o cursor
        if (this._hoverIdx >= 0) {
            const a0 = -Math.PI / 2 + this._hoverIdx * step - step / 2 + 0.03;
            const a1 = a0 + step - 0.06;
            cr.newPath();
            cr.arc(cx, cy, OUTER_R - 2, a0, a1);
            cr.arcNegative(cx, cy, INNER_R + 2, a1, a0);
            cr.closePath();
            cr.setSourceRGBA(0.39, 0.82, 1.0, 0.30);
            cr.fillPreserve();
            cr.setSourceRGBA(0.45, 0.86, 1.0, 0.82);
            cr.setLineWidth(1.5);
            cr.stroke();
        }

        // Divisórias sutis entre fatias
        cr.setSourceRGBA(1, 1, 1, 0.10);
        cr.setLineWidth(1);
        for (let i = 0; i < n; i++) {
            const a = -Math.PI / 2 + i * step - step / 2;
            cr.moveTo(cx + Math.cos(a) * INNER_R, cy + Math.sin(a) * INNER_R);
            cr.lineTo(cx + Math.cos(a) * OUTER_R, cy + Math.sin(a) * OUTER_R);
        }
        cr.stroke();

        // Contorno externo + cubo central
        cr.arc(cx, cy, OUTER_R, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.setLineWidth(1.2);
        cr.stroke();

        cr.arc(cx, cy, INNER_R - 3, 0, Math.PI * 2);
        cr.setSourceRGBA(0.07, 0.08, 0.11, 0.90);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.18);
        cr.setLineWidth(1);
        cr.stroke();

        cr.$dispose();
    }

    close() {
        if (this._capId && this._wrap) {
            try { this._wrap.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
            this._canvas = null;
            this._centerLbl = null;
        }
        this._hoverIdx = -1;
    }

    destroy() {
        this._destroyed = true;
        this._unbindKey();
        this.close();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
