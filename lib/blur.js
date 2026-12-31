// Desfoque real atrás dos menus (estilo "GNOME com blur").
// Shell.BlurEffect não funciona direto no conteúdo do menu, então cada menu ganha um
// painel de apoio (um ator simples com o efeito) logo abaixo dele, que acompanha sua posição.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getHwProfile} from './hwProfile.js';

const SYNC_MS = 33;
const R = 18;      // raio dos cantos (igual ao CSS do estilo blur)
const BAND = 4;    // altura mínima de faixa em hardware dedicado

let _liquidGlassEnabled = true;
let _liquidGlassAccent = null; // [r, g, b] em 0..1 ou null (branco puro)
const _liveBlurs = new Set();

export function setLiquidGlassEnabled(on) {
    _liquidGlassEnabled = Boolean(on);
    for (const blur of [..._liveBlurs]) {
        try {
            blur._syncSheenEnabled();
        } catch (_e) {
            _liveBlurs.delete(blur);
        }
    }
}

export function setLiquidGlassAccent(rgb) {
    if (Array.isArray(rgb) && rgb.length === 3 && rgb.every(n => Number.isFinite(n)))
        _liquidGlassAccent = rgb.map(n => Math.max(0, Math.min(1, n)));
    else
        _liquidGlassAccent = null;
    for (const blur of [..._liveBlurs]) {
        try {
            blur._sheen?.queue_repaint();
        } catch (_e) {
            _liveBlurs.delete(blur);
        }
    }
}

export function getLiquidGlassAccent() {
    return _liquidGlassAccent;
}

// Shell.BlurEffect desfoca sempre um retângulo. Para cantos arredondados o fundo é feito de
// faixas adaptadas ao hardware: em GPUs integradas fracas / baixa VRAM / alta carga usa
// 1 único efeito (cortando ~85-90% de VRAM e shaders); em balanced/high usa 5 ou 7 faixas.
export class RoundedBlur {
    constructor(sibling, radius = R, opts = {}) {
        const hw = getHwProfile();
        this._r = radius;
        this._maxBands = Number.isInteger(opts.maxBands) ? Math.min(opts.maxBands, hw.blurMaxBands) : hw.blurMaxBands;
        const blurRadius = Math.max(10, Math.round((opts.blurRadius ?? 34) * hw.blurRadiusScale));
        const brightness = opts.brightness ?? 0.85;
        this._root = new St.Widget({
            reactive: false,
            clip_to_allocation: true,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._pieces = [];
        const bands = this._maxBands > 0
            ? Math.min(this._maxBands, Math.ceil(this._r / BAND))
            : 0;
        const n = 2 * bands + 1; // 1 (perfil low), 5 (balanced) ou 7 (high)
        for (let i = 0; i < n; i++) {
            const w = new St.Widget({
                style_class: 'meny-blur-backing',
                reactive: false,
                clip_to_allocation: true,
                visible: false,
            });
            w.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, radius: blurRadius, brightness}));
            this._root.add_child(w);
            this._pieces.push(w);
        }
        sibling.get_parent().insert_child_below(this._root, sibling);
        try { Shell.util_set_hidden_from_pick(this._root, true); } catch (_e) {}
        if (opts.bindOpacity !== false)
            sibling.bind_property('opacity', this._root, 'opacity', 0);
        this._sibling = sibling;
        this._radiusActor = opts.radiusActor ?? null;
        this._rEff = null;
        this._sheenAllowed = opts.sheen !== false;
        this._sheenOwner = {};
        this._ptrInside = false;
        this._ptrX = -1;
        this._ptrY = -1;
        this._lastPtrMs = 0;
        this._lastSheenW = -1;
        this._lastSheenH = -1;
        this._sheen = null;

