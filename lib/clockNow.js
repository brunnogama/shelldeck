// Relógio "Now" Contextual — micro-aviso discreto ao lado do relógio da Topbar
// que só aparece quando algo realmente importa: próxima reunião em <= 15 min ou bateria <= 20%.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class ClockNowController {
    constructor(settings) {
        this._settings = settings;
        this._label = null;
        this._pollId = 0;
        this._locked = false;
        this._destroyed = false;
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject(
            'changed::clock-now-enabled', () => this._syncState(),
            this
        );
        Main.overview.connectObject(
            'showing', () => this._setHidden(),
            'hidden', () => this._refresh(),
            this
        );
        this._syncState();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._stopPoll();
            this._setHidden();
        } else {
            this._syncState();
        }
    }

    _syncState() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked) {
            this._stopPoll();
            this._setHidden();
            return;
        }
        if (!this._settings?.get_boolean('clock-now-enabled')) {
            this._stopPoll();
            this._removeLabel();
            return;
        }
        this._ensureLabel();
        this._refresh();
        if (!this._pollId) {
            this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
                if (this._destroyed || this._locked || Main.sessionMode.isLocked) {
                    this._pollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._refresh();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _ensureLabel() {
        if (this._label && this._label.get_stage())
            return true;
        this._removeLabel();
        const dm = Main.panel?.statusArea?.dateMenu;
        const clockDisp = dm?._clockDisplay;
        const parent = clockDisp?.get_parent?.();
        if (!parent)
            return false;
        const lbl = new St.Label({
            text: '',
            style_class: 'sd-clock-now-pill',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        parent.insert_child_above(lbl, clockDisp);
        this._label = lbl;
        return true;
    }

    _setHidden() {
        if (this._label)
            this._label.visible = false;
    }

    _getNextMeetingSnippet() {
        try {
            const dm = Main.panel?.statusArea?.dateMenu;
            const src = dm?._eventsItem?._eventSource;
            if (!src?.getEvents)
                return null;
            const now = new Date();
            const soon = new Date(now.getTime() + 16 * 60_000);
            const events = src.getEvents(now, soon) ?? [];
            let best = null;
            let bestDiff = Infinity;
            for (const ev of events) {
                if (!ev?.date || ev.allDay)
                    continue;
                const diffMs = ev.date.getTime() - now.getTime();
                if (diffMs >= -60_000 && diffMs <= 15 * 60_000 && diffMs < bestDiff) {
                    bestDiff = diffMs;
                    best = ev;
                }
            }
            if (!best)
                return null;
            const mins = Math.max(0, Math.round(bestDiff / 60_000));
            const summary = (best.summary || 'Reunião').trim().slice(0, 22);
            const text = mins <= 1 ? `Agora: ${summary}` : `Em ${mins}m: ${summary}`;
            return {text, cls: 'sd-clock-now-event'};
        } catch (_e) {
            return null;
        }
    }

    _getLowBatterySnippet() {
        try {
            const qs = Main.panel?.statusArea?.quickSettings;
            const proxy = qs?._system?._indicator?._proxy ?? qs?._system?._systemItem?._powerToggle?._proxy;
            if (!proxy || !proxy.IsPresent)
                return null;
            // UPower DeviceState: 2 = DISCHARGING
            if (proxy.State !== 2)
                return null;
            const pct = Math.round(proxy.Percentage ?? 100);
            if (pct > 20 || pct <= 0)
                return null;
            return {
                text: `Bateria ${pct}%`,
                cls: pct <= 10 ? 'sd-clock-now-crit' : 'sd-clock-now-warn',
            };
        } catch (_e) {
            return null;
        }
    }

    _refresh() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked || Main.overview.visible) {
            this._setHidden();
            return;
        }
        if (!this._settings?.get_boolean('clock-now-enabled')) {
            this._setHidden();
            return;
        }
        if (!this._ensureLabel())
            return;

        const snippet = this._getNextMeetingSnippet() ?? this._getLowBatterySnippet();
        if (!snippet) {
            this._label.visible = false;
            return;
        }
        this._label.text = snippet.text;
        this._label.remove_style_class_name('sd-clock-now-event');
        this._label.remove_style_class_name('sd-clock-now-warn');
        this._label.remove_style_class_name('sd-clock-now-crit');
        this._label.add_style_class_name(snippet.cls);
        this._label.visible = true;
    }

    _stopPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _removeLabel() {
        if (this._label) {
            try { this._label.destroy(); } catch (_e) {}
            this._label = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopPoll();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        this._removeLabel();
    }
}
