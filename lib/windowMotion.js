// Transições Cinemáticas de Janelas & Minimização Magnética para a Dock (ShellDeck)
// - Abertura de janela (map): adiada via GLib.idle_add para rodar após o handler async do Main.wm
//   no GNOME Shell 51, encerrando a transição padrão (completed_map limpo) e aplicando a curva
//   escolhida (Spring Pop, Glide Glass ou Zoom Cinemático), sempre restaurando pivot (0, 0).
// - Minimizar e restaurar: sincroniza set_icon_geometry() das janelas com o botão exato do app
//   na Dock do ShellDeck (btn._dockApp), fazendo o compositor voar direto para/do ícone certo.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const ANIMATABLE_TYPES = new Set([
    Meta.WindowType.NORMAL,
    Meta.WindowType.DIALOG,
    Meta.WindowType.MODAL_DIALOG,
]);

function isAnimatableWindow(win) {
    if (!win || win.is_skip_taskbar?.())
        return false;
    if (!ANIMATABLE_TYPES.has(win.get_window_type?.()))
        return false;
    const appId = win.get_gtk_application_id?.() ?? '';
    const wmClass = win.get_wm_class?.() ?? '';
    if (/com\.desktop\.ding/i.test(appId) ||
        appId === 'br.brunogama.shelldeck.GeminiWeb' ||
        wmClass === 'br.brunogama.shelldeck.GeminiWeb')
        return false;
    return true;
}

function resetActorTransforms(actor) {
    try {
        actor.set_pivot_point(0, 0);
        actor.set({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            translation_x: 0,
            translation_y: 0,
        });
    } catch (_e) {}
}

export class WindowMotionController {
    constructor(settings, getDock = null) {
        this._settings = settings;
        this._getDock = getDock;
        this._destroyed = false;
        this._locked = false;
        this._animating = new Set();
        this._pendingLaters = new Map(); // laterId -> actor
        this._syncAllId = 0;
        this._actorOwner = {};
        this._dockAppsBox = null;
        this._dockOuterBox = null;
        this._tracker = null;
    }

