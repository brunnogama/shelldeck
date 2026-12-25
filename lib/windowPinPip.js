// Sempre no Topo (borda neon ciano de 2 px) + Recortar Região em PiP ao Vivo (Clutter.Clone):
// - Super+Ctrl+T: fixa/desfixa a janela ativa sempre acima das demais com borda fina luminosa.
// - Super+Ctrl+P: arraste um retângulo sobre qualquer janela para criar um PiP flutuante ao vivo,
//   arrastável, com zoom no scroll do mouse e controles Control Center Glass.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

export class WindowPinPipController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._pinBound = false;
        this._pipBound = false;

        // Janelas fixadas no topo: MetaWindow -> {border, owner}
        this._pinned = new Map();
        this._inOverview = false;
        this._locked = false;

        // PiPs ativos ao vivo
        this._pips = new Set();

        // Estado do seletor de região PiP
        this._selOverlay = null;
        this._selCanvas = null;
        this._selGrab = null;
        this._selCapId = 0;
        this._selStart = null;
        this._selRect = null;
        this._selMon = null;
    }

    enable() {
        this._destroyed = false;
        this._bindKeys();
        this._settings.connectObject(
            'changed::window-pin-enabled', () => this._bindKeys(),
            'changed::window-pin-shortcut', () => this._bindKeys(),
            'changed::region-pip-shortcut', () => this._bindKeys(),
            this
        );
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._syncAllBorders(),
            this
        );
        Main.overview.connectObject(
            'showing', () => { this._inOverview = true; this._syncAllBorders(); },
            'hidden', () => { this._inOverview = false; this._syncAllBorders(); },
            this
        );
    }

    _unbindKeys() {
        if (this._pinBound) {
            try { Main.wm.removeKeybinding('window-pin-shortcut'); } catch (_e) {}
            this._pinBound = false;
        }
        if (this._pipBound) {
            try { Main.wm.removeKeybinding('region-pip-shortcut'); } catch (_e) {}
            this._pipBound = false;
        }
    }

    _bindKeys() {
        this._unbindKeys();
        if (this._destroyed || !this._settings.get_boolean('window-pin-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'window-pin-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                () => this.toggleActiveWindowPin()
            );
            this._pinBound = true;
        } catch (e) {
            console.error(`[meny] windowPin keybinding: ${e.message}`);
        }
        try {
            Main.wm.addKeybinding(
                'region-pip-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                () => this.startRegionPip()
            );
            this._pipBound = true;
        } catch (e) {
            console.error(`[meny] regionPip keybinding: ${e.message}`);
        }
    }

    // ── Parte 1: Sempre no Topo com borda fina neon (2 px) ──────────────────
    toggleActiveWindowPin() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        const win = global.display.get_focus_window();
        if (!win || win.is_skip_taskbar?.())
            return;
        this.toggleWindowPin(win);
    }

    toggleWindowPin(win) {
        if (!win) return;
        if (this._pinned.has(win) || win.is_above?.()) {
            try { win.unmake_above(); } catch (_e) {}
            this._untrackPinned(win);
            Main.notify('Sempre no Topo', `Janela solta: ${win.get_title() || 'Aplicativo'}`);
        } else {
            try { win.make_above(); } catch (_e) {}
            this._trackPinned(win);
            Main.notify('Sempre no Topo', `Fixada acima: ${win.get_title() || 'Aplicativo'}`);
        }
    }

    _trackPinned(win) {
        if (this._pinned.has(win)) return;
        const border = new St.Widget({
            style_class: 'sd-pin-border',
            reactive: false,
            visible: false,
        });
        const badge = new St.Label({
            text: 'FIXADA',
            style_class: 'sd-pin-border-badge',
            reactive: false,
        });
        border.add_child(badge);

        const comp = win.get_compositor_private?.();
        if (comp && comp.get_parent() === global.window_group)
            global.window_group.insert_child_above(border, comp);
        else
            global.window_group.add_child(border);

        const owner = {};
        const entry = {border, badge, owner};
        this._pinned.set(win, entry);

        win.connectObject(
            'position-changed', () => this._syncBorder(win),
            'size-changed', () => this._syncBorder(win),
            'notify::minimized', () => this._syncBorder(win),
            'notify::above', () => {
                if (!win.is_above?.())
                    this._untrackPinned(win);
                else
                    this._syncBorder(win);
            },
            'workspace-changed', () => this._syncBorder(win),
            'unmanaged', () => this._untrackPinned(win),
            owner
        );
        this._syncBorder(win);
    }

    _untrackPinned(win) {
        const entry = this._pinned.get(win);
        if (!entry) return;
        this._pinned.delete(win);
        try { win.disconnectObject(entry.owner); } catch (_e) {}
        try { entry.border.destroy(); } catch (_e) {}
    }

    _syncBorder(win) {
        const entry = this._pinned.get(win);
        if (!entry) return;
        const activeWs = global.workspace_manager.get_active_workspace();
        const show = !this._destroyed && !this._locked && !this._inOverview &&
            !win.minimized && !win.is_fullscreen?.() &&
            (win.is_on_all_workspaces?.() || win.get_workspace?.() === activeWs);
        if (!show) {
            entry.border.visible = false;
            return;
        }
        try {
            const r = win.get_frame_rect();
            const comp = win.get_compositor_private?.();
            if (comp && comp.get_parent() === global.window_group)
                global.window_group.set_child_above_sibling(entry.border, comp);
            entry.border.set_position(r.x - 1, r.y - 1);
            entry.border.set_size(r.width + 2, r.height + 2);
            entry.badge.set_position(Math.max(8, r.width - 62), 6);
            entry.border.visible = true;
        } catch (_e) {
            entry.border.visible = false;
        }
    }

    _syncAllBorders() {
        for (const win of [...this._pinned.keys()])
            this._syncBorder(win);
    }

    // ── Parte 2: Recortar Região em PiP ao Vivo (Clutter.Clone) ─────────────
    _activeMonitor() {
        const [px, py] = global.get_pointer();
        for (const m of Main.layoutManager.monitors) {
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    startRegionPip() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        if (this._selOverlay) {
            this._cancelRegionSelect();
            return;
        }
        const mon = this._activeMonitor();
        if (!mon) return;
        this._selMon = mon;
        this._selStart = null;
        this._selRect = null;

        const overlay = new St.Widget({
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: true,
        });
        const canvas = new St.DrawingArea({
            x: 0,
            y: 0,
            width: mon.width,
            height: mon.height,
        });
        canvas.connect('repaint', area => this._drawSelector(area));
        overlay.add_child(canvas);

        const hint = new St.Label({
            text: 'Arraste sobre qualquer área de uma janela para criar um PiP ao vivo · Esc cancela',
            style_class: 'sd-pip-sel-hint',
        });
        hint.set_position(Math.round((mon.width - 480) / 2), 26);
        overlay.add_child(hint);

        Main.layoutManager.addTopChrome(overlay, {affectsStruts: false, trackFullscreen: false});
        this._selOverlay = overlay;
        this._selCanvas = canvas;

        try {
            this._selGrab = Main.pushModal(overlay, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._selGrab = null;
        }
        if (!this._selGrab) {
            this._cancelRegionSelect();
            return;
        }
        global.display.set_cursor?.(Meta.Cursor.CROSSHAIR);

        this._selCapId = overlay.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._cancelRegionSelect();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                if (ev.get_button() === 3) {
                    this._cancelRegionSelect();
                    return Clutter.EVENT_STOP;
                }
                if (ev.get_button() === 1) {
                    const [mx, my] = ev.get_coords();
                    this._selStart = {x: mx - mon.x, y: my - mon.y};
                    this._selRect = {x: this._selStart.x, y: this._selStart.y, w: 0, h: 0};
                    canvas.queue_repaint();
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.MOTION && this._selStart) {
                const [mx, my] = ev.get_coords();
                const cx = Math.max(0, Math.min(mon.width, mx - mon.x));
                const cy = Math.max(0, Math.min(mon.height, my - mon.y));
                this._selRect = {
                    x: Math.min(this._selStart.x, cx),
                    y: Math.min(this._selStart.y, cy),
                    w: Math.abs(cx - this._selStart.x),
                    h: Math.abs(cy - this._selStart.y),
                };
                canvas.queue_repaint();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === 1 && this._selStart) {
                const r = this._selRect;
                const absRect = r ? {x: Math.round(mon.x + r.x), y: Math.round(mon.y + r.y), w: Math.round(r.w), h: Math.round(r.h)} : null;
                this._cancelRegionSelect();
                if (absRect && absRect.w >= 48 && absRect.h >= 36)
                    this._spawnRegionPip(absRect);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _drawSelector(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            cr.setSourceRGBA(0.03, 0.04, 0.07, 0.36);
            cr.rectangle(0, 0, w, h);
            cr.fill();

            const r = this._selRect;
            if (r && r.w > 2 && r.h > 2) {
                cr.setOperator(Cairo.Operator.CLEAR);
                cr.rectangle(r.x, r.y, r.w, r.h);
                cr.fill();
                cr.setOperator(Cairo.Operator.OVER);
                cr.setSourceRGBA(0.39, 0.82, 1.0, 0.95);
                cr.setLineWidth(2);
                cr.rectangle(r.x + 1, r.y + 1, Math.max(1, r.w - 2), Math.max(1, r.h - 2));
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    _cancelRegionSelect() {
        try { global.display.set_cursor?.(Meta.Cursor.DEFAULT); } catch (_e) {}
        if (this._selCapId && this._selOverlay) {
            try { this._selOverlay.disconnect(this._selCapId); } catch (_e) {}
            this._selCapId = 0;
        }
        if (this._selGrab) {
            try { Main.popModal(this._selGrab); } catch (_e) {}
            this._selGrab = null;
        }
        if (this._selOverlay) {
            try { Main.layoutManager.removeChrome(this._selOverlay); } catch (_e) {}
            try { this._selOverlay.destroy(); } catch (_e) {}
            this._selOverlay = null;
        }
        this._selCanvas = null;
        this._selStart = null;
        this._selRect = null;
        this._selMon = null;
    }

    _findWindowAt(cx, cy) {
        const activeWs = global.workspace_manager.get_active_workspace();
        const raw = global.get_window_actors()
            .map(a => a?.meta_window)
            .filter(w => w && !w.minimized && !w.is_skip_taskbar?.() &&
                (w.is_on_all_workspaces?.() || w.get_workspace?.() === activeWs));
        const ordered = global.display.sort_windows_by_stacking(raw).reverse();
        for (const w of ordered) {
            const fr = w.get_frame_rect();
            if (cx >= fr.x && cx <= fr.x + fr.width && cy >= fr.y && cy <= fr.y + fr.height)
                return w;
        }
        return null;
    }

    _spawnRegionPip(absRect) {
        const cx = absRect.x + absRect.w / 2;
        const cy = absRect.y + absRect.h / 2;
        const win = this._findWindowAt(cx, cy);
        const comp = win?.get_compositor_private?.();
        if (!win || !comp) {
            Main.notify('PiP ao vivo', 'Nenhuma janela visível encontrada sob a área selecionada.');
            return;
        }

        // Calcula offset real do compositor actor (inclui sombras client-side quando houver)
        const cropX = Math.max(0, Math.round(absRect.x - comp.x));
        const cropY = Math.max(0, Math.round(absRect.y - comp.y));
        const cropW = Math.min(Math.max(48, absRect.w), Math.max(48, Math.round(comp.width - cropX)));
        const cropH = Math.min(Math.max(36, absRect.h), Math.max(36, Math.round(comp.height - cropY)));

        let zoom = 1.0;
        let ghost = false;
        const owner = {};

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-pip-card',
            reactive: true,
        });

        // Mini cabeçalho Control Center Glass
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-pip-hdr'});
        const title = new St.Label({
            text: win.get_title() || 'PiP ao vivo',
            style_class: 'sd-pip-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        hdr.add_child(title);

        const mkBtn = (ico, name, fn) => {
            const b = new St.Button({
                style_class: 'button sd-pip-btn',
                can_focus: false,
                accessible_name: name,
                child: new St.Icon({icon_name: ico, icon_size: 12}),
            });
            b.connect('clicked', fn);
            return b;
        };

        hdr.add_child(mkBtn('focus-windows-symbolic', 'Ir para a janela original', () => {
            try {
                win.get_workspace?.()?.activate(global.get_current_time());
                Main.activateWindow(win);
            } catch (_e) {}
        }));
        hdr.add_child(mkBtn('weather-fog-symbolic', 'Alternar transparência', () => {
            ghost = !ghost;
            card.opacity = ghost ? 165 : 255;
        }));
        const closePip = () => {
            if (!this._pips.has(pipObj)) return;
            this._pips.delete(pipObj);
            try { win.disconnectObject(owner); } catch (_e) {}
            try { comp.disconnectObject(owner); } catch (_e) {}
            if (pipObj.dragCapId) {
                try { global.stage.disconnect(pipObj.dragCapId); } catch (_e) {}
                pipObj.dragCapId = 0;
            }
            try { pipObj.blur?.destroy(); } catch (_e) {}
            try { Main.layoutManager.removeChrome(card); } catch (_e) {}
            try { card.destroy(); } catch (_e) {}
        };
        hdr.add_child(mkBtn('window-close-symbolic', 'Fechar PiP', closePip));
        card.add_child(hdr);

        // Viewport recortado com Clutter.Clone ao vivo
        const viewport = new St.Widget({
            style_class: 'sd-pip-viewport',
            clip_to_allocation: true,
        });
        const clone = new Clutter.Clone({source: comp});
        viewport.add_child(clone);
        card.add_child(viewport);

        const applyZoom = () => {
            const vw = Math.max(120, Math.round(cropW * zoom));
            const vh = Math.max(72, Math.round(cropH * zoom));
            viewport.set_size(vw, vh);
            clone.set_position(Math.round(-cropX * zoom), Math.round(-cropY * zoom));
            clone.set_size(Math.max(1, Math.round(comp.width * zoom)), Math.max(1, Math.round(comp.height * zoom)));
        };
        applyZoom();

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        const mon = this._activeMonitor();
        const initX = mon ? Math.min(mon.x + mon.width - cropW - 24, Math.max(mon.x + 16, absRect.x)) : absRect.x;
        const initY = mon ? Math.min(mon.y + mon.height - cropH - 56, Math.max(mon.y + 42, absRect.y)) : absRect.y;
        card.set_position(initX, initY);

        let blur = null;
        try {
            blur = new RoundedBlur(card, 16, {blurRadius: 22, brightness: 0.88});
        } catch (_e) {}
        const syncBlur = () => {
            if (!card.get_stage()) return;
            const [bx, by] = card.get_position();
            const [bw, bh] = card.get_size();
            if (bw > 0 && bh > 0) blur?.layout(bx, by, bw, bh);
        };
        card.connect('notify::allocation', syncBlur);
        card.connect('notify::position', syncBlur);

        const pipObj = {card, blur, close: closePip, dragCapId: 0};
        this._pips.add(pipObj);

        // Arraste fluido + zoom no scroll do mouse
        let dragOff = null;
        card.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            const [mx, my] = ev.get_coords();
            const [cx0, cy0] = card.get_position();
            dragOff = {dx: mx - cx0, dy: my - cy0};
            if (!pipObj.dragCapId) {
                pipObj.dragCapId = global.stage.connect('captured-event', (_s, sev) => {
                    const st = sev.type();
                    if (st === Clutter.EventType.MOTION && dragOff) {
                        const [nx, ny] = sev.get_coords();
                        card.set_position(Math.round(nx - dragOff.dx), Math.round(ny - dragOff.dy));
                        syncBlur();
                        return Clutter.EVENT_STOP;
                    }
                    if (st === Clutter.EventType.BUTTON_RELEASE) {
                        dragOff = null;
                        if (pipObj.dragCapId) {
                            try { global.stage.disconnect(pipObj.dragCapId); } catch (_e) {}
                            pipObj.dragCapId = 0;
                        }
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
            }
            return Clutter.EVENT_STOP;
        });

        card.connect('scroll-event', (_a, ev) => {
            const dir = ev.get_scroll_direction();
            let d = 0;
            if (dir === Clutter.ScrollDirection.UP) d = 0.08;
            else if (dir === Clutter.ScrollDirection.DOWN) d = -0.08;
            else if (dir === Clutter.ScrollDirection.SMOOTH) d = -ev.get_scroll_delta()[1] * 0.04;
            if (!d) return Clutter.EVENT_PROPAGATE;
            zoom = Math.max(0.45, Math.min(2.0, zoom + d));
            applyZoom();
            syncBlur();
            return Clutter.EVENT_STOP;
        });

        win.connectObject(
            'unmanaged', closePip,
            'size-changed', () => { applyZoom(); syncBlur(); },
            owner
        );
        comp.connectObject('destroy', closePip, owner);
    }

    setLocked(locked) {
        this._locked = locked;
        if (locked)
            this._cancelRegionSelect();
        this._syncAllBorders();
        for (const p of this._pips) {
            try { p.card.visible = !locked; } catch (_e) {}
            try { if (p.blur?._root) p.blur._root.visible = !locked; } catch (_e) {}
        }
    }

    destroy() {
        this._destroyed = true;
        this._unbindKeys();
        this._cancelRegionSelect();
        for (const p of [...this._pips])
            p.close();
        this._pips.clear();
        for (const win of [...this._pinned.keys()]) {
            try { win.unmake_above(); } catch (_e) {}
            this._untrackPinned(win);
        }
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
