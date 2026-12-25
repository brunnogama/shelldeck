// Achar Cursor (sacudir o mouse ou duplo Ctrl) + Modo Apresentação (Keycaster):
// - Halo luminoso Cairo (St.DrawingArea com cr.$dispose() em finally) acompanhando o cursor.
// - Detecção via global.get_pointer() (40 ms, só ativo quando ligado e desbloqueado), funcionando
//   inclusive sobre janelas Wayland nativas (shake, duplo Ctrl e anel de cliques).
// - Keycaster exibe apenas atalhos com modificadores e teclas especiais (nunca texto livre nem senhas),
//   em pílula Control Center Glass acima da dock.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const HALO_SIZE = 148;
const CLICK_RING_SIZE = 68;

const SPECIAL_KEYS = new Map([
    [Clutter.KEY_Escape, 'Esc'],
    [Clutter.KEY_Return, 'Enter'],
    [Clutter.KEY_KP_Enter, 'Enter'],
    [Clutter.KEY_Tab, 'Tab'],
    [Clutter.KEY_ISO_Left_Tab, 'Shift + Tab'],
    [Clutter.KEY_Print, 'Print'],
    [Clutter.KEY_F1, 'F1'], [Clutter.KEY_F2, 'F2'], [Clutter.KEY_F3, 'F3'], [Clutter.KEY_F4, 'F4'],
    [Clutter.KEY_F5, 'F5'], [Clutter.KEY_F6, 'F6'], [Clutter.KEY_F7, 'F7'], [Clutter.KEY_F8, 'F8'],
    [Clutter.KEY_F9, 'F9'], [Clutter.KEY_F10, 'F10'], [Clutter.KEY_F11, 'F11'], [Clutter.KEY_F12, 'F12'],
]);

const MOD_KEYSYMS = new Set([
    Clutter.KEY_Control_L, Clutter.KEY_Control_R,
    Clutter.KEY_Shift_L, Clutter.KEY_Shift_R,
    Clutter.KEY_Alt_L, Clutter.KEY_Alt_R, Clutter.KEY_ISO_Level3_Shift,
    Clutter.KEY_Super_L, Clutter.KEY_Super_R, Clutter.KEY_Meta_L, Clutter.KEY_Meta_R,
]);

function isPasswordFieldFocused() {
    try {
        const focus = global.stage.get_key_focus?.();
        if (!focus) return false;
        const txt = focus instanceof Clutter.Text ? focus : focus.clutter_text;
        return Boolean(txt && txt.get_password_char?.() !== 0);
    } catch (_e) {
        return false;
    }
}

