// Applet Ultrawide 21:9: layouts rápidos para monitores ultrawide (3 colunas, foco central 20/60/20,
// principal + pilha, centralizar 70%) e Modo Foco / Cinema (escurece tudo fora da janela em foco).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {switchRow} from './rows.js';

export const ULTRAWIDE_ICON = new Gio.FileIcon({
    file: Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('icons').get_child('ultrawide-symbolic.svg'),
});

export function hasUltrawideMonitor() {
    return Main.layoutManager.monitors.some(
        m => m.height > 0 && (m.width / m.height) >= 2.0
    );
}

function drawRoundedRect(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * Desenha uma miniatura 21:9 em Cairo com os blocos proporcionais ao layout.
 * Cada zona tem {x, y, w, h, role: 'primary' | 'secondary' | 'empty'}.
 */
function makeLayoutPreview(zones, width, height) {
    const area = new St.DrawingArea({
        width,
        height,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    area.connect('repaint', a => {
        const cr = a.get_context();
        const [aw, ah] = a.get_surface_size();
        const pad = 2.5;
        const innerW = aw - pad * 2;
        const innerH = ah - pad * 2;

        // moldura da tela 21:9
        drawRoundedRect(cr, 0.75, 0.75, aw - 1.5, ah - 1.5, 5);
        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.setLineWidth(1);
        cr.stroke();

        // blocos proporcionais internos
        const gap = 2;
        for (const z of zones) {
            const zx = pad + z.x * innerW + gap / 2;
            const zy = pad + z.y * innerH + gap / 2;
            const zw = Math.max(2, z.w * innerW - gap);
            const zh = Math.max(2, z.h * innerH - gap);

            drawRoundedRect(cr, zx, zy, zw, zh, 2.5);
            if (z.role === 'primary') {
                cr.setSourceRGBA(0.47, 0.68, 0.93, 0.78);
                cr.fillPreserve();
                cr.setSourceRGBA(0.72, 0.86, 1.0, 0.95);
                cr.setLineWidth(1);
                cr.stroke();
            } else if (z.role === 'secondary') {
                cr.setSourceRGBA(1, 1, 1, 0.24);
                cr.fillPreserve();
                cr.setSourceRGBA(1, 1, 1, 0.42);
                cr.setLineWidth(0.9);
                cr.stroke();
            } else {
                cr.setSourceRGBA(1, 1, 1, 0.05);
                cr.fillPreserve();
                cr.setSourceRGBA(1, 1, 1, 0.12);
                cr.setLineWidth(0.75);
                cr.stroke();
            }
        }
        cr.$dispose();
    });
    return area;
}

const GAP = 0;
const EDGE_TOL = 18;
const MIN_TILE_SIZE = 160;

const RESIZE_E_OPS = new Set([
    Meta.GrabOp.RESIZING_E, Meta.GrabOp.RESIZING_NE, Meta.GrabOp.RESIZING_SE,
    Meta.GrabOp.KEYBOARD_RESIZING_E, Meta.GrabOp.KEYBOARD_RESIZING_NE, Meta.GrabOp.KEYBOARD_RESIZING_SE,
]);
const RESIZE_W_OPS = new Set([
    Meta.GrabOp.RESIZING_W, Meta.GrabOp.RESIZING_NW, Meta.GrabOp.RESIZING_SW,
    Meta.GrabOp.KEYBOARD_RESIZING_W, Meta.GrabOp.KEYBOARD_RESIZING_NW, Meta.GrabOp.KEYBOARD_RESIZING_SW,
]);
const RESIZE_S_OPS = new Set([
    Meta.GrabOp.RESIZING_S, Meta.GrabOp.RESIZING_SE, Meta.GrabOp.RESIZING_SW,
    Meta.GrabOp.KEYBOARD_RESIZING_S, Meta.GrabOp.KEYBOARD_RESIZING_SE, Meta.GrabOp.KEYBOARD_RESIZING_SW,
]);
const RESIZE_N_OPS = new Set([
    Meta.GrabOp.RESIZING_N, Meta.GrabOp.RESIZING_NE, Meta.GrabOp.RESIZING_NW,
    Meta.GrabOp.KEYBOARD_RESIZING_N, Meta.GrabOp.KEYBOARD_RESIZING_NE, Meta.GrabOp.KEYBOARD_RESIZING_NW,
]);
const MOVE_OPS = new Set([
    Meta.GrabOp.MOVING, Meta.GrabOp.MOVING_UNCONSTRAINED, Meta.GrabOp.KEYBOARD_MOVING,
]);

function isNormalWindow(w) {
    return w &&
        !w.is_skip_taskbar() &&
        !w.minimized &&
        w.showing_on_its_workspace() &&
        w.get_window_type() === Meta.WindowType.NORMAL;
}

function isWindowMaximized(win) {
    return Boolean(
        win.is_maximized?.() ||
        win.maximized_horizontally ||
        win.maximized_vertically ||
        win.get_maximize_flags?.() ||
        win.get_maximized?.()
    );
}

function unmaximizeWindow(win) {
    if (typeof win.unmaximize === 'function') {
        if (win.unmaximize.length === 0)
            win.unmaximize();
        else
            win.unmaximize(Meta.MaximizeFlags.BOTH);
    }
    if ((win.maximized_horizontally || win.maximized_vertically) && win.set_unmaximize_flags)
        win.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
}

function rectMatches(win, rx, ry, rw, rh, tol = 12) {
    const r = win.get_frame_rect();
    return Math.abs(r.x - rx) <= tol &&
        Math.abs(r.y - ry) <= tol &&
        Math.abs(r.width - rw) <= tol &&
        Math.abs(r.height - rh) <= tol;
}

/** Sobreposição escura translúcida em 4 faixas ao redor da janela em foco (efeito spotlight/cinema). */
class FocusCurtain {
    constructor() {
        this._active = false;
        this._panels = [];
        this._win = null;
        this._updateId = 0;
    }

    get active() {
        return this._active;
    }

    setActive(on) {
        if (!on) {
            this._active = false;
            this._clear();
            return;
        }
        if (this._active)
            return;
        this._active = true;
        for (let i = 0; i < 4; i++) {
            const p = new St.Widget({
                style_class: 'meny-cinema-curtain',
                reactive: false,
                visible: false,
            });
            p._menyCinemaCurtain = true;
            Main.uiGroup.add_child(p);
            this._panels.push(p);
        }
        global.display.connectObject('notify::focus-window', () => this._watchFocus(), this);
        Main.overview.connectObject(
            'showing', () => this._hidePanels(),
            'hidden', () => this._schedule(),
            this);
        this._watchFocus();
    }

    _watchFocus() {
        this._win?.disconnectObject(this);
        this._win = global.display.get_focus_window();
        if (this._win && isNormalWindow(this._win)) {
            this._win.connectObject(
                'position-changed', () => this._schedule(),
                'size-changed', () => this._schedule(),
                'unmanaged', () => this._watchFocus(),
                this);
        }
        this._schedule();
    }

    _schedule() {
        if (this._updateId)
            return;
        this._updateId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._updateId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hidePanels() {
        for (const p of this._panels)
            p.visible = false;
    }

    _sync() {
        if (!this._active || Main.overview.visible) {
            this._hidePanels();
            return;
        }
        const win = this._win;
        if (!win || !isNormalWindow(win) || win.is_fullscreen?.()) {
            this._hidePanels();
            return;
        }
        const monIdx = win.get_monitor();
        const mon = Main.layoutManager.monitors[monIdx] ?? Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const r = win.get_frame_rect();
        // garante que o topo não cubra a barra do GNOME
        const topStart = mon.y + (monIdx === Main.layoutManager.primaryIndex ? Main.panel.height : 0);
        const mx2 = mon.x + mon.width;
        const my2 = mon.y + mon.height;

        const rx1 = Math.max(mon.x, Math.min(r.x, mx2));
        const ry1 = Math.max(topStart, Math.min(r.y, my2));
        const rx2 = Math.max(rx1, Math.min(r.x + r.width, mx2));
        const ry2 = Math.max(ry1, Math.min(r.y + r.height, my2));

        const rects = [
            [mon.x, topStart, mon.width, Math.max(0, ry1 - topStart)],          // topo
            [mon.x, ry2, mon.width, Math.max(0, my2 - ry2)],                    // baixo
            [mon.x, ry1, Math.max(0, rx1 - mon.x), Math.max(0, ry2 - ry1)],     // esquerda
            [rx2, ry1, Math.max(0, mx2 - rx2), Math.max(0, ry2 - ry1)],         // direita
        ];
        // posiciona logo abaixo da janela em foco, acima das outras janelas
        const winActor = win.get_compositor_private();
        const topLayer = Main.uiGroup;
        this._panels.forEach((p, i) => {
            const [x, y, w, h] = rects[i];
            p.visible = w > 1 && h > 1;
            if (!p.visible)
                return;
            p.set_position(x, y);
            p.set_size(w, h);
            if (winActor && winActor.get_parent() === global.window_group) {
                if (p.get_parent() !== global.window_group) {
                    p.get_parent()?.remove_child(p);
                    global.window_group.insert_child_below(p, winActor);
                } else {
                    global.window_group.set_child_below_sibling(p, winActor);
                }
            } else if (p.get_parent() !== topLayer) {
                p.get_parent()?.remove_child(p);
                topLayer.add_child(p);
            }
        });
    }

    _clear() {
        if (this._updateId) {
            GLib.source_remove(this._updateId);
            this._updateId = 0;
        }
        for (const p of this._panels) {
            try {
                p.visible = false;
                p.get_parent()?.remove_child(p);
                p.destroy();
            } catch (_e) { /* já destruído */ }
        }
        this._panels = [];
        // varredura defensiva caso algum painel tenha ficado órfão
        for (const container of [Main.uiGroup, global.window_group]) {
            if (!container)
                continue;
            for (const c of container.get_children()) {
                if (c._menyCinemaCurtain) {
                    try {
                        c.visible = false;
                        container.remove_child(c);
                        c.destroy();
                    } catch (_e) { /* ok */ }
                }
            }
        }
        try { this._win?.disconnectObject(this); } catch (_e) { /* janela fechou */ }
        this._win = null;
        try { global.display.disconnectObject(this); } catch (_e) { /* ok */ }
        try { Main.overview.disconnectObject(this); } catch (_e) { /* ok */ }
        global.stage?.queue_redraw();
    }

    destroy() {
        this._active = false;
        this._clear();
    }
}

/**
 * Mantém o vínculo entre janelas divididas: ao redimensionar a borda compartilhada
 * de uma janela, as vizinhas encostadas se adaptam automaticamente juntas.
 */
class TileLinker {
    constructor() {
        this._tiled = new Set();
        this._grab = null;
        this._moveTrack = null;
        this._idleId = 0;

        global.display.connectObject(
            'grab-op-begin', (_d, win, op) => this._onGrabBegin(win, op),
            'grab-op-end', (_d, win, op) => this._onGrabEnd(win, op),
            this);
    }

    track(win) {
        if (!win || this._tiled.has(win))
            return;
        this._tiled.add(win);
        win.connectObject('unmanaged', () => this.untrack(win), this);
    }

    untrack(win) {
        if (!win)
            return;
        this._tiled.delete(win);
        try { win.disconnectObject(this); } catch (_e) { /* janela fechou */ }
        if (this._grab?.win === win)
            this._endGrab();
    }

    _onGrabBegin(win, op) {
        this._endGrab();
        this._moveTrack = null;
        if (!win || !this._tiled.has(win))
            return;

        if (MOVE_OPS.has(op)) {
            const r = win.get_frame_rect();
            this._moveTrack = {win, x: r.x, y: r.y};
            return;
        }

        const dragE = RESIZE_E_OPS.has(op);
        const dragW = RESIZE_W_OPS.has(op);
        const dragS = RESIZE_S_OPS.has(op);
        const dragN = RESIZE_N_OPS.has(op);
        if (!dragE && !dragW && !dragS && !dragN)
            return;

        const srcRect = win.get_frame_rect();
        const mon = win.get_monitor();
        const ws = win.get_workspace();
        const neighbors = [];

        for (const other of this._tiled) {
            if (other === win || !isNormalWindow(other))
                continue;
            if (other.get_monitor() !== mon || other.get_workspace() !== ws)
                continue;
            if (isWindowMaximized(other) || other.is_fullscreen?.())
                continue;

            const r = other.get_frame_rect();
            const vOverlap = Math.min(r.y + r.height, srcRect.y + srcRect.height) - Math.max(r.y, srcRect.y);
            const hOverlap = Math.min(r.x + r.width, srcRect.x + srcRect.width) - Math.max(r.x, srcRect.x);

            const link = {
                win: other,
                start: {x: r.x, y: r.y, width: r.width, height: r.height},
                edge: null,
                vEdge: null,
            };

            if (vOverlap > 20) {
                if (dragE && Math.abs(r.x - (srcRect.x + srcRect.width)) <= EDGE_TOL)
                    link.edge = 'right';
                else if (dragW && Math.abs((r.x + r.width) - srcRect.x) <= EDGE_TOL)
                    link.edge = 'left';
            }
            if (hOverlap > 20) {
                if (dragS && Math.abs(r.y - (srcRect.y + srcRect.height)) <= EDGE_TOL)
                    link.vEdge = 'bottom';
                else if (dragN && Math.abs((r.y + r.height) - srcRect.y) <= EDGE_TOL)
                    link.vEdge = 'top';
            }

            if (link.edge || link.vEdge)
                neighbors.push(link);
        }

        if (!neighbors.length)
            return;

        this._grab = {win, neighbors};
        win.connectObject(
            'size-changed', () => this._scheduleSync(),
            'position-changed', () => this._scheduleSync(),
            this._grab);
    }

    _scheduleSync() {
        if (!this._grab || this._idleId)
            return;
        this._idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._idleId = 0;
            this._applySync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _applySync() {
        const g = this._grab;
        if (!g || !g.win.get_compositor_private?.())
            return;
        const cur = g.win.get_frame_rect();

        for (const n of g.neighbors) {
            if (!n.win.get_compositor_private?.())
                continue;
            let nx = n.start.x;
            let ny = n.start.y;
            let nw = n.start.width;
            let nh = n.start.height;

            if (n.edge === 'right') {
                const newLeft = cur.x + cur.width;
                const fixedRight = n.start.x + n.start.width;
                nw = Math.max(MIN_TILE_SIZE, fixedRight - newLeft);
                nx = fixedRight - nw;
            } else if (n.edge === 'left') {
                const newRight = cur.x;
                nw = Math.max(MIN_TILE_SIZE, newRight - n.start.x);
            }

            if (n.vEdge === 'bottom') {
                const newTop = cur.y + cur.height;
                const fixedBottom = n.start.y + n.start.height;
                nh = Math.max(MIN_TILE_SIZE, fixedBottom - newTop);
                ny = fixedBottom - nh;
            } else if (n.vEdge === 'top') {
                const newBottom = cur.y;
                nh = Math.max(MIN_TILE_SIZE, newBottom - n.start.y);
            }

            try {
                n.win.move_resize_frame(false, Math.round(nx), Math.round(ny), Math.round(nw), Math.round(nh));
            } catch (_e) { /* janela fechou */ }
        }
    }

    _onGrabEnd(win, _op) {
        if (this._moveTrack && this._moveTrack.win === win) {
            try {
                const r = win.get_frame_rect();
                if (Math.abs(r.x - this._moveTrack.x) > 24 || Math.abs(r.y - this._moveTrack.y) > 24)
                    this.untrack(win);
            } catch (_e) { /* ok */ }
            this._moveTrack = null;
        }
        if (this._grab && this._grab.win === win) {
            this._applySync();
            this._endGrab();
        }
    }

    _endGrab() {
        if (this._idleId) {
            GLib.source_remove(this._idleId);
            this._idleId = 0;
        }
        if (this._grab) {
            try { this._grab.win?.disconnectObject(this._grab); } catch (_e) { /* ok */ }
            this._grab = null;
        }
    }

    destroy() {
        this._endGrab();
        this._moveTrack = null;
        try { global.display.disconnectObject(this); } catch (_e) { /* ok */ }
        for (const w of this._tiled) {
            try { w.disconnectObject(this); } catch (_e) { /* ok */ }
        }
        this._tiled.clear();
    }
}

/**
 * Seção embutível Ultrawide 21:9 (usada dentro do applet Monitores quando um monitor >= 2:1 está conectado).
 */
export class UltrawideSection {
    constructor({onClose, onCinemaChanged} = {}) {
        this._onClose = onClose ?? (() => {});
        this._onCinemaChanged = onCinemaChanged ?? (() => {});
        this._curtain = new FocusCurtain();
        this._linker = new TileLinker();
        this._winTimers = new Map();
        this._destroyed = false;

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
        });

        // 1) Janela atual — blocos visuais proporcionais para 34"
        this.actor.add_child(new St.Label({text: 'Ultrawide · Janela atual', style_class: 'agenda-day'}));
        const r1 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r1.add_child(this._zoneBtn('1/3 Esq.', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this.placeFocused(0, 1 / 3)));
        r1.add_child(this._zoneBtn('1/3 Meio', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this.placeFocused(1 / 3, 1 / 3)));
        r1.add_child(this._zoneBtn('1/3 Dir.', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'primary'},
        ], () => this.placeFocused(2 / 3, 1 / 3)));
        this.actor.add_child(r1);

        const r2 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r2.add_child(this._zoneBtn('1/2 Esq.', [
            {x: 0, y: 0, w: 0.5, h: 1, role: 'primary'},
            {x: 0.5, y: 0, w: 0.5, h: 1, role: 'empty'},
        ], () => this.placeFocused(0, 0.50)));
        r2.add_child(this._zoneBtn('70% Centro', [
            {x: 0, y: 0, w: 0.15, h: 1, role: 'empty'},
            {x: 0.15, y: 0, w: 0.70, h: 1, role: 'primary'},
            {x: 0.85, y: 0, w: 0.15, h: 1, role: 'empty'},
        ], () => this.placeFocused(0.15, 0.70)));
        r2.add_child(this._zoneBtn('1/2 Dir.', [
            {x: 0, y: 0, w: 0.5, h: 1, role: 'empty'},
            {x: 0.5, y: 0, w: 0.5, h: 1, role: 'primary'},
        ], () => this.placeFocused(0.50, 0.50)));
        this.actor.add_child(r2);

        const r3 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r3.add_child(this._zoneBtn('2/3 Esquerda', [
            {x: 0, y: 0, w: 2 / 3, h: 1, role: 'primary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this.placeFocused(0, 2 / 3), 94, 30));
        r3.add_child(this._zoneBtn('2/3 Direita', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 2 / 3, h: 1, role: 'primary'},
        ], () => this.placeFocused(1 / 3, 2 / 3), 94, 30));
        this.actor.add_child(r3);

        // 2) Organizar várias janelas em 1 clique — cartões visuais lado a lado
        this.actor.add_child(new St.Label({text: 'Organizar janelas abertas', style_class: 'agenda-day'}));
        const multi = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        multi.add_child(this._multiBtn('3 Colunas', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'secondary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'secondary'},
        ], () => this.tileMulti('thirds')));
        multi.add_child(this._multiBtn('Foco Central', [
            {x: 0, y: 0, w: 0.22, h: 1, role: 'secondary'},
            {x: 0.22, y: 0, w: 0.56, h: 1, role: 'primary'},
            {x: 0.78, y: 0, w: 0.22, h: 1, role: 'secondary'},
        ], () => this.tileMulti('center')));
        multi.add_child(this._multiBtn('Pilha', [
            {x: 0, y: 0, w: 0.65, h: 1, role: 'primary'},
            {x: 0.65, y: 0, w: 0.35, h: 0.5, role: 'secondary'},
            {x: 0.65, y: 0.5, w: 0.35, h: 0.5, role: 'secondary'},
        ], () => this.tileMulti('stack')));
        this.actor.add_child(multi);

        // 3) Modo Foco / Cinema
        this._cinemaRow = switchRow('Modo Foco (Cinema)', on => this.setCinema(on),
            'Escurece fora da janela em foco');
        const cinemaSwitchBtn = this._cinemaRow.actor.get_last_child();
        this._cinemaRow.actor.reactive = true;
        this._cinemaRow.actor.connect('button-release-event', (_a, event) => {
            const src = event.get_source();
            if (src === cinemaSwitchBtn || cinemaSwitchBtn?.contains(src))
                return Clutter.EVENT_PROPAGATE;
            this.setCinema(!this._curtain.active);
            return Clutter.EVENT_STOP;
        });
        this.actor.add_child(this._cinemaRow.actor);
    }

    get curtain() {
        return this._curtain;
    }

    syncState() {
        this._cinemaRow?.set(this._curtain.active);
    }

    _zoneBtn(label, zones, cb, pw = 70, ph = 28) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'uw-tile-box',
        });
        box.add_child(makeLayoutPreview(zones, pw, ph));
        box.add_child(new St.Label({
            text: label,
            style_class: 'uw-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const b = new St.Button({
            style_class: 'button uw-tile-btn',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        b.connect('clicked', () => {
            this._onClose();
            cb();
        });
        return b;
    }

    _multiBtn(title, zones, cb) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'uw-tile-box',
        });
        box.add_child(makeLayoutPreview(zones, 74, 32));
        box.add_child(new St.Label({
            text: title,
            style_class: 'uw-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const b = new St.Button({
            style_class: 'button uw-multi-btn',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        b.connect('clicked', () => {
            this._onClose();
            cb();
        });
        return b;
    }

    setCinema(on) {
        this._curtain.setActive(on);
        this._cinemaRow.set(on);
        this._onCinemaChanged(on);
    }

    _workAreaFor(win) {
        const idx = win ? win.get_monitor() : Main.layoutManager.primaryIndex;
        return {idx, wa: Main.layoutManager.getWorkAreaForMonitor(idx)};
    }

    _cancelWinTimers(win) {
        const ids = this._winTimers?.get(win);
        if (!ids)
            return;
        for (const id of ids)
            GLib.source_remove(id);
        this._winTimers.delete(win);
    }

    _scheduleForWin(win, delayMs, fn) {
        if (!this._winTimers)
            return;
        let ids = this._winTimers.get(win);
        if (!ids) {
            ids = new Set();
            this._winTimers.set(win, ids);
        }
        const run = () => {
            ids.delete(id);
            if (!ids.size)
                this._winTimers?.delete(win);
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            fn();
            return GLib.SOURCE_REMOVE;
        };
        const id = delayMs === 0
            ? GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, run)
            : GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, run);
        ids.add(id);
    }

    _placeWindow(win, x, y, w, h) {
        if (!win)
            return;
        this._cancelWinTimers(win);
        const rx = Math.round(x);
        const ry = Math.round(y);
        const rw = Math.round(w);
        const rh = Math.round(h);

        const apply = (force = false) => {
            try {
                if (!win.get_compositor_private?.())
                    return;
                if (win.is_fullscreen?.())
                    win.unmake_fullscreen();
                if (isWindowMaximized(win))
                    unmaximizeWindow(win);
                if (force || !rectMatches(win, rx, ry, rw, rh))
                    win.move_resize_frame(true, rx, ry, rw, rh);
                win.raise();
            } catch (e) {
                console.error(`[meny] ultrawide layout: ${e.message}`);
            }
        };

        try {
            const wasFull = Boolean(win.is_fullscreen?.());
            const wasMax = isWindowMaximized(win);
            if (wasFull)
                win.unmake_fullscreen();
            if (wasMax)
                unmaximizeWindow(win);

            if (wasMax || wasFull) {
                this._scheduleForWin(win, 0, () => apply(true));
                this._scheduleForWin(win, 120, () => apply(false));
                this._scheduleForWin(win, 280, () => apply(false));
            } else {
                apply(true);
                this._scheduleForWin(win, 100, () => apply(false));
            }
        } catch (e) {
            console.error(`[meny] ultrawide layout: ${e.message}`);
        }
    }

    _activeNormalWindow() {
        const focused = global.display.get_focus_window();
        if (focused && isNormalWindow(focused))
            return focused;
        const ws = global.workspace_manager.get_active_workspace();
        const wins = global.display.sort_windows_by_stacking(
            ws.list_windows().filter(w => isNormalWindow(w))
        ).reverse();
        return wins[0] ?? null;
    }

    placeFocused(fracX, fracW) {
        const win = this._activeNormalWindow();
        if (!win)
            return;
        const {wa} = this._workAreaFor(win);
        const x1 = wa.x + Math.round(wa.width * fracX) + GAP;
        const x2 = wa.x + Math.round(wa.width * (fracX + fracW)) - GAP;
        const y = wa.y + GAP;
        const h = wa.height - GAP * 2;
        this._placeWindow(win, x1, y, x2 - x1, h);
        this._linker.track(win);
    }

    tileMulti(preset) {
        const ws = global.workspace_manager.get_active_workspace();
        const focused = this._activeNormalWindow();
        const monIdx = focused ? focused.get_monitor() : Main.layoutManager.primaryIndex;
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);

        const wins = global.display.sort_windows_by_stacking(
            ws.list_windows().filter(w => isNormalWindow(w) && w.get_monitor() === monIdx)
        ).reverse();
        if (!wins.length)
            return;

        const g = GAP;
        const y = wa.y + g;
        const h = wa.height - g * 2;
        const place = (w, x, py, pw, ph) => {
            if (!w)
                return;
            this._placeWindow(w, x, py, pw, ph);
            this._linker.track(w);
        };

        if (preset === 'thirds') {
            const x0 = wa.x + g;
            const x1 = wa.x + Math.round(wa.width / 3);
            const x2 = wa.x + Math.round((wa.width * 2) / 3);
            const x3 = wa.x + wa.width - g;
            const bounds = [[x0, x1 - g], [x1, x2 - g], [x2, x3]];
            wins.slice(0, 3).forEach((w, i) => {
                const [bx1, bx2] = bounds[i];
                place(w, bx1, y, bx2 - bx1, h);
            });
        } else if (preset === 'center') {
            const sideW = Math.round((wa.width - g * 4) * 0.22);
            const midW = wa.width - g * 4 - sideW * 2;
            place(wins[0], wa.x + g + sideW + g, y, midW, h);
            place(wins[1], wa.x + g, y, sideW, h);
            place(wins[2], wa.x + g + sideW + g + midW + g, y, sideW, h);
        } else if (preset === 'stack') {
            const leftW = Math.round((wa.width - g * 3) * 0.65);
            const rightW = wa.width - g * 3 - leftW;
            const halfH = Math.round((h - g) / 2);
            place(wins[0], wa.x + g, y, leftW, h);
            place(wins[1], wa.x + g + leftW + g, y, rightW, wins[2] ? halfH : h);
            place(wins[2], wa.x + g + leftW + g, y + halfH + g, rightW, h - halfH - g);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._winTimers) {
            for (const ids of this._winTimers.values()) {
                for (const id of ids)
                    GLib.source_remove(id);
            }
            this._winTimers.clear();
            this._winTimers = null;
        }
        this._linker?.destroy();
        this._linker = null;
        this._curtain?.destroy();
        this._curtain = null;
    }
}

