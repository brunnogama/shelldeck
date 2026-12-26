// Arrastar e soltar os applets pela barra do topo (esquerda, centro, direita).
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/**
 * Em que caixa da barra e antes de qual item uma posição horizontal cai.
 * (usado pelo arrastar do Meny e para soltar ícones da bandeja)
 */
export function computeSlot(px, selfContainer) {
    const panel = Main.panel;
    const center = panel._centerBox;
    const [cx1] = center.get_transformed_position();
    const cx2 = cx1 + center.width;

    let boxName;
    if (px < cx1 - 4)
        boxName = 'left';
    else if (px > cx2 + 4)
        boxName = 'right';
    else
        boxName = 'center';

    const box = {
        left: panel._leftBox,
        center: panel._centerBox,
        right: panel._rightBox,
    }[boxName];

    const self = selfContainer;
    const kids = box.get_children().filter(c => c !== self && c.visible &&
        c.width > 0);

    let before = null;
    for (const kid of kids) {
        const [kx] = kid.get_transformed_position();
        if (px < kx + kid.width / 2) {
            before = kid;
            break;
        }
    }

    let markerX;
    if (before) {
        markerX = before.get_transformed_position()[0];
    } else if (kids.length) {
        const last = kids.at(-1);
        markerX = last.get_transformed_position()[0] + last.width;
    } else {
        markerX = box.get_transformed_position()[0];
    }

    return {boxName, box, before, markerX};
}

const DRAG_THRESHOLD = 10; // px antes de virar arrasto (abaixo disso é clique)

export class DragController {
    /**
     * @param {object} host
     * @param {() => Iterable<object>} host.applets applets arrastáveis
     * @param {(applet: object, box: string, before: string|null) => void} host.onDrop
     */
    constructor(host) {
        this._host = host;
        this._press = null;
        this._drag = null;
        this._id = 0;
    }

    // A barra avisa do clique (só eventos dela); o palco inteiro só é
    // escutado enquanto o botão está pressionado (clique ou arrasto).
    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        Main.panel.connectObject('captured-event',
            (_panel, event) => this._onPanelEvent(event), this);
    }

    /** Outro ator (fora da barra) cujos itens também podem iniciar um arrasto. */
    addSource(actor) {
        (this._sources ??= new Set()).add(actor);
        actor.connectObject('captured-event', (_a, event) => this._onPanelEvent(event), this);
    }

    _onPanelEvent(event) {
        if (event.type() !== Clutter.EventType.BUTTON_PRESS || event.get_button() !== 1)
            return Clutter.EVENT_PROPAGATE;
        // um novo clique sempre recomeça: se um soltar-botão se perdeu (menu aberto,
        // grab de outro app), o estado velho não pode travar o arrastar para sempre
        if (this._press || this._drag) {
            this._endDrag(false);
            this._endPress();
        }
        const target = this._appletFor(global.stage.get_event_actor(event));
        if (!target)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this._press = {target, x, y};
        this._id = global.stage.connect('captured-event',
            (_stage, ev) => this._onEvent(ev));
        return Clutter.EVENT_PROPAGATE;
    }

    _endPress() {
        this._press = null;
        if (this._id) {
            global.stage.disconnect(this._id);
            this._id = 0;
        }
    }

    disable() {
        this._endDrag(false);
        this._endPress();
        this._enabled = false;
        Main.panel.disconnectObject(this);
        for (const a of this._sources ?? []) {
            try {
                a.disconnectObject(this);
            } catch (_e) { /* já destruído */ }
        }
        this._sources = null;
    }

    // O que está sob o ponteiro e pode ser arrastado: um applet do Meny ou,
    // se o anfitrião informar, um item da bandeja agrupada.
    _appletFor(actor) {
        if (!actor)
            return null;
        for (const applet of this._host.applets()) {
            if (applet.contains(actor) && !applet.isDragExcluded?.(actor)) {
                return {
                    actor: applet,
                    container: applet.container,
                    begin: () => {
                        applet.menu?.close(false);
                        applet.onDragBegin?.();
                    },
                    drop: (box, before) => this._host.onDrop(applet, box, before),
                };
            }
        }
        return this._host.dragItemFor?.(actor) ?? null;
    }

    _onEvent(event) {
        const type = event.type();

        switch (type) {
        case Clutter.EventType.MOTION: {
            const [x, y] = event.get_coords();
            if (!this._drag) {
                const dist = Math.hypot(x - this._press.x, y - this._press.y);
                if (dist < DRAG_THRESHOLD)
                    return Clutter.EVENT_PROPAGATE;
                try {
                    this._beginDrag(this._press.target, x, y);
                } catch (e) {
                    console.error(`[meny] arrastar: ${e.message}`);
                    this._endDrag(false);
                    this._endPress();
                    return Clutter.EVENT_PROPAGATE;
                }
            }
            this._updateDrag(x, y);
            return Clutter.EVENT_STOP;
        }
        case Clutter.EventType.BUTTON_RELEASE:
            if (this._drag) {
                this._endDrag(true);
                this._endPress();
                return Clutter.EVENT_STOP;
            }
            this._endPress();
            return Clutter.EVENT_PROPAGATE;
        case Clutter.EventType.KEY_PRESS:
            if (this._drag && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._endDrag(false);
                this._endPress();
                return Clutter.EVENT_STOP;
            }
            return this._drag ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        default:
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _beginDrag(target, x, y) {
        const applet = target.actor;
        target.begin();
        try {
            applet._clickGesture?.set_state(Clutter.GestureState.CANCELLED);
        } catch (_e) {
            // sem gesto de clique: nada a cancelar
        }

        const [ax, ay] = applet.get_transformed_position();
        const clone = new Clutter.Clone({
            source: applet,
            opacity: 215,
            reactive: false,
        });
        clone.set_size(applet.width, applet.height);
        clone.set_position(ax, ay);

        const marker = new St.Widget({
            style_class: 'painel-drop-marker',
            reactive: false,
            visible: false,
        });

        Main.uiGroup.add_child(marker);
        Main.uiGroup.add_child(clone);
        applet.opacity = 70;

        this._drag = {applet, target, clone, marker, offX: x - ax, baseY: ay, slot: null, lastX: x, lastY: y};
    }

    _updateDrag(x, y) {
        const d = this._drag;
        d.lastX = x;
        d.lastY = y;
        d.clone.set_position(x - d.offX, d.baseY);
        d.slot = this._slotAt(d.target, x);

        const panel = Main.panel;
        d.marker.set({
            x: Math.round(d.slot.markerX) - 1,
            y: panel.get_transformed_position()[1] + 4,
            height: Math.max(panel.height - 8, 8),
            width: 3,
            visible: true,
        });
    }

    /** Caixa do painel sob o ponteiro e posição de inserção. */
    _slotAt(target, px) {
        return computeSlot(px, target.container);
    }

    _endDrag(drop) {
        const d = this._drag;
        if (!d)
            return;
        this._drag = null;

        d.applet.opacity = 255;
        d.clone.destroy();
        d.marker.destroy();

        if (drop && d.slot)
            d.target.drop(d.slot.boxName, d.slot.before, d.lastX, d.lastY);
    }
}