export class CursorKeycasterController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;

        this._pollId = 0;
        this._stageCapId = 0;

        // Cache dos booleanos de configuração (evita chamadas GSettings no tick)
        this._cfgFind = false;
        this._cfgShake = false;
        this._cfgCtrl = false;
        this._cfgKc = false;
        this._cfgClicks = false;

        // Estado do Shake-to-Find
        this._lastX = 0;
        this._lastDir = 0;
        this._segDist = 0;
        this._flips = [];
        this._lastPulseMs = 0;

        // Estado do Duplo Ctrl
        this._ctrlDown = false;
        this._ctrlDownMs = 0;
        this._lastCtrlTapMs = 0;

        // Estado de cliques e modificadores (Keycaster)
        this._prevBtns = 0;
        this._prevMods = 0;

        // Atores do Halo de cursor
        this._halo = null;
        this._haloAnimId = 0;
        this._haloProgress = 0;

        // Anéis de clique ativos
        this._clickRings = new Set();

        // Pílula do Keycaster
        this._kcPill = null;
        this._kcBox = null;
        this._kcBlur = null;
        this._kcHideId = 0;
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject(
            'changed::find-cursor-enabled', () => this._syncActive(),
            'changed::find-cursor-shake', () => this._syncActive(),
            'changed::find-cursor-ctrl', () => this._syncActive(),
            'changed::keycaster-enabled', () => this._syncActive(),
            'changed::keycaster-clicks', () => this._syncActive(),
            this
        );
        this._syncActive();
    }

    _refreshCfg() {
        this._cfgFind = this._settings.get_boolean('find-cursor-enabled');
        this._cfgShake = this._settings.get_boolean('find-cursor-shake');
        this._cfgCtrl = this._settings.get_boolean('find-cursor-ctrl');
        this._cfgKc = this._settings.get_boolean('keycaster-enabled');
        this._cfgClicks = this._settings.get_boolean('keycaster-clicks');
    }

    _needsPoll() {
        if (this._destroyed || this._locked) return false;
        const findOn = this._cfgFind && (this._cfgShake || this._cfgCtrl);
        return findOn || this._cfgKc;
    }

    _syncActive() {
        if (!this._destroyed)
            this._refreshCfg();
        const kcOn = !this._destroyed && !this._locked && this._cfgKc;
        if (!kcOn)
            this._hideKeycaster();

        if (kcOn && !this._stageCapId) {
            this._stageCapId = global.stage.connect('captured-event', (_s, ev) => this._onStageEvent(ev));
        } else if (!kcOn && this._stageCapId) {
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }

        const wantPoll = this._needsPoll();
        if (wantPoll && !this._pollId) {
            const [px, , mods] = global.get_pointer();
            this._lastX = px;
            this._prevBtns = mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON3_MASK);
            this._prevMods = mods & (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.SHIFT_MASK);
            this._ctrlDown = Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
            this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
                if (!this._needsPoll()) {
                    this._pollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._tick();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!wantPoll && this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _tick() {
        if (Main.sessionMode.isLocked)
            return;
        const now = Math.floor(GLib.get_monotonic_time() / 1000);
        const [px, py, mods] = global.get_pointer();

        // 1) Shake-to-find (3+ inversões rápidas no eixo X em 460 ms)
        if (this._cfgFind && this._cfgShake) {
            const dx = px - this._lastX;
            this._lastX = px;
            if (Math.abs(dx) >= 4) {
                const dir = dx > 0 ? 1 : -1;
                if (this._lastDir && dir !== this._lastDir && this._segDist >= 42) {
                    this._flips.push(now);
                    this._flips = this._flips.filter(t => now - t <= 460);
                    this._segDist = Math.abs(dx);
                    if (this._flips.length >= 3 && now - this._lastPulseMs > 900) {
                        this._flips = [];
                        this.pulseCursor();
                    }
                } else {
                    this._segDist = dir === this._lastDir ? this._segDist + Math.abs(dx) : Math.abs(dx);
                }
                this._lastDir = dir;
            }
        }

        // 2) Duplo Ctrl rápido (< 380 ms)
        if (this._cfgFind && this._cfgCtrl) {
            const ctrlNow = Boolean(mods & Clutter.ModifierType.CONTROL_MASK);
            const otherMods = Boolean(mods & (Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.MOD1_MASK | Clutter.ModifierType.SUPER_MASK));
            if (ctrlNow && !this._ctrlDown && !otherMods) {
                this._ctrlDown = true;
                this._ctrlDownMs = now;
            } else if (!ctrlNow && this._ctrlDown) {
                this._ctrlDown = false;
                if (!otherMods && now - this._ctrlDownMs <= 280) {
                    if (this._lastCtrlTapMs && now - this._lastCtrlTapMs <= 380 && now - this._lastPulseMs > 700) {
                        this._lastCtrlTapMs = 0;
                        this.pulseCursor();
                    } else {
                        this._lastCtrlTapMs = now;
                    }
                }
            } else if (otherMods) {
                this._ctrlDown = false;
                this._lastCtrlTapMs = 0;
            }
        }

        // 3) Keycaster: anel sutil nos cliques do mouse + modificadores globais
        if (this._cfgKc) {
            if (this._cfgClicks) {
                const btns = mods & (Clutter.ModifierType.BUTTON1_MASK | Clutter.ModifierType.BUTTON3_MASK);
                const pressed = btns & ~this._prevBtns;
                this._prevBtns = btns;
                if (pressed & Clutter.ModifierType.BUTTON1_MASK)
                    this._spawnClickRing(px, py, false);
                else if (pressed & Clutter.ModifierType.BUTTON3_MASK)
                    this._spawnClickRing(px, py, true);
            }

            const curMods = mods & (Clutter.ModifierType.CONTROL_MASK | Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.SUPER_MASK);
            if (curMods && curMods !== this._prevMods) {
                const caps = [];
                if (curMods & Clutter.ModifierType.SUPER_MASK) caps.push('Super');
                if (curMods & Clutter.ModifierType.CONTROL_MASK) caps.push('Ctrl');
                if (curMods & Clutter.ModifierType.MOD1_MASK) caps.push('Alt');
                if (mods & Clutter.ModifierType.SHIFT_MASK) caps.push('Shift');
                if (caps.length)
                    this._showKeycaps(caps);
            }
            this._prevMods = curMods;
        }
    }

    _onStageEvent(ev) {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return Clutter.EVENT_PROPAGATE;
        if (ev.type() !== Clutter.EventType.KEY_PRESS)
            return Clutter.EVENT_PROPAGATE;
        if (isPasswordFieldFocused())
            return Clutter.EVENT_PROPAGATE;

        const sym = ev.get_key_symbol();
        if (MOD_KEYSYMS.has(sym))
            return Clutter.EVENT_PROPAGATE;

        const state = ev.get_state();
        const hasCtrl = Boolean(state & Clutter.ModifierType.CONTROL_MASK);
        const hasAlt = Boolean(state & Clutter.ModifierType.MOD1_MASK);
        const hasSuper = Boolean(state & Clutter.ModifierType.SUPER_MASK);
        const hasShift = Boolean(state & Clutter.ModifierType.SHIFT_MASK);

        const special = SPECIAL_KEYS.get(sym);
        // Privacidade: só exibe combinações com Ctrl/Alt/Super ou teclas especiais (nunca digitação livre)
        if (!hasCtrl && !hasAlt && !hasSuper && !special)
            return Clutter.EVENT_PROPAGATE;

        const caps = [];
        if (hasSuper) caps.push('Super');
        if (hasCtrl) caps.push('Ctrl');
        if (hasAlt) caps.push('Alt');
        if (hasShift && special !== 'Shift + Tab') caps.push('Shift');

        if (special) {
            caps.push(special);
        } else {
            const uni = ev.get_key_unicode?.();
            const label = uni && uni >= ' ' && uni !== '\x7f'
                ? uni.toUpperCase()
                : Clutter.keyval_name?.(sym)?.replace(/^KEY_/, '')?.toUpperCase();
            if (!label) return Clutter.EVENT_PROPAGATE;
            caps.push(label);
        }
        this._showKeycaps(caps);
        return Clutter.EVENT_PROPAGATE;
    }

    // ── Halo luminoso ao redor do cursor (Cairo) ─────────────────────────────
    pulseCursor() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        this._lastPulseMs = Math.floor(GLib.get_monotonic_time() / 1000);
        this._stopHalo();

        const halo = new St.DrawingArea({
            width: HALO_SIZE,
            height: HALO_SIZE,
            reactive: false,
        });
        halo.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const p = this._haloProgress;
                const cx = HALO_SIZE / 2;
                const cy = HALO_SIZE / 2;
                const alpha = Math.max(0, 1 - p);

                // Anel externo expansivo
                const r1 = 18 + p * 48;
                cr.setSourceRGBA(0.39, 0.82, 1.0, alpha * 0.85);
                cr.setLineWidth(3.2 * (1 - p * 0.5));
                cr.arc(cx, cy, r1, 0, Math.PI * 2);
                cr.stroke();

                // Disco suave central
                const r2 = 10 + Math.sin(p * Math.PI) * 18;
                cr.setSourceRGBA(0.39, 0.82, 1.0, alpha * 0.24);
                cr.arc(cx, cy, r2, 0, Math.PI * 2);
                cr.fill();

                // Anel branco fino
                cr.setSourceRGBA(1, 1, 1, alpha * 0.65);
                cr.setLineWidth(1.5);
                cr.arc(cx, cy, Math.max(4, r1 - 8), 0, Math.PI * 2);
                cr.stroke();
            } finally {
                cr.$dispose();
            }
        });

        Main.layoutManager.uiGroup.add_child(halo);
        this._halo = halo;
        this._haloProgress = 0;

        const [px0, py0] = global.get_pointer();
        halo.set_position(Math.round(px0 - HALO_SIZE / 2), Math.round(py0 - HALO_SIZE / 2));
        halo.queue_repaint();

        const startMs = GLib.get_monotonic_time() / 1000;
        const durationMs = 760;
        this._haloAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (this._destroyed || !this._halo) {
                this._haloAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const elapsed = (GLib.get_monotonic_time() / 1000) - startMs;
            this._haloProgress = Math.min(1, elapsed / durationMs);
            const [px, py] = global.get_pointer();
            this._halo.set_position(Math.round(px - HALO_SIZE / 2), Math.round(py - HALO_SIZE / 2));
            this._halo.queue_repaint();
            if (this._haloProgress >= 1) {
                this._haloAnimId = 0;
                this._stopHalo();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopHalo() {
        if (this._haloAnimId) {
            GLib.source_remove(this._haloAnimId);
            this._haloAnimId = 0;
        }
        if (this._halo) {
            try { this._halo.destroy(); } catch (_e) {}
            this._halo = null;
        }
    }

    // ── Anel sutil de clique (Keycaster) ─────────────────────────────────────
    _spawnClickRing(px, py, isRight) {
        if (this._clickRings.size >= 4) return;
        let prog = 0;
        const ring = new St.DrawingArea({
            width: CLICK_RING_SIZE,
            height: CLICK_RING_SIZE,
            x: Math.round(px - CLICK_RING_SIZE / 2),
            y: Math.round(py - CLICK_RING_SIZE / 2),
            reactive: false,
        });
        ring.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const alpha = Math.max(0, 1 - prog);
                const r = 6 + prog * 24;
                if (isRight)
                    cr.setSourceRGBA(1.0, 0.62, 0.04, alpha * 0.88);
                else
                    cr.setSourceRGBA(0.39, 0.82, 1.0, alpha * 0.88);
                cr.setLineWidth(2.4);
                cr.arc(CLICK_RING_SIZE / 2, CLICK_RING_SIZE / 2, r, 0, Math.PI * 2);
                cr.stroke();
            } finally {
                cr.$dispose();
            }
        });
        Main.layoutManager.uiGroup.add_child(ring);
        const startMs = GLib.get_monotonic_time() / 1000;
        const item = {ring, tid: 0};
        this._clickRings.add(item);
        ring.queue_repaint();

        item.tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            prog = Math.min(1, ((GLib.get_monotonic_time() / 1000) - startMs) / 300);
            if (this._destroyed || prog >= 1) {
                item.tid = 0;
                this._clickRings.delete(item);
                try { ring.destroy(); } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            }
            ring.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ── Pílula Control Center Glass de Keycaps ───────────────────────────────
    _showKeycaps(caps) {
        if (this._destroyed || this._locked || !caps.length) return;
        if (!this._kcPill) {
            const pill = new St.BoxLayout({
                style_class: 'sd-keycaster-pill',
                reactive: false,
            });
            const box = new St.BoxLayout({style_class: 'sd-keycaster-caps'});
            pill.add_child(box);
            Main.layoutManager.uiGroup.add_child(pill);
            this._kcPill = pill;
            this._kcBox = box;
            try {
                this._kcBlur = new RoundedBlur(pill, 16, {blurRadius: 24, brightness: 0.86});
            } catch (_e) {}
            pill.connect('notify::allocation', () => this._layoutKeycaster());
        }

        this._kcBox.destroy_all_children();
        caps.forEach((cap, idx) => {
            if (idx > 0) {
                this._kcBox.add_child(new St.Label({
                    text: '+',
                    style_class: 'sd-keycaster-plus',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            this._kcBox.add_child(new St.Label({
                text: cap,
                style_class: 'sd-keycaster-cap',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        });

        this._kcPill.remove_all_transitions();
        this._kcPill.visible = true;
        this._kcPill.opacity = 255;
        this._layoutKeycaster();

        if (this._kcHideId) {
            GLib.source_remove(this._kcHideId);
            this._kcHideId = 0;
        }
        this._kcHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1800, () => {
            this._kcHideId = 0;
            if (this._kcPill) {
                this._kcPill.ease({
                    opacity: 0,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => this._hideKeycaster(),
                });
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _layoutKeycaster() {
        if (!this._kcPill || !this._kcPill.get_stage()) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const [, natW] = this._kcPill.get_preferred_width(-1);
        const [, natH] = this._kcPill.get_preferred_height(-1);
        const w = Math.max(60, Math.round(natW));
        const h = Math.max(36, Math.round(natH));
        const x = Math.round(mon.x + (mon.width - w) / 2);
        const y = Math.round(mon.y + mon.height - h - 96);
        this._kcPill.set_position(x, y);
        this._kcBlur?.layout(x, y, w, h);
    }

    _hideKeycaster() {
        if (this._kcHideId) {
            GLib.source_remove(this._kcHideId);
            this._kcHideId = 0;
        }
        if (this._kcBlur) {
            try { this._kcBlur.destroy(); } catch (_e) {}
            this._kcBlur = null;
        }
        if (this._kcPill) {
            try { this._kcPill.destroy(); } catch (_e) {}
            this._kcPill = null;
            this._kcBox = null;
        }
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (locked) {
            this._stopHalo();
            this._hideKeycaster();
        }
        this._syncActive();
    }

    destroy() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._stageCapId) {
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }
        this._stopHalo();
        this._hideKeycaster();
        for (const it of [...this._clickRings]) {
            if (it.tid) GLib.source_remove(it.tid);
            try { it.ring.destroy(); } catch (_e) {}
        }
        this._clickRings.clear();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