export const UltrawideApplet = GObject.registerClass(
class UltrawideApplet extends Applet {
    _init(_ctx) {
        super._init('ultrawide', 'Ultrawide 21:9');
        this._curtain = new FocusCurtain();
        this._linker = new TileLinker();
        this._winTimers = new Map();

        this._icon = new St.Icon({
            gicon: ULTRAWIDE_ICON,
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._icon);

        this._card = this.addWidget(new MenuCard({
            iconName: 'video-joined-displays-symbolic',
            title: 'Ultrawide 21:9',
            detail: 'Layouts de janela',
        }));
        this._card._icon.gicon = ULTRAWIDE_ICON;
        this.menu.box.add_style_class_name('meny-uw-menu');

        // 1) Janela atual — blocos visuais proporcionais para 34"
        this._content.add_child(new St.Label({text: 'Janela atual', style_class: 'agenda-day'}));
        const r1 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r1.add_child(this._zoneBtn('1/3 Esq.', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this._placeFocused(0, 1 / 3)));
        r1.add_child(this._zoneBtn('1/3 Meio', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this._placeFocused(1 / 3, 1 / 3)));
        r1.add_child(this._zoneBtn('1/3 Dir.', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'primary'},
        ], () => this._placeFocused(2 / 3, 1 / 3)));
        this._content.add_child(r1);

        const r2 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r2.add_child(this._zoneBtn('1/2 Esq.', [
            {x: 0, y: 0, w: 0.5, h: 1, role: 'primary'},
            {x: 0.5, y: 0, w: 0.5, h: 1, role: 'empty'},
        ], () => this._placeFocused(0, 0.50)));
        r2.add_child(this._zoneBtn('70% Centro', [
            {x: 0, y: 0, w: 0.15, h: 1, role: 'empty'},
            {x: 0.15, y: 0, w: 0.70, h: 1, role: 'primary'},
            {x: 0.85, y: 0, w: 0.15, h: 1, role: 'empty'},
        ], () => this._placeFocused(0.15, 0.70)));
        r2.add_child(this._zoneBtn('1/2 Dir.', [
            {x: 0, y: 0, w: 0.5, h: 1, role: 'empty'},
            {x: 0.5, y: 0, w: 0.5, h: 1, role: 'primary'},
        ], () => this._placeFocused(0.50, 0.50)));
        this._content.add_child(r2);

        const r3 = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        r3.add_child(this._zoneBtn('2/3 Esquerda', [
            {x: 0, y: 0, w: 2 / 3, h: 1, role: 'primary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'empty'},
        ], () => this._placeFocused(0, 2 / 3), 94, 30));
        r3.add_child(this._zoneBtn('2/3 Direita', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'empty'},
            {x: 1 / 3, y: 0, w: 2 / 3, h: 1, role: 'primary'},
        ], () => this._placeFocused(1 / 3, 2 / 3), 94, 30));
        this._content.add_child(r3);

        // 2) Organizar várias janelas em 1 clique — cartões visuais lado a lado
        this._content.add_child(new St.Label({text: 'Organizar janelas abertas', style_class: 'agenda-day'}));
        const multi = new St.BoxLayout({x_expand: true, style_class: 'uw-grid-row'});
        multi.add_child(this._multiBtn('3 Colunas', [
            {x: 0, y: 0, w: 1 / 3, h: 1, role: 'primary'},
            {x: 1 / 3, y: 0, w: 1 / 3, h: 1, role: 'secondary'},
            {x: 2 / 3, y: 0, w: 1 / 3, h: 1, role: 'secondary'},
        ], () => this._tileMulti('thirds')));
        multi.add_child(this._multiBtn('Foco Central', [
            {x: 0, y: 0, w: 0.22, h: 1, role: 'secondary'},
            {x: 0.22, y: 0, w: 0.56, h: 1, role: 'primary'},
            {x: 0.78, y: 0, w: 0.22, h: 1, role: 'secondary'},
        ], () => this._tileMulti('center')));
        multi.add_child(this._multiBtn('Pilha', [
            {x: 0, y: 0, w: 0.65, h: 1, role: 'primary'},
            {x: 0.65, y: 0, w: 0.35, h: 0.5, role: 'secondary'},
            {x: 0.65, y: 0.5, w: 0.35, h: 0.5, role: 'secondary'},
        ], () => this._tileMulti('stack')));
        this._content.add_child(multi);

        // 3) Modo Foco / Cinema
        this._cinemaRow = switchRow('Modo Foco (Cinema)', on => this._setCinema(on),
            'Escurece fora da janela em foco');
        const cinemaSwitchBtn = this._cinemaRow.actor.get_last_child();
        this._cinemaRow.actor.reactive = true;
        this._cinemaRow.actor.connect('button-release-event', (_a, event) => {
            const src = event.get_source();
            if (src === cinemaSwitchBtn || cinemaSwitchBtn?.contains(src))
                return Clutter.EVENT_PROPAGATE;
            this._setCinema(!this._curtain.active);
            return Clutter.EVENT_STOP;
        });
        this._content.add_child(this._cinemaRow.actor);

        // clique do meio alterna Modo Foco (Cinema)
        this.onStageEvent(event => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 2) {
                this._setCinema(!this._curtain.active);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Mostra o ícone na barra apenas quando houver um monitor ultrawide (proporção >= 2:1) conectado
        Main.layoutManager.connectObject('monitors-changed', () => this._syncVisibility(), this);
        this._syncVisibility();
    }

    _syncVisibility() {
        const hasUltrawide = Main.layoutManager.monitors.some(
            m => m.height > 0 && (m.width / m.height) >= 2.0
        );
        this.visible = hasUltrawide;
        if (!hasUltrawide && this.menu.isOpen)
            this.menu.close(false);
    }

    _zoneBtn(label, zones, cb, pw = 74, ph = 30) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'uw-tile-box',
        });
        box.add_child(makeLayoutPreview(zones, pw, ph));
        box.add_child(new St.Label({
            text: label,
            style_class: 'uw-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const b = new St.Button({
            style_class: 'button uw-tile-btn',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        b.connect('clicked', () => {
            this.menu.close(false);
            cb();
        });
        return b;
    }

    _multiBtn(title, zones, cb) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'uw-tile-box',
        });
        box.add_child(makeLayoutPreview(zones, 78, 34));
        box.add_child(new St.Label({
            text: title,
            style_class: 'uw-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const b = new St.Button({
            style_class: 'button uw-multi-btn',
            can_focus: true,
            x_expand: true,
            child: box,
        });
        b.connect('clicked', () => {
            this.menu.close(false);
            cb();
        });
        return b;
    }

    _setCinema(on) {
        this._curtain.setActive(on);
        this._cinemaRow.set(on);
        if (on)
            this._icon.add_style_class_name('vpndns-ok');
        else
            this._icon.remove_style_class_name('vpndns-ok');
        this._syncDetail();
    }

    _workAreaFor(win) {
        const idx = win ? win.get_monitor() : Main.layoutManager.primaryIndex;
        return {idx, wa: Main.layoutManager.getWorkAreaForMonitor(idx)};
    }

    _cancelWinTimers(win) {
        const ids = this._winTimers?.get(win);
        if (!ids)
            return;
        for (const id of ids)
            GLib.source_remove(id);
        this._winTimers.delete(win);
    }

    _scheduleForWin(win, delayMs, fn) {
        if (!this._winTimers)
            return;
        let ids = this._winTimers.get(win);
        if (!ids) {
            ids = new Set();
            this._winTimers.set(win, ids);
        }
        const run = () => {
            ids.delete(id);
            if (!ids.size)
                this._winTimers?.delete(win);
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            fn();
            return GLib.SOURCE_REMOVE;
        };
        const id = delayMs === 0
            ? GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, run)
            : GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, run);
        ids.add(id);
    }

    _placeWindow(win, x, y, w, h) {
        if (!win)
            return;
        this._cancelWinTimers(win);
        const rx = Math.round(x);
        const ry = Math.round(y);
        const rw = Math.round(w);
        const rh = Math.round(h);

        const apply = (force = false) => {
            try {
                if (!win.get_compositor_private?.())
                    return;
                if (win.is_fullscreen?.())
                    win.unmake_fullscreen();
                if (isWindowMaximized(win))
                    unmaximizeWindow(win);
                if (force || !rectMatches(win, rx, ry, rw, rh))
                    win.move_resize_frame(true, rx, ry, rw, rh);
                win.raise();
            } catch (e) {
                console.error(`[meny] ultrawide layout: ${e.message}`);
            }
        };

        try {
            const wasFull = Boolean(win.is_fullscreen?.());
            const wasMax = isWindowMaximized(win);
            if (wasFull)
                win.unmake_fullscreen();
            if (wasMax)
                unmaximizeWindow(win);

            if (wasMax || wasFull) {
                // Clientes Wayland (Firefox, Electron, GTK4) aplicam o unmaximize de forma assíncrona;
                // reaplica no próximo frame e valida após o commit do cliente para evitar voltar ao tamanho antigo.
                this._scheduleForWin(win, 0, () => apply(true));
                this._scheduleForWin(win, 120, () => apply(false));
                this._scheduleForWin(win, 280, () => apply(false));
            } else {
                apply(true);
                this._scheduleForWin(win, 100, () => apply(false));
            }
        } catch (e) {
            console.error(`[meny] ultrawide layout: ${e.message}`);
        }
    }

    _activeNormalWindow() {
        const focused = global.display.get_focus_window();
        if (focused && isNormalWindow(focused))
            return focused;
        const ws = global.workspace_manager.get_active_workspace();
        const wins = global.display.sort_windows_by_stacking(
            ws.list_windows().filter(w => isNormalWindow(w))
        ).reverse();
        return wins[0] ?? null;
    }

    _placeFocused(fracX, fracW) {
        const win = this._activeNormalWindow();
        if (!win)
            return;
        const {wa} = this._workAreaFor(win);
        const x1 = wa.x + Math.round(wa.width * fracX) + GAP;
        const x2 = wa.x + Math.round(wa.width * (fracX + fracW)) - GAP;
        const y = wa.y + GAP;
        const h = wa.height - GAP * 2;
        this._placeWindow(win, x1, y, x2 - x1, h);
        this._linker.track(win);
    }

    _tileMulti(preset) {
        const ws = global.workspace_manager.get_active_workspace();
        const focused = this._activeNormalWindow();
        const monIdx = focused ? focused.get_monitor() : Main.layoutManager.primaryIndex;
        const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);

        // ordena por uso recente (MRU) no monitor atual
        const wins = global.display.sort_windows_by_stacking(
            ws.list_windows().filter(w => isNormalWindow(w) && w.get_monitor() === monIdx)
        ).reverse();
        if (!wins.length)
            return;

        const g = GAP;
        const y = wa.y + g;
        const h = wa.height - g * 2;
        const place = (w, x, py, pw, ph) => {
            if (!w)
                return;
            this._placeWindow(w, x, py, pw, ph);
            this._linker.track(w);
        };

        if (preset === 'thirds') {
            const x0 = wa.x + g;
            const x1 = wa.x + Math.round(wa.width / 3);
            const x2 = wa.x + Math.round((wa.width * 2) / 3);
            const x3 = wa.x + wa.width - g;
            const bounds = [[x0, x1 - g], [x1, x2 - g], [x2, x3]];
            wins.slice(0, 3).forEach((w, i) => {
                const [bx1, bx2] = bounds[i];
                place(w, bx1, y, bx2 - bx1, h);
            });
        } else if (preset === 'center') {
            // [0] centro 56%, [1] esquerda 22%, [2] direita 22%
            const sideW = Math.round((wa.width - g * 4) * 0.22);
            const midW = wa.width - g * 4 - sideW * 2;
            place(wins[0], wa.x + g + sideW + g, y, midW, h);
            place(wins[1], wa.x + g, y, sideW, h);
            place(wins[2], wa.x + g + sideW + g + midW + g, y, sideW, h);
        } else if (preset === 'stack') {
            // [0] esquerda 65%, [1] topo direita 35%, [2] baixo direita 35%
            const leftW = Math.round((wa.width - g * 3) * 0.65);
            const rightW = wa.width - g * 3 - leftW;
            const halfH = Math.round((h - g) / 2);
            place(wins[0], wa.x + g, y, leftW, h);
            place(wins[1], wa.x + g + leftW + g, y, rightW, wins[2] ? halfH : h);
            place(wins[2], wa.x + g + leftW + g, y + halfH + g, rightW, h - halfH - g);
        }
    }

    _syncDetail() {
        const mon = Main.layoutManager.primaryMonitor;
        const res = mon ? `${mon.width}×${mon.height}` : '';
        this._card.setDetail(this._curtain.active ? `Modo Foco ativo · ${res}` : (res || 'Layouts de janela'));
    }

    onOpen() {
        this._syncDetail();
        this._cinemaRow.set(this._curtain.active);
    }

    destroy() {
        this._destroyed = true;
        Main.layoutManager.disconnectObject(this);
        if (this._winTimers) {
            for (const ids of this._winTimers.values()) {
                for (const id of ids)
                    GLib.source_remove(id);
            }
            this._winTimers.clear();
            this._winTimers = null;
        }
        this._linker?.destroy();
        this._linker = null;
        this._curtain?.destroy();
        this._curtain = null;
        super.destroy();
    }
});