        if (this._sheenAllowed) {
            this._sheen = new St.DrawingArea({
                reactive: false,
                can_focus: false,
                visible: false,
            });
            this._sheen.connect('repaint', area => this._drawSheen(area));
            // Inserido ACIMA do sibling para o brilho especular não ser abafado pelo fundo CSS do card
            const parent = sibling.get_parent();
            parent.insert_child_above(this._sheen, sibling);
            // Oculta do Clutter.PickMode.ALL para nunca interceptar DND (arrastar ícones para Dock/Pastas)
            try { Shell.util_set_hidden_from_pick(this._sheen, true); } catch (_e) {}
            if (opts.bindOpacity !== false)
                sibling.bind_property('opacity', this._sheen, 'opacity', 0);
            this._root.connectObject('notify::visible', () => this._syncSheenVisible(), this._sheenOwner);
            this._syncSheenVisible();

            if (sibling?.reactive) {
                sibling.connectObject(
                    'motion-event', (_a, ev) => {
                        if (!_liquidGlassEnabled || !this._sheen?.visible)
                            return Clutter.EVENT_PROPAGATE;
                        try {
                            const [sx, sy] = ev.get_coords();
                            const [rx, ry] = this._root.get_transformed_position();
                            const rw = this._root.width;
                            const rh = this._root.height;
                            const lx = sx - rx;
                            const ly = sy - ry;
                            const inside = lx >= 0 && lx < rw && ly >= 0 && ly < rh;
                            if (!inside) {
                                if (this._ptrInside) {
                                    this._ptrInside = false;
                                    this._ptrX = -1;
                                    this._ptrY = -1;
                                    this._sheen.queue_repaint();
                                }
                                return Clutter.EVENT_PROPAGATE;
                            }
                            const nowMs = GLib.get_monotonic_time() / 1000;
                            if (!this._ptrInside || (nowMs - this._lastPtrMs >= 16 && Math.hypot(lx - this._ptrX, ly - this._ptrY) >= 4)) {
                                this._ptrInside = true;
                                this._ptrX = lx;
                                this._ptrY = ly;
                                this._lastPtrMs = nowMs;
                                this._sheen.queue_repaint();
                            }
                        } catch (_e) {}
                        return Clutter.EVENT_PROPAGATE;
                    },
                    'leave-event', () => {
                        if (this._ptrInside) {
                            this._ptrInside = false;
                            this._ptrX = -1;
                            this._ptrY = -1;
                            this._sheen?.queue_repaint();
                        }
                        return Clutter.EVENT_PROPAGATE;
                    },
                    this._sheenOwner
                );
            }
        }
        _liveBlurs.add(this);
    }

    _syncSheenVisible() {
        if (!this._sheen)
            return;
        this._sheen.visible = Boolean(this._sheenAllowed && _liquidGlassEnabled && this._root?.visible);
    }

    _syncSheenEnabled() {
        if (!this._sheen)
            return;
        this._syncSheenVisible();
        if (!this._sheen.visible) {
            this._ptrInside = false;
            this._ptrX = -1;
            this._ptrY = -1;
        } else {
            this._sheen.queue_repaint();
        }
    }

    _drawSheen(area) {
        const cr = area.get_context();
        try {
            if (!this._sheenAllowed || !_liquidGlassEnabled)
                return;
            const [w, h] = area.get_surface_size();
            if (w < 4 || h < 4)
                return;
            const r = Math.min(this._rEff ?? this._r, Math.floor(Math.min(w, h) / 2));

            const roundPath = (x, y, rw, rh, rad) => {
                cr.newSubPath();
                cr.arc(x + rw - rad, y + rad, rad, -Math.PI / 2, 0);
                cr.arc(x + rw - rad, y + rh - rad, rad, 0, Math.PI / 2);
                cr.arc(x + rad, y + rh - rad, rad, Math.PI / 2, Math.PI);
                cr.arc(x + rad, y + rad, rad, Math.PI, 1.5 * Math.PI);
                cr.closePath();
            };

            // 1) Brilho especular de borda Liquid Glass (topo mais luminoso → base sutil,
            //    com leve reflexo da cor de acento do papel de parede quando ativo)
            const [ar, ag, ab] = _liquidGlassAccent ?? [1, 1, 1];
            const rr = 0.58 + 0.42 * ar;
            const rg = 0.58 + 0.42 * ag;
            const rb = 0.58 + 0.42 * ab;
            roundPath(0.75, 0.75, w - 1.5, h - 1.5, Math.max(1, r - 0.75));
            const rimGrad = new Cairo.LinearGradient(0, 0, 0, h);
            rimGrad.addColorStopRGBA(0, rr, rg, rb, 0.26);
            rimGrad.addColorStopRGBA(0.35, rr, rg, rb, 0.08);
            rimGrad.addColorStopRGBA(1, rr, rg, rb, 0.025);
            cr.setSource(rimGrad);
            cr.setLineWidth(1.0);
            cr.stroke();

            // 2) Reflexo radial suave acompanhando o cursor (limitado à caixa ptr ± rad: 3–10× mais rápido)
            if (this._ptrInside && this._ptrX >= 0 && this._ptrY >= 0) {
                let reduced = false;
                try {
                    const st = St.Settings.get();
                    reduced = !st.enable_animations ||
                        (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
                } catch (_e) {}
                if (!reduced) {
                    cr.save();
                    roundPath(0.5, 0.5, w - 1, h - 1, Math.max(1, r - 0.5));
                    cr.clip();
                    const rad = Math.max(72, Math.min(130, Math.round(Math.min(w, h) * 0.6)));
                    const gr = 0.40 + 0.60 * ar;
                    const gg = 0.40 + 0.60 * ag;
                    const gb = 0.40 + 0.60 * ab;
                    const glow = new Cairo.RadialGradient(this._ptrX, this._ptrY, 2, this._ptrX, this._ptrY, rad);
                    glow.addColorStopRGBA(0, gr, gg, gb, 0.11);
                    glow.addColorStopRGBA(0.55, gr, gg, gb, 0.035);
                    glow.addColorStopRGBA(1, gr, gg, gb, 0.0);
                    cr.setSource(glow);
                    cr.rectangle(this._ptrX - rad, this._ptrY - rad, rad * 2, rad * 2);
                    cr.fill();
                    cr.restore();
                }
            }
        } finally {
            cr.$dispose();
        }
    }

    // Raio efetivo: o do tema CSS do card (acompanha escala HiDPI e CSS real); senão o padrão.
    _radiusPx() {
        try {
            const a = this._radiusActor ?? this._sibling;
            if (a?.get_stage()) {
                const r = a.get_theme_node().get_border_radius(St.Corner.TOPLEFT);
                if (Number.isFinite(r) && r >= 2 && r <= 80)
                    return Math.round(r);
            }
        } catch (_e) {}
        return this._r;
    }

    layout(x, y, w, h) {
        if (![x, y, w, h].every(Number.isFinite))
            return;
        x = Math.round(x);
        y = Math.round(y);
        w = Math.round(w);
        h = Math.round(h);
        if (w < 1 || h < 1)
            return;
        const r = Math.min(this._radiusPx(), Math.floor(Math.min(w, h) / 2));
        if (r !== this._rEff) {
            this._rEff = r;
            this._sheen?.queue_repaint();
        }
        const k = Math.floor((this._pieces.length - 1) / 2);
        // inset horizontal mínimo para ficar estritamente dentro do arco na altura yy (do topo)
        const insetAt = yy => Math.max(1, Math.ceil(r - Math.sqrt(Math.max(0, r * r - (r - yy) ** 2))));

        this._root.set_position(x, y);
        this._root.set_size(w, h);
        const rects = [];
        if (k < 1) {
            // 1 retângulo: inset mínimo para não vazar nos cantos (r·(1-1/√2))
            const inset = Math.ceil(r * (1 - Math.SQRT1_2));
            rects.push([inset, inset, Math.max(1, w - 2 * inset), Math.max(1, h - 2 * inset)]);
        } else {
            // Faixas de canto cobrindo [1 .. r] para que a faixa central [r .. h-r] ocupe
            // 100% da largura interna (inset = 1px, sem faixa lateral sem blur).
            const ys = [1];
            for (let i = 1; i < k; i++) {
                const yy = Math.round(1 + (r - 1) * Math.pow(i / k, 1.55));
                ys.push(Math.max(ys[i - 1], Math.min(r, yy)));
            }
            ys.push(r);
            const tops = [];
            for (let i = 0; i < k; i++) {
                const y0 = ys[i];
                const y1 = ys[i + 1];
                tops.push(y1 > y0 ? [insetAt(y0), y0, y1 - y0] : null);
            }
            tops.forEach(t => rects.push(t ? [t[0], t[1], Math.max(1, w - 2 * t[0]), t[2]] : null));
            const midH = h - 2 * r;
            rects.push(midH >= 1 ? [1, r, Math.max(1, w - 2), midH] : null);
            [...tops].reverse().forEach(t =>
                rects.push(t ? [t[0], h - t[1] - t[2], Math.max(1, w - 2 * t[0]), t[2]] : null));
        }
        this._pieces.forEach((piece, i) => {
            const rect = rects[i];
            if (!rect || rect[2] < 2 || rect[3] < 1) {
                piece.visible = false;
                return;
            }
            piece.set_position(rect[0], rect[1]);
            piece.set_size(rect[2], rect[3]);
            piece.visible = true;
        });
        if (this._sheen) {
            this._sheen.set_position(x, y);
            const sizeChanged = w !== this._lastSheenW || h !== this._lastSheenH;
            if (sizeChanged) {
                this._lastSheenW = w;
                this._lastSheenH = h;
                this._sheen.set_size(w, h);
                if (this._sheen.visible)
                    this._sheen.queue_repaint();
            }
        }
    }

    destroy() {
        _liveBlurs.delete(this);
        try { this._sibling?.disconnectObject(this._sheenOwner); } catch (_e) {}
        try { this._root?.disconnectObject(this._sheenOwner); } catch (_e) {}
        this._sibling = null;
        this._radiusActor = null;
        if (this._sheen) {
            try { this._sheen.destroy(); } catch (_e) {}
            this._sheen = null;
        }
        this._root.destroy();
    }
}

