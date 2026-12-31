// Relógio "Now" Contextual — micro-aviso discreto ao lado do relógio da Topbar
// que só aparece quando algo realmente importa: próxima reunião em <= 15 min ou bateria <= 20%.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class ClockNowController {
    constructor(settings) {
        this._settings = settings;
        this._label = null;
        this._pollId = 0;
        this._batState = null; // {present, state, pct}
        this._upowerPending = false;
        this._lastUpowerPollMs = 0;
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
        const qs = Main.panel?.statusArea?.quickSettings;
        qs?._remoteAccess?.connectObject?.('notify::visible', () => this._refresh(), this);
        qs?._screenRecording?.connectObject?.('notify::visible', () => this._refresh(), this);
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
        try {
            if (this._label && this._label.get_stage())
                return true;
        } catch (_e) {
            this._label = null;
        }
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
        lbl.connect('destroy', () => {
            if (this._label === lbl)
                this._label = null;
        });
        parent.insert_child_above(lbl, clockDisp);
        this._label = lbl;
        return true;
    }

    _setHidden() {
        if (this._label) {
            try { this._label.visible = false; } catch (_e) { this._label = null; }
        }
    }

    _isScreenSharing() {
        const qs = Main.panel?.statusArea?.quickSettings;
        return Boolean(
            global._shelldeck?.screenShareGuard?._isSharingNow?.() ||
            qs?._remoteAccess?.visible ||
            qs?._screenRecording?.visible
        );
    }

    _getNextMeetingSnippet() {
        try {
            const dm = Main.panel?.statusArea?.dateMenu;
            const src = dm?._calendar?._eventSource ?? dm?._eventsItem?._eventSource;
            const now = new Date();
            const soon = new Date(now.getTime() + 16 * 60_000);

            let events = [];
            if (src?.getEvents)
                events = src.getEvents(now, soon) ?? [];
            if (!events.length) {
                const agendaEvs = global._shelldeck?.getAgendaEvents?.() ?? [];
                events = agendaEvs.map(e => ({
                    date: e.start instanceof Date ? e.start : (e.date instanceof Date ? e.date : null),
                    summary: e.summary || e.title || 'Reunião',
                    allDay: Boolean(e.allDay),
                }));
            }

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
            const sharing = this._isScreenSharing();
            const summary = sharing ? 'Reunião' : (best.summary || 'Reunião').trim().slice(0, 20);
            const text = mins <= 1 ? `Agora: ${summary}` : `Em ${mins}m: ${summary}`;
            return {text, cls: 'sd-clock-now-event'};
        } catch (_e) {
            return null;
        }
    }

    _pollUpowerAsync() {
        const now = Date.now();
        if (this._upowerPending || (now - this._lastUpowerPollMs) < 25_000)
            return;
        this._upowerPending = true;
        this._lastUpowerPollMs = now;
        try {
            Gio.DBus.system.call(
                'org.freedesktop.UPower',
                '/org/freedesktop/UPower/devices/DisplayDevice',
                'org.freedesktop.DBus.Properties',
                'GetAll',
                new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']),
                null,
                Gio.DBusCallFlags.NONE,
                1500,
                null,
                (conn, res) => {
                    this._upowerPending = false;
                    if (this._destroyed)
                        return;
                    try {
                        const [props] = conn.call_finish(res).recursiveUnpack();
                        const next = {
                            present: Boolean(props?.IsPresent),
                            state: Number(props?.State ?? 0),
                            pct: Math.round(Number(props?.Percentage ?? 100)),
                        };
                        const prev = this._batState;
                        const changed = !prev || prev.present !== next.present ||
                            prev.state !== next.state || prev.pct !== next.pct;
                        this._batState = next;
                        if (changed)
                            this._refresh();
                    } catch (_e) {}
                }
            );
        } catch (_e) {
            this._upowerPending = false;
        }
    }

    _getLowBatterySnippet() {
        try {
            let present = false;
            let state = 0;
            let pct = 100;

            const qs = Main.panel?.statusArea?.quickSettings;
            const proxy = qs?._system?._indicator?._proxy ?? qs?._system?._systemItem?._powerToggle?._proxy;
            if (proxy && proxy.IsPresent !== undefined) {
                present = Boolean(proxy.IsPresent);
                state = Number(proxy.State ?? 0);
                pct = Math.round(Number(proxy.Percentage ?? 100));
            } else if (this._batState) {
                ({present, state, pct} = this._batState);
            }
            // Mantém fallback UPower D-Bus atualizado caso o proxy privado não exista
            if (!proxy || proxy.IsPresent === undefined)
                this._pollUpowerAsync();

            // UPower DeviceState: 2 = DISCHARGING
            if (!present || state !== 2 || pct > 20 || pct <= 0)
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
        const qs = Main.panel?.statusArea?.quickSettings;
        try { qs?._remoteAccess?.disconnectObject?.(this); } catch (_e) {}
        try { qs?._screenRecording?.disconnectObject?.(this); } catch (_e) {}
        this._removeLabel();
    }
}
