// Desfoque real atrás dos menus (estilo "GNOME com blur").
// Shell.BlurEffect não funciona direto no conteúdo do menu, então cada menu ganha um
// painel de apoio (um ator simples com o efeito) logo abaixo dele, que acompanha sua posição.
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SYNC_MS = 33;
const R = 18;      // raio dos cantos (igual ao CSS do estilo blur)
const BAND = 6;    // altura de cada faixa que aproxima o arredondamento

// Shell.BlurEffect desfoca sempre um retângulo. Para cantos arredondados o fundo é feito de
// faixas: cada faixa tem o seu efeito de desfoque e as faixas dos cantos são mais estreitas,
// desenhando um "degrau" que acompanha a curva (o contorno arredondado do menu cobre o resto).
class RoundedBlur {
    constructor(sibling) {
        this._root = new St.Widget({reactive: false});
        this._pieces = [];
        const n = 2 * (R / BAND) + 1; // faixas de cima, meio e de baixo
        for (let i = 0; i < n; i++) {
            const w = new St.Widget({style_class: 'meny-blur-backing', reactive: false});
            w.add_effect(new Shell.BlurEffect({mode: Shell.BlurMode.BACKGROUND, radius: 36, brightness: 0.8}));
            this._root.add_child(w);
            this._pieces.push(w);
        }
        sibling.get_parent().insert_child_below(this._root, sibling);
        sibling.bind_property('opacity', this._root, 'opacity', 1);
        this._sibling = sibling;
    }

    layout(x, y, w, h) {
        if (![x, y, w, h].every(Number.isFinite) || w < 1 || h < 1)
            return;
        const bands = R / BAND;
        // recuo horizontal de cada faixa de canto (de cima para baixo), pela equação do círculo
        const insets = [];
        for (let i = 0; i < bands; i++) {
            const dy = R - (i * BAND + BAND / 2);
            insets.push(Math.ceil(R - Math.sqrt(Math.max(R * R - dy * dy, 0))));
        }
        const small = h < 2 * R + BAND;
        this._root.set_position(x, y);
        this._root.set_size(w, h);
        const rects = [];
        if (small) {
            rects.push([0, 0, w, h]);
        } else {
            insets.forEach((inset, i) => rects.push([inset, i * BAND, w - 2 * inset, BAND]));
            rects.push([0, R, w, h - 2 * R]);
            [...insets].reverse().forEach((inset, i) => rects.push([inset, h - R + i * BAND, w - 2 * inset, BAND]));
        }
        this._pieces.forEach((piece, i) => {
            const r = rects[i];
            piece.visible = !!r;
            if (!r)
                return;
            piece.set_position(r[0], r[1]);
            piece.set_size(Math.max(r[2], 1), r[3]);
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
        this._menu.actor.bind_property('visible', this._blur._root, 'visible', 1);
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
