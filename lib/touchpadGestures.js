// Gestos de Touchpad Configuráveis nativos Wayland (Onda 5 — Item 24):
// Intercepta Clutter.EventType.TOUCHPAD_SWIPE (3 ou 4 dedos) no global.stage
// para acionar Menu Radial, Paleta de Comandos, Painel Lateral, Notificações,
// Cheat Sheet, Captura OCR, Focus Cinema ou trocar Workspace.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SWIPE_THRESHOLD = 75;
const COOLDOWN_MS = 450;

export const GESTURE_ACTIONS = [
    ['none', 'Desativado (padrão do GNOME)'],
    ['radial', 'Abrir Menu Radial'],
    ['palette', 'Abrir Paleta de Comandos (Spotlight)'],
    ['sidepanel', 'Abrir / Fechar Painel Lateral'],
    ['notifications', 'Abrir Central de Notificações (Sino)'],
    ['cheatsheet', 'Mostrar Cheat Sheet de Atalhos'],
    ['smartprint', 'Captura Inteligente (Print + OCR)'],
    ['focus', 'Alternar Focus Cinema'],
    ['ws-prev', 'Área de trabalho anterior'],
    ['ws-next', 'Próxima área de trabalho'],
];

export class TouchpadGesturesController {
    constructor(settings) {
        this._settings = settings;
        this._stageSigId = 0;
        this._settingsSigId = 0;
        this._destroyed = false;
        this._accumX = 0;
        this._accumY = 0;
        this._fingers = 0;
        this._triggered = false;
        this._lastTriggerMs = 0;
    }

    enable() {
        this._settingsSigId = this._settings.connect('changed::touchpad-gestures-enabled', () => this._sync());
        this._sync();
    }

    _sync() {
        if (this._destroyed)
            return;
        const on = this._settings.get_boolean('touchpad-gestures-enabled');
        if (on && !this._stageSigId) {
            this._stageSigId = global.stage.connect('captured-event', (_stage, ev) => this._onEvent(ev));
        } else if (!on && this._stageSigId) {
            try { global.stage.disconnect(this._stageSigId); } catch (_e) {}
            this._stageSigId = 0;
        }
    }

    _getAction(fingers, dir) {
        const key = `gesture-${fingers}f-${dir}`;
        try {
            if (!this._settings.settings_schema?.has_key(key))
                return 'none';
            return this._settings.get_string(key) || 'none';
        } catch (_e) {
            return 'none';
        }
    }

    _hasAnyBinding(fingers) {
        for (const dir of ['up', 'down', 'left', 'right']) {
            if (this._getAction(fingers, dir) !== 'none')
                return true;
        }
        return false;
    }

    _runAction(action) {
        const sd = global._shelldeck;
        try {
            switch (action) {
            case 'radial':
                sd?.radialMenu?.toggle?.();
                return true;
            case 'palette':
                sd?.palette?.toggle?.();
                return true;
            case 'sidepanel':
                sd?.toggleSidePanel?.();
                return true;
            case 'notifications': {
                const bell = sd?.manager?.applets?.find(a => a.appletId === 'notifications');
                bell?.menu?.toggle?.();
                return true;
            }
            case 'cheatsheet':
                sd?.cheatSheet?.toggle?.();
                return true;
            case 'smartprint':
                sd?.smartPrint?.start?.();
                return true;
            case 'focus':
                this._settings.set_boolean('ws-dim-inactive', !this._settings.get_boolean('ws-dim-inactive'));
                return true;
            case 'ws-prev': {
                const wm = global.workspace_manager;
                const idx = wm.get_active_workspace_index();
                if (idx > 0)
                    wm.get_workspace_by_index(idx - 1)?.activate(global.get_current_time());
                return true;
            }
            case 'ws-next': {
                const wm = global.workspace_manager;
                const idx = wm.get_active_workspace_index();
                if (idx < wm.n_workspaces - 1)
                    wm.get_workspace_by_index(idx + 1)?.activate(global.get_current_time());
                return true;
            }
            default:
                return false;
            }
        } catch (e) {
            console.error(`[meny] touchpad gesture (${action}): ${e.message}`);
            return false;
        }
    }

    _onEvent(ev) {
        if (this._destroyed || Main.sessionMode.isLocked || Main.modalCount > 0)
            return Clutter.EVENT_PROPAGATE;
        if (ev.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const fingers = ev.get_touchpad_gesture_finger_count?.() || 0;
        if (fingers !== 3 && fingers !== 4)
            return Clutter.EVENT_PROPAGATE;
        if (!this._hasAnyBinding(fingers))
            return Clutter.EVENT_PROPAGATE;

        const phase = ev.get_gesture_phase?.();
        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            this._fingers = fingers;
            this._accumX = 0;
            this._accumY = 0;
            this._triggered = false;
            // Consome desde o BEGIN para não iniciar o SwipeTracker nativo do GNOME pela metade
            return Clutter.EVENT_STOP;
        }

        if (phase === Clutter.TouchpadGesturePhase.UPDATE) {
            if (this._triggered || fingers !== this._fingers)
                return Clutter.EVENT_STOP;
            const [dx, dy] = ev.get_gesture_motion_delta?.() ?? [0, 0];
            this._accumX += dx;
            this._accumY += dy;

            const absX = Math.abs(this._accumX);
            const absY = Math.abs(this._accumY);
            if (Math.max(absX, absY) < SWIPE_THRESHOLD)
                return Clutter.EVENT_STOP;

            const dir = absX >= absY
                ? (this._accumX > 0 ? 'right' : 'left')
                : (this._accumY > 0 ? 'down' : 'up');
            const action = this._getAction(fingers, dir);
            if (action === 'none')
                return Clutter.EVENT_STOP;

            const nowMs = GLib.get_monotonic_time() / 1000;
            this._triggered = true;
            if (nowMs - this._lastTriggerMs >= COOLDOWN_MS) {
                this._lastTriggerMs = nowMs;
                this._runAction(action);
            }
            return Clutter.EVENT_STOP;
        }

        if (phase === Clutter.TouchpadGesturePhase.END || phase === Clutter.TouchpadGesturePhase.CANCEL) {
            this._accumX = 0;
            this._accumY = 0;
            this._fingers = 0;
            this._triggered = false;
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    destroy() {
        this._destroyed = true;
        if (this._settingsSigId) {
            try { this._settings.disconnect(this._settingsSigId); } catch (_e) {}
            this._settingsSigId = 0;
        }
        if (this._stageSigId) {
            try { global.stage.disconnect(this._stageSigId); } catch (_e) {}
            this._stageSigId = 0;
        }
    }
}