    enable() {
        this._tracker = Shell.WindowTracker.get_default();

        global.window_manager.connectObject(
            'map', (_wm, actor) => this._onMap(actor),
            'unminimize', (_wm, actor) => {
                const win = actor?.meta_window;
                if (win)
                    this._syncIconGeometry(win);
            },
            this
        );
        global.display.connectObject(
            'window-created', (_d, win) => this._syncIconGeometry(win),
            'notify::focus-window', () => {
                const win = global.display.get_focus_window();
                if (win)
                    this._syncIconGeometry(win);
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._scheduleSyncAll(),
            this
        );
        this._settings.connectObject(
            'changed::window-motion-dock-target', () => this._scheduleSyncAll(),
            this
        );

        // Mantém icon_geometry sincronizado quando ícones da Dock mudam
        this._attachDockListeners();
        this._syncAllIconGeometries();
    }

    _dock() {
        return this._getDock?.() ?? global._shelldeck?.dock ?? null;
    }

    _attachDockListeners() {
        const dock = this._dock();
        const appsBox = dock?._appsBox ?? null;
        const outerBox = dock?._box ?? null;
        if (appsBox && appsBox !== this._dockAppsBox) {
            if (this._dockAppsBox) {
                try { this._dockAppsBox.disconnectObject(this); } catch (_e) {}
            }
            this._dockAppsBox = appsBox;
            appsBox.connectObject(
                'child-added', () => this._scheduleSyncAll(),
                'child-removed', () => this._scheduleSyncAll(),
                'destroy', () => { this._dockAppsBox = null; },
                this
            );
        }
        if (outerBox && outerBox !== this._dockOuterBox) {
            if (this._dockOuterBox) {
                try { this._dockOuterBox.disconnectObject(this); } catch (_e) {}
            }
            this._dockOuterBox = outerBox;
            outerBox.connectObject(
                'notify::visible', () => this._scheduleSyncAll(),
                'destroy', () => { this._dockOuterBox = null; },
                this
            );
        }
    }

    _detachDockListeners() {
        if (this._dockAppsBox) {
            try { this._dockAppsBox.disconnectObject(this); } catch (_e) {}
            this._dockAppsBox = null;
        }
        if (this._dockOuterBox) {
            try { this._dockOuterBox.disconnectObject(this); } catch (_e) {}
            this._dockOuterBox = null;
        }
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
    }

    _canAnimate() {
        if (this._destroyed || this._locked || Main.overview.visible)
            return false;
        if (!this._settings.get_boolean('window-motion-enabled'))
            return false;
        try {
            const stSettings = St.Settings.get();
            if (!stSettings.enable_animations)
                return false;
            if (St.ReducedMotion && stSettings.reduced_motion === St.ReducedMotion.REDUCE)
                return false;
        } catch (_e) {}
        return true;
    }

    _findDockTargetRect(win) {
        const dock = this._dock();
        if (dock && dock._box?.visible) {
            this._attachDockListeners();
            // 1) Localiza o botão exato do aplicativo na Dock (btn._dockApp)
            try {
                const app = this._tracker?.get_window_app?.(win);
                const appId = app?.get_id?.() ?? '';
                if (appId && dock._appsBox) {
                    for (const child of dock._appsBox.get_children()) {
                        const cid = child?._dockApp?.get_id?.() || child?.app?.get_id?.() || child?._appId || '';
                        if (cid && cid === appId && child.visible) {
                            const [x, y] = child.get_transformed_position();
                            const [w, h] = child.get_transformed_size();
                            if (Number.isFinite(x) && Number.isFinite(y) && w > 2 && h > 2) {
                                return {
                                    x: Math.round(x),
                                    y: Math.round(y),
                                    width: Math.round(w),
                                    height: Math.round(h),
                                };
                            }
                        }
                    }
                }
            } catch (_e) {}

            // 2) Fallback: centro da Dock
            try {
                const [bx, by] = dock._box.get_transformed_position();
                const [bw, bh] = dock._box.get_transformed_size();
                if (Number.isFinite(bx) && Number.isFinite(by) && bw > 4 && bh > 4) {
                    return {
                        x: Math.round(bx + bw / 2 - 24),
                        y: Math.round(by + bh / 2 - 24),
                        width: 48,
                        height: 48,
                    };
                }
            } catch (_e) {}
        }

        // 3) Fallback: base central do monitor da janela
        const monIdx = win?.get_monitor?.() ?? -1;
        const mon = Main.layoutManager.monitors[monIdx] ?? Main.layoutManager.primaryMonitor;
        if (!mon)
            return null;
        return {
            x: Math.round(mon.x + mon.width / 2 - 24),
            y: Math.round(mon.y + mon.height - 48),
            width: 48,
            height: 48,
        };
    }

    _syncIconGeometry(win) {
        if (this._destroyed || !win || !isAnimatableWindow(win))
            return;
        if (!this._settings.get_boolean('window-motion-dock-target')) {
            try { win.set_icon_geometry(null); } catch (_e) {}
            return;
        }
        const rect = this._findDockTargetRect(win);
        if (!rect)
            return;
        try {
            win.set_icon_geometry(new Mtk.Rectangle(rect));
        } catch (_e) {}
    }

    _scheduleSyncAll() {
        if (this._destroyed || this._syncAllId)
            return;
        this._syncAllId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 120, () => {
            this._syncAllId = 0;
            if (!this._destroyed)
                this._syncAllIconGeometries();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncAllIconGeometries() {
        if (this._destroyed)
            return;
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (win)
                this._syncIconGeometry(win);
        }
    }

    _trackActor(actor) {
        if (this._animating.has(actor))
            return;
        this._animating.add(actor);
        actor.connectObject('destroy', () => {
            this._animating.delete(actor);
        }, this._actorOwner);
    }

    _untrackActor(actor) {
        if (!this._animating.has(actor))
            return;
        this._animating.delete(actor);
        try { actor.disconnectObject(this._actorOwner); } catch (_e) {}
    }

    _onMap(actor) {
        const win = actor?.meta_window;
        if (!win || !isAnimatableWindow(win))
            return;
        this._syncIconGeometry(win);
        if (!this._canAnimate() || win.is_fullscreen?.())
            return;

        // Guarda de segurança caso alguma versão do Shell inicie a transição sincronamente;
        // no GNOME Shell 51, Main.wm._mapWindow é assíncrono e o caminho principal abaixo
        // (opacity = 0 + Meta.LaterType.BEFORE_REDRAW) substitui a transição antes do 1º frame.
        if (actor.get_transition('opacity') || actor.get_transition('scale-x') || actor.get_transition('scale-y')) {
            this._applyMapAnimation(actor);
            return;
        }

        // Fallback para continuação assíncrona no GNOME Shell 51: mantém opacity=0 já neste frame
        // e aplica a animação em BEFORE_REDRAW (antes de pintar o próximo frame, sem atraso de idle).
        try {
            actor.opacity = 0;
        } catch (_e) {}

        const laters = global.compositor?.get_laters?.();
        if (!laters) {
            this._applyMapAnimation(actor);
            return;
        }
        let laterId = 0;
        laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._pendingLaters.delete(laterId);
            if (this._destroyed || !this._canAnimate()) {
                resetActorTransforms(actor);
                return GLib.SOURCE_REMOVE;
            }
            try {
                if (!actor.get_parent?.() || !actor.meta_window || actor.meta_window.is_fullscreen?.()) {
                    resetActorTransforms(actor);
                    return GLib.SOURCE_REMOVE;
                }
                this._applyMapAnimation(actor);
            } catch (_e) {
                resetActorTransforms(actor);
            }
            return GLib.SOURCE_REMOVE;
        });
        this._pendingLaters.set(laterId, actor);
    }

