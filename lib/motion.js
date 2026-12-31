// Sistema unificado de Microinterações & Guardião de FPS (Onda 4 — Item 15):
// - Perfis de animação consistentes ('fast' | 'smooth' | 'cinema') respeitando enable-animations do GNOME
// - Helper attachPressFeedback(actor) para feedback tátil visual consistente (scale 0.97 + retorno elástico)
// - FpsGuard: monitora quedas sustentadas de FPS sob demanda e reduz efeitos pesados com aviso discreto
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export const MOTION_PROFILES = {
    fast: {
        popupIn: 110,
        popupOut: 90,
        pressIn: 60,
        pressOut: 120,
        modeIn: Clutter.AnimationMode.EASE_OUT_QUAD,
        modeOut: Clutter.AnimationMode.EASE_IN_QUAD,
    },
    smooth: {
        popupIn: 180,
        popupOut: 140,
        pressIn: 80,
        pressOut: 180,
        modeIn: Clutter.AnimationMode.EASE_OUT_CUBIC,
        modeOut: Clutter.AnimationMode.EASE_IN_CUBIC,
    },
    cinema: {
        popupIn: 280,
        popupOut: 210,
        pressIn: 100,
        pressOut: 240,
        modeIn: Clutter.AnimationMode.EASE_OUT_BACK,
        modeOut: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
    },
};

let _ifaceSettings = null;

export function areAnimationsEnabled() {
    try {
        _ifaceSettings ??= new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        return _ifaceSettings.get_boolean('enable-animations');
    } catch (_e) {
        return true;
    }
}

export function getMotionTokens(settings) {
    if (!areAnimationsEnabled()) {
        return {
            popupIn: 0,
            popupOut: 0,
            pressIn: 0,
            pressOut: 0,
            modeIn: Clutter.AnimationMode.LINEAR,
            modeOut: Clutter.AnimationMode.LINEAR,
        };
    }
    const profile = settings?.get_string?.('motion-profile') || 'smooth';
    return MOTION_PROFILES[profile] || MOTION_PROFILES.smooth;
}

/**
 * Adiciona feedback tátil visual discreto (micro-scale 0.97 ao pressionar) em qualquer ator St.
 */
export function attachPressFeedback(actor, settingsOrGetter = null) {
    if (!actor || actor._sdPressAttached)
        return;
    actor._sdPressAttached = true;
    actor.set_pivot_point(0.5, 0.5);

    const resolveSettings = () => (typeof settingsOrGetter === 'function' ? settingsOrGetter() : settingsOrGetter);

    actor.connect('button-press-event', () => {
        const s = resolveSettings();
        if (s && !s.get_boolean('microinteractions-enabled'))
            return Clutter.EVENT_PROPAGATE;
        const tok = getMotionTokens(s);
        if (tok.pressIn <= 0)
            return Clutter.EVENT_PROPAGATE;
        actor.ease({
            scale_x: 0.97,
            scale_y: 0.97,
            duration: tok.pressIn,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        return Clutter.EVENT_PROPAGATE;
    });

    const reset = () => {
        if (actor.scale_x === 1 && actor.scale_y === 1)
            return Clutter.EVENT_PROPAGATE;
        const tok = getMotionTokens(resolveSettings());
        actor.ease({
            scale_x: 1,
            scale_y: 1,
            duration: tok.pressOut,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        return Clutter.EVENT_PROPAGATE;
    };

    actor.connect('button-release-event', reset);
    actor.connect('leave-event', reset);
}

/**
 * Guardião de FPS leve: amostra ciclos de repaint em janelas de 3s.
 * Se detectar FPS sustentadamente abaixo de 24 fps em 3 janelas seguidas (9s)
 * enquanto há animação ativa, desativa efeitos pesados temporariamente com aviso.
 */
export class FpsGuardController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._sampleTimerId = 0;
        this._stageSigId = 0;
        this._frames = 0;
        this._lastSampleMs = 0;
        this._lowStreak = 0;
        this._triggered = false;
        this._savedStates = new Map();
        this._sigId = 0;
    }

    enable() {
        this._sigId = this._settings.connect('changed::fps-guard-enabled', () => this._sync());
        this._sync();
    }

    _sync() {
        if (this._destroyed)
            return;
        const on = this._settings.get_boolean('fps-guard-enabled');
        if (on)
            this._start();
        else {
            this._stop();
            this._restoreReduced();
        }
    }

    _start() {
        if (this._sampleTimerId)
            return;
        this._frames = 0;
        this._lowStreak = 0;
        this._primaryView = null;
        this._lastSampleMs = GLib.get_monotonic_time() / 1000;

        try {
            // Conta apenas os frames do primeiro StageView (evita dobrar FPS com 2+ monitores)
            this._stageSigId = global.stage.connect('after-update', (_stage, view) => {
                if (!this._primaryView && view)
                    this._primaryView = view;
                if (!view || view === this._primaryView)
                    this._frames++;
            });
        } catch (_e) {
            this._stageSigId = 0;
        }

        if (!this._stageSigId)
            return;

        this._sampleTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            const nowMs = GLib.get_monotonic_time() / 1000;
            const dtSec = Math.max(0.5, (nowMs - this._lastSampleMs) / 1000);
            const frames = this._frames;
            this._frames = 0;
            this._lastSampleMs = nowMs;

            // Ignora telas ociosas (< 6 frames em 3s significa desktop parado, não queda de FPS)
            if (frames >= 6) {
                const fps = frames / dtSec;
                if (fps < 24) {
                    this._lowStreak++;
                    if (this._lowStreak >= 3 && !this._triggered)
                        this._onSustainedDrop(Math.round(fps));
                } else {
                    this._lowStreak = 0;
                }
            } else {
                this._lowStreak = 0;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _onSustainedDrop(fps) {
        try {
            for (const key of ['edge-glow-enabled', 'window-motion-enabled']) {
                if (this._settings.settings_schema?.has_key(key) && this._settings.get_boolean(key)) {
                    this._savedStates.set(key, true);
                    this._settings.set_boolean(key, false);
                }
            }
            if (this._savedStates.size > 0) {
                this._triggered = true;
                Main.notify(
                    'ShellDeck · Guardião de FPS',
                    `Queda sustentada detectada (~${fps} fps). Efeitos pesados foram reduzidos temporariamente (restauram ao desligar o Guardião).`
                );
            }
        } catch (_e) {}
    }

    _restoreReduced() {
        this._triggered = false;
        if (!this._savedStates.size)
            return;
        for (const [key, val] of this._savedStates.entries()) {
            try {
                if (this._settings.settings_schema?.has_key(key))
                    this._settings.set_boolean(key, val);
            } catch (_e) {}
        }
        this._savedStates.clear();
    }

    _stop() {
        if (this._sampleTimerId) {
            GLib.source_remove(this._sampleTimerId);
            this._sampleTimerId = 0;
        }
        if (this._stageSigId) {
            try { global.stage.disconnect(this._stageSigId); } catch (_e) {}
            this._stageSigId = 0;
        }
        this._primaryView = null;
        this._lowStreak = 0;
    }

    destroy() {
        this._destroyed = true;
        if (this._sigId) {
            try { this._settings.disconnect(this._sigId); } catch (_e) {}
            this._sigId = 0;
        }
        this._stop();
        this._restoreReduced();
    }
}
