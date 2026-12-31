// Avisos Contextuais ("Now") na área dinâmica da Topbar (Live Pill):
// Exibe próxima reunião (≤ 15 min) ou bateria baixa (≤ 20%, apenas se o applet
// de Energia não estiver ativo na barra, evitando duplicação).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export class ClockNowController {
    constructor(settings, getLivePill = null) {
        this._settings = settings;
        this._getLivePill = getLivePill;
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
            'changed::applets', () => this._refresh(),
            this
        );
        Main.overview.connectObject(
            'showing', () => this._clearLivePill(),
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
            this._clearLivePill();
        } else {
            this._syncState();
        }
    }

    _syncState() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked) {
            this._stopPoll();
            this._clearLivePill();
            return;
        }
        if (!this._settings?.get_boolean('clock-now-enabled')) {
            this._stopPoll();
            this._clearLivePill();
            return;
        }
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

    _livePill() {
        return this._getLivePill?.() ?? global._shelldeck?.livePill ?? null;
    }

    _clearLivePill() {
        try { this._livePill()?.setContextual?.(null); } catch (_e) {}
    }

    _isScreenSharing() {
        const qs = Main.panel?.statusArea?.quickSettings;
        return Boolean(
            global._shelldeck?.screenShareGuard?._isSharingNow?.() ||
            qs?._remoteAccess?.visible ||
            qs?._screenRecording?.visible
        );
    }

    _hasPowerAppletOnBar() {
        try {
            const applets = this._settings?.get_strv('applets') ?? [];
            return applets.includes('power');
        } catch (_e) {
            return true;
        }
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
            const summary = sharing ? 'Reunião' : (best.summary || 'Reunião').trim().slice(0, 24);
            return {
                icon: 'x-office-calendar-symbolic',
                title: summary,
                meta: mins <= 1 ? 'Agora' : `Em ${mins}m`,
                color: '#64d2ff',
                onClick: () => {
                    try { Main.panel?.statusArea?.dateMenu?.menu?.toggle?.(); } catch (_e) {}
                },
            };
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
        // Evita duplicação: se o applet de Energia já está visível na barra, não repete a bateria
        if (this._hasPowerAppletOnBar())
            return null;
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
            if (!proxy || proxy.IsPresent === undefined)
                this._pollUpowerAsync();

            // UPower DeviceState: 2 = DISCHARGING
            if (!present || state !== 2 || pct > 20 || pct <= 0)
                return null;
            return {
                icon: pct <= 10 ? 'battery-level-10-symbolic' : 'battery-level-20-symbolic',
                title: 'Bateria baixa',
                meta: `${pct}%`,
                color: pct <= 10 ? '#ff453a' : '#ff9f0a',
                onClick: null,
            };
        } catch (_e) {
            return null;
        }
    }

    _refresh() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked || Main.overview.visible) {
            this._clearLivePill();
            return;
        }
        if (!this._settings?.get_boolean('clock-now-enabled')) {
            this._clearLivePill();
            return;
        }

        const snippet = this._getNextMeetingSnippet() ?? this._getLowBatterySnippet();
        try {
            this._livePill()?.setContextual?.(snippet);
        } catch (_e) {}
    }

    _stopPoll() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopPoll();
        this._clearLivePill();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        const qs = Main.panel?.statusArea?.quickSettings;
        try { qs?._remoteAccess?.disconnectObject?.(this); } catch (_e) {}
        try { qs?._screenRecording?.disconnectObject?.(this); } catch (_e) {}
    }
}