    _applyMapAnimation(actor) {
        const style = this._settings.get_string('window-motion-style');
        const duration = Math.max(120, Math.min(500, this._settings.get_int('window-motion-duration')));

        let initScale = 0.88;
        let initY = 22;
        let mode = Clutter.AnimationMode.EASE_OUT_BACK;

        if (style === 'glide') {
            initScale = 0.94;
            initY = 28;
            mode = Clutter.AnimationMode.EASE_OUT_EXPO;
        } else if (style === 'zoom') {
            initScale = 0.82;
            initY = 0;
            mode = Clutter.AnimationMode.EASE_OUT_QUINT;
        }

        try {
            // Encerra a transição curta do Main.wm (dispara _mapWindowDone → completed_map)
            // e aplica nossa curva cinemática sobre o ator já mapeado.
            actor.remove_all_transitions();
            this._trackActor(actor);
            actor.set_pivot_point(0.5, 0.5);
            actor.set({
                opacity: 0,
                scale_x: initScale,
                scale_y: initScale,
                translation_x: 0,
                translation_y: initY,
            });
            actor.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                translation_x: 0,
                translation_y: 0,
                duration,
                mode,
                onStopped: () => {
                    this._untrackActor(actor);
                    resetActorTransforms(actor);
                },
            });
        } catch (_e) {
            this._untrackActor(actor);
            resetActorTransforms(actor);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._syncAllId) {
            GLib.source_remove(this._syncAllId);
            this._syncAllId = 0;
        }
        const laters = global.compositor?.get_laters?.();
        for (const [id, actor] of [...this._pendingLaters.entries()]) {
            try { laters?.remove(id); } catch (_e) {}
            resetActorTransforms(actor);
        }
        this._pendingLaters.clear();
        this._detachDockListeners();
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}

        for (const actor of [...this._animating]) {
            try { actor.disconnectObject(this._actorOwner); } catch (_e) {}
            try { actor.remove_all_transitions(); } catch (_e) {}
            resetActorTransforms(actor);
        }
        this._animating.clear();

        // Restaura icon_geometry padrão do GNOME ao desativar a extensão
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (win && isAnimatableWindow(win)) {
                try { win.set_icon_geometry(null); } catch (_e) {}
            }
        }
        this._tracker = null;
    }
}
