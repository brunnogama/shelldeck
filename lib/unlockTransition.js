// Transição Cinemática Lock Screen → Desktop ("Depth Zoom Unlock" — ShellDeck)
// Ao desbloquear a sessão, executa uma coreografia escalonada (~420 ms) com paralaxe de profundidade:
// - Papel de parede (_backgroundGroup): leve zoom-out (1.05 → 1.0)
// - Relógio do Desktop e Widgets (se visíveis): assentamento suave
// - Barra superior (panelBox): desliza de cima; Dock: sobe suavemente de baixo
// Respeita enable_animations, reduced_motion, Overview e restaura todos os transforms em cancel()/destroy().
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class UnlockTransitionController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._active = new Map(); // actor -> {props, restorePivot}
    }

    _canAnimate() {
        if (this._destroyed || Main.overview.visible || Main.sessionMode.isLocked)
            return false;
        if (!this._settings?.get_boolean('unlock-cinematic-enabled'))
            return false;
        try {
            const st = St.Settings.get();
            if (!st.enable_animations)
                return false;
            if (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE)
                return false;
        } catch (_e) {}
        return true;
    }

    _easeActor(actor, {init, target, duration, delay = 0, mode, pivotCenter = false}) {
        if (!actor || !actor.visible || !actor.get_stage?.())
            return;
        const propNames = Object.keys(target);
        this._active.set(actor, {props: propNames, restorePivot: pivotCenter});
        try {
            for (const prop of propNames)
                actor.remove_transition(prop.replaceAll('_', '-'));
            if (pivotCenter)
                actor.set_pivot_point(0.5, 0.5);
            actor.set(init);
            actor.ease({
                ...target,
                duration,
                delay,
                mode,
                onStopped: () => {
                    this._restoreActor(actor);
                },
            });
        } catch (_e) {
            this._restoreActor(actor);
        }
    }

    _restoreActor(actor) {
        const entry = this._active.get(actor);
        if (!entry)
            return;
        this._active.delete(actor);
        try {
            for (const prop of entry.props)
                actor.remove_transition(prop.replaceAll('_', '-'));
            if (entry.restorePivot)
                actor.set_pivot_point(0, 0);
            const reset = {};
            if (entry.props.includes('opacity')) reset.opacity = 255;
            if (entry.props.includes('scale_x')) reset.scale_x = 1;
            if (entry.props.includes('scale_y')) reset.scale_y = 1;
            if (entry.props.includes('translation_x')) reset.translation_x = 0;
            if (entry.props.includes('translation_y')) reset.translation_y = 0;
            actor.set(reset);
        } catch (_e) {}
    }

    play({dock = null, desktopClock = null, desktopWidgets = null} = {}) {
        if (!this._canAnimate())
            return;
        this.cancel();

        // 1) Fundo: leve depth zoom-out
        const bgGroup = Main.layoutManager._backgroundGroup;
        if (bgGroup) {
            this._easeActor(bgGroup, {
                pivotCenter: true,
                init: {scale_x: 1.045, scale_y: 1.045},
                target: {scale_x: 1, scale_y: 1},
                duration: 420,
                delay: 0,
                mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            });
        }

        // 2) Barra superior: desliza suavemente de cima
        const panelBox = Main.layoutManager.panelBox;
        if (panelBox) {
            const panelH = Math.max(panelBox.height || 36, 32);
            this._easeActor(panelBox, {
                init: {opacity: 0, translation_y: -panelH},
                target: {opacity: 255, translation_y: 0},
                duration: 340,
                delay: 30,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        // 3) Dock do ShellDeck: sobe suavemente de baixo
        const dockBox = dock?._box ?? null;
        if (dockBox?.visible) {
            this._easeActor(dockBox, {
                init: {opacity: 0, translation_y: 30},
                target: {opacity: 255, translation_y: 0},
                duration: 380,
                delay: 70,
                mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            });
        }

        // 4) Relógio do Desktop (se visível)
        const clockLayer = desktopClock?._layer ?? null;
        if (clockLayer?.visible) {
            this._easeActor(clockLayer, {
                init: {opacity: 0, translation_y: -14},
                target: {opacity: 255, translation_y: 0},
                duration: 360,
                delay: 80,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }

        // 5) Widgets do Desktop (se visíveis)
        const widgetsLayer = desktopWidgets?._layer ?? null;
        if (widgetsLayer?.visible) {
            this._easeActor(widgetsLayer, {
                init: {opacity: 0, translation_y: 14},
                target: {opacity: 255, translation_y: 0},
                duration: 360,
                delay: 95,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    cancel() {
        for (const actor of [...this._active.keys()])
            this._restoreActor(actor);
        this._active.clear();
    }

    destroy() {
        this._destroyed = true;
        this.cancel();
        this._settings = null;
    }
}
