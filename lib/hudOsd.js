// HUD / OSD Redesenhado (gnome-blur): substitui o quadrado cinza padrão do GNOME
// por uma pílula minimalista translúcida para Volume, Brilho, Teclado e Mídia.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

export class HudOsdController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._origShow = null;
        this._wrapper = null;

        this._wrap = null;
        this._blur = null;
        this._icon = null;
        this._titleLbl = null;
        this._pctLbl = null;
        this._bar = null;
        this._level = 0;
        this._hideId = 0;
        this._lastCallMs = 0;
        this._lastKey = '';
        this._suppressVolumeUntilMs = 0;
    }

    suppressVolumeBriefly(ms = 3200) {
        const now = Math.floor(GLib.get_monotonic_time() / 1000);
        this._suppressVolumeUntilMs = Math.max(this._suppressVolumeUntilMs, now + ms);
    }

    enable() {
        this._destroyed = false;
        this._patch();
        this._settings.connectObject('changed::hud-osd-enabled', () => this._syncPatch(), this);
    }

    _syncPatch() {
        if (this._settings.get_boolean('hud-osd-enabled'))
            this._patch();
        else
            this._unpatch();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this._hide(false);
    }

    _patch() {
        if (this._wrapper || !Main.osdWindowManager || typeof Main.osdWindowManager._showOsdWindow !== 'function')
            return;
        if (!this._settings.get_boolean('hud-osd-enabled'))
            return;

        // Captura orig e wrapper em closure para nunca quebrar se outra extensão encadear o hook
        const orig = Main.osdWindowManager._showOsdWindow;
        const wrapper = (monitorIndex, icon, label, level, maxLevel) => {
            try {
                if (!this._destroyed && !this._locked && !Main.sessionMode.isLocked &&
                    this._settings.get_boolean('hud-osd-enabled')) {
                    this._showCustom(icon, label, level, maxLevel);
                    return;
                }
            } catch (e) {
                console.error(`[meny] hudOsd: ${e.message}`);
            }
            return orig.call(Main.osdWindowManager, monitorIndex, icon, label, level, maxLevel);
        };
        this._origShow = orig;
        this._wrapper = wrapper;
        Main.osdWindowManager._showOsdWindow = wrapper;
    }

    _unpatch() {
        if (this._wrapper && Main.osdWindowManager) {
            if (Main.osdWindowManager._showOsdWindow === this._wrapper && this._origShow)
                Main.osdWindowManager._showOsdWindow = this._origShow;
            this._origShow = null;
            this._wrapper = null;
        }
        this._hide(false);
    }

    _ensureActor() {
        if (this._wrap) return;
        const wrap = new St.BoxLayout({
            style_class: 'sd-hud-pill',
            reactive: false,
            visible: false,
        });
        this._icon = new St.Icon({icon_size: 18, style_class: 'sd-hud-icon', y_align: Clutter.ActorAlign.CENTER});
        wrap.add_child(this._icon);

        const mid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-hud-mid'});
        const topRow = new St.BoxLayout({x_expand: true});
        this._titleLbl = new St.Label({text: '', style_class: 'sd-hud-label', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._pctLbl = new St.Label({text: '', style_class: 'sd-hud-pct', y_align: Clutter.ActorAlign.CENTER});
        topRow.add_child(this._titleLbl);
        topRow.add_child(this._pctLbl);
        mid.add_child(topRow);

        this._bar = new St.DrawingArea({width: 196, height: 6, style_class: 'sd-hud-bar'});
        this._bar.connect('repaint', area => this._drawBar(area));
        mid.add_child(this._bar);
        wrap.add_child(mid);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        try {
            this._blur = new RoundedBlur(wrap, 18, {blurRadius: 24, brightness: 0.90});
            this._blur._root.visible = false;
        } catch (_e) {}
    }

    _showCustom(icon, label, level, maxLevel) {
        // Deduplica chamadas simultâneas para múltiplos monitores
        const now = Math.floor(GLib.get_monotonic_time() / 1000);
        const iconStr = icon?.to_string?.() ?? '';
        if (/audio-volume/i.test(iconStr) && now < this._suppressVolumeUntilMs)
            return;
        const key = `${iconStr}|${label ?? ''}|${level ?? ''}`;
        if (key === this._lastKey && now - this._lastCallMs < 55)
            return;
        this._lastKey = key;
        this._lastCallMs = now;

        this._ensureActor();
        if (icon)
            this._icon.gicon = icon;
        else
            this._icon.icon_name = 'audio-volume-high-symbolic';

        const hasLevel = typeof level === 'number' && Number.isFinite(level);
        const max = typeof maxLevel === 'number' && maxLevel > 0 ? maxLevel : 1;
        const frac = hasLevel ? Math.max(0, Math.min(1.5, level / max)) : 0;
        this._level = frac;

        // Subtítulo inteligente: detecta Volume + Galaxy Buds conectados!
        let title = (label ?? '').trim();
        if (!title) {
            if (/audio-volume/i.test(iconStr)) {
                const buds = global._shelldeck?.galaxy?.state?.buds;
                title = buds?.connected
                    ? (buds.ancMode ? `${buds.name || 'Buds'} · ${String(buds.ancMode).toUpperCase()}` : (buds.name || 'Volume'))
                    : 'Volume';
            } else if (/brightness/i.test(iconStr)) {
                title = 'Brilho da tela';
            } else if (/keyboard/i.test(iconStr)) {
                title = 'Luz do teclado';
            } else if (/microphone/i.test(iconStr)) {
                title = 'Microfone';
            } else {
                title = 'Sistema';
            }
        }
        this._titleLbl.text = title;
        this._pctLbl.text = hasLevel ? `${Math.round(frac * 100)}%` : '';
        this._pctLbl.visible = hasLevel;
        this._bar.visible = hasLevel;
        if (hasLevel) this._bar.queue_repaint();

        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            const w = 264;
            this._wrap.width = w;
            const [, natH] = this._wrap.get_preferred_height(w);
            const h = Math.max(44, Math.round(natH));
            const pos = this._settings.get_string('hud-osd-position') || 'top';
            let x = Math.round(mon.x + (mon.width - w) / 2);
            let y = Math.round(mon.y + (Main.panel?.height ?? 32) + 48);
            if (pos === 'bottom')
                y = Math.round(mon.y + mon.height - h - 104);
            else if (pos === 'right') {
                x = Math.round(mon.x + mon.width - w - 24);
                y = Math.round(mon.y + (mon.height - h) / 2);
            }
            this._wrap.set_position(x, y);
            this._blur?.layout(x, y, w, h);
        }

        this._wrap.remove_all_transitions();
        if (!this._wrap.visible) {
            this._wrap.visible = true;
            if (this._blur?._root) this._blur._root.visible = true;
            this._wrap.set({opacity: 0, scale_x: 0.94, scale_y: 0.94});
            this._wrap.set_pivot_point(0.5, 0.5);
            this._wrap.ease({opacity: 255, scale_x: 1, scale_y: 1, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
        } else {
            this._wrap.opacity = 255;
            this._wrap.scale_x = 1;
            this._wrap.scale_y = 1;
        }

        if (this._hideId)
            GLib.source_remove(this._hideId);
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1650, () => {
            this._hideId = 0;
            this._hide(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hide(animate = true) {
        if (!this._wrap?.visible) return;
        this._wrap.remove_all_transitions();
        if (!animate) {
            this._wrap.visible = false;
            if (this._blur?._root) this._blur._root.visible = false;
            return;
        }
        this._wrap.ease({
            opacity: 0,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._destroyed && !this._hideId && this._wrap) {
                    this._wrap.visible = false;
                    if (this._blur?._root) this._blur._root.visible = false;
                }
            },
        });
    }

    _drawBar(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = h / 2;
        const pill = pw => {
            const rw = Math.max(h, Math.min(w, pw));
            cr.newSubPath();
            cr.arc(rw - r, r, r, -Math.PI / 2, Math.PI / 2);
            cr.arc(r, r, r, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
        };
        pill(w);
        cr.setSourceRGBA(1, 1, 1, 0.14);
        cr.fill();

        if (this._level > 0.005) {
            pill(w * Math.min(1, this._level));
            const grad = new Cairo.LinearGradient(0, 0, w, 0);
            if (this._level > 1.0) {
                grad.addColorStopRGBA(0, 1.0, 0.62, 0.14, 0.96);
                grad.addColorStopRGBA(1, 1.0, 0.32, 0.28, 0.96);
            } else {
                grad.addColorStopRGBA(0, 0.78, 0.88, 1.0, 0.92);
                grad.addColorStopRGBA(1, 0.39, 0.82, 1.0, 0.98);
            }
            cr.setSource(grad);
            cr.fill();
        }
        cr.$dispose();
    }

    destroy() {
        this._destroyed = true;
        this._unpatch();
        if (this._hideId) {
            GLib.source_remove(this._hideId);
            this._hideId = 0;
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }
}
