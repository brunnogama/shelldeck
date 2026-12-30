// Desfoque real atrás dos menus (estilo "GNOME com blur").
// Shell.BlurEffect não funciona direto no conteúdo do menu, então cada menu ganha um
// painel de apoio (um ator simples com o efeito) logo abaixo dele, que acompanha sua posição.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getHwProfile} from './hwProfile.js';

const SYNC_MS = 33;
const R = 18;      // raio dos cantos (igual ao CSS do estilo blur)
const BAND = 4;    // altura mínima de faixa em hardware dedicado

// Shell.BlurEffect desfoca sempre um retângulo. Para cantos arredondados o fundo é feito de
// faixas adaptadas ao hardware: em GPUs integradas / baixa VRAM / telas de alta resolução usa
// 1 único efeito (cortando ~85-90% de VRAM e shaders); em GPUs mais fortes usa 3 a 5 faixas.
export class RoundedBlur {
    constructor(sibling, radius = R, opts = {}) {
        const hw = getHwProfile();
        this._r = radius;
        this._maxBands = Number.isInteger(opts.maxBands) ? opts.maxBands : hw.blurMaxBands;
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
        const n = 2 * bands + 1; // 1 (perfil low), 3 (balanced) ou 5 (high)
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
        if (opts.bindOpacity !== false)
            sibling.bind_property('opacity', this._root, 'opacity', 0);
        this._sibling = sibling;
    }

    layout(x, y, w, h) {
        if (![x, y, w, h].every(Number.isFinite) || w < 1 || h < 1)
            return;
        const r = Math.min(this._r, Math.floor(h / 2));
        const maxBands = this._maxBands > 0
            ? Math.min(this._maxBands, Math.ceil(this._r / BAND))
            : 0;
        const bandH = maxBands > 0 ? Math.max(BAND, Math.ceil(r / maxBands)) : BAND;
        const bands = maxBands > 0 ? Math.min(maxBands, Math.floor(r / bandH)) : 0;

        this._root.set_position(x, y);
        this._root.set_size(w, h);
        const rects = [];
        if (bands < 1) {
            const inset = Math.max(2, Math.min(4, Math.round(r * 0.2)));
            rects.push([inset, inset, Math.max(1, w - 2 * inset), Math.max(1, h - 2 * inset)]);
        } else {
            const insets = [];
            for (let i = 0; i < bands; i++) {
                const dy = Math.max(0, r - i * bandH);
                insets.push(Math.ceil(r - Math.sqrt(Math.max(r * r - dy * dy, 0))) + 2);
            }
            insets.forEach((inset, i) => rects.push([inset, i * bandH, w - 2 * inset, bandH]));
            const midH = h - 2 * bands * bandH;
            if (midH >= 1)
                rects.push([1, bands * bandH, Math.max(1, w - 2), midH]);
            [...insets].reverse().forEach((inset, i) =>
                rects.push([inset, h - bands * bandH + i * bandH, w - 2 * inset, bandH]));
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
    }

    destroy() {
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
        this._blur = new RoundedBlur(this._menu.actor);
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