class MenuBacking {
    constructor(menu) {
        this._menu = menu;
        this._blur = null;
        this._timer = 0;
        this._owner = {};
        menu.connectObject('open-state-changed', (_m, open) => (open ? this._show() : this._hide()), this._owner);
        if (menu.isOpen)
            this._show();
    }

    _show() {
        if (this._blur)
            return;
        this._blur = new RoundedBlur(this._menu.actor, R, {radiusActor: this._menu.box});
        this._menu.actor.bind_property('visible', this._blur._root, 'visible', 0);
        this._menu.box.connectObject('notify::allocation', () => this._sync(), this._owner);
        this._menu.actor.connectObject('notify::allocation', () => this._sync(), this._owner);
        this._sync();
        // acompanha a animação inicial de abertura (~170 ms) e depois para o polling
        let ticks = 0;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SYNC_MS, () => {
            this._sync();
            if (++ticks >= 8) {
                this._timer = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _sync() {
        const box = this._menu.box;
        if (!this._blur || !box?.get_stage())
            return;
        const [x, y] = box.get_transformed_position();
        const [w, h] = box.get_transformed_size();
        this._blur.layout(x, y, w, h);
    }

    _hide() {
        this._menu.box?.disconnectObject(this._owner);
        this._menu.actor?.disconnectObject(this._owner);
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._blur?.destroy();
        this._blur = null;
    }

    destroy() {
        this._menu.disconnectObject(this._owner);
        this._hide();
    }
}

/** Liga/desliga o desfoque do menu. */
export function enableMenuBlur(menu, on) {
    if (!menu?.box)
        return;
    menu._menyBacking?.destroy();
    menu._menyBacking = null;
    if (on && Shell.BlurEffect)
        menu._menyBacking = new MenuBacking(menu);
}


/** Desfoque para um ator solto (ex.: a faixa da bandeja), enquanto ele estiver visível. */
export function blurPlainActor(actor, on) {
    if (!actor)
        return;
    actor._menyPlainBlur?.();
    actor._menyPlainBlur = null;
    if (!on || !Shell.BlurEffect)
        return;
    let blur = null;
    let timer = 0;
    const allocOwner = {};
    const stop = () => {
        actor.disconnectObject(allocOwner);
        if (timer)
            GLib.source_remove(timer);
        timer = 0;
        blur?.destroy();
        blur = null;
    };
    const sync = () => {
        if (!blur || !actor.get_stage())
            return;
        const [x, y] = actor.get_transformed_position();
        const [w, h] = actor.get_transformed_size();
        blur.layout(x, y, w, h);
    };
    const start = () => {
        if (blur || !actor.visible || !actor.get_stage())
            return;
        blur = new RoundedBlur(actor);
        actor.connectObject('notify::allocation', sync, allocOwner);
        sync();
        let ticks = 0;
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SYNC_MS, () => {
            sync();
            if (++ticks >= 8) {
                timer = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    };
    const owner = {};
    actor.connectObject('notify::visible', () => (actor.visible ? start() : stop()), owner);
    start();
    actor._menyPlainBlur = () => {
        actor.disconnectObject(owner);
        stop();
    };
}
