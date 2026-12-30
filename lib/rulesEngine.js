// ShellDeck Rules — Motor de Automações Contextuais (SE → ENTÃO) orientado a eventos
// 1. Modo Reunião Automático: detecta chamadas ativas (Google Meet, Zoom Meeting, Teams, Jitsi)
//    inclusive ao mudar título de aba (`notify::title`) → pausa mídia MPRIS + ativa DND e restaura ao sair.
// 2. Foco Automático por App: ativa Focus Cinema (`setFocusOverride(..., 'rules')`) ao focar apps configurados.
// 3. Modo Ultrawide Automático (opt-in): detecta monitor >= 21:9 → aplica Snap Zones 3 Colunas (e restaura).
// 4. Economia Inteligente de Bateria: UPower D-Bus <= limiar descarregando → ativa power-saver (e restaura ao plugar).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Casamento estrito para chamadas ATIVAS (evita disparar em páginas iniciais ou apps só abertos)
const ACTIVE_MEETING_TITLE_PATTERNS = [
    /^Meet\s*[-–—]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i,              // Google Meet em chamada
    /^Zoom Meeting\b/i,                                           // Zoom em chamada ativa
    /^(Reunião|Meeting|Call)\b.*\|.*Microsoft Teams/i,            // Teams em chamada ativa
    /^.+\s*\|\s*Jitsi Meet\b/i,                                   // Jitsi em sala ativa (exige nome da sala)
    /\bCisco Webex Meetings?\b.*\b(Meeting|Reunião)\b/i,          // Webex em chamada
];

const MPRIS_IFACE = 'org.mpris.MediaPlayer2.Player';
const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_DISPLAY_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const UPOWER_DEV_IFACE = 'org.freedesktop.UPower.Device';
const PP_ENDPOINTS = [
    ['org.freedesktop.UPower.PowerProfiles', '/org/freedesktop/UPower/PowerProfiles'],
    ['net.hadess.PowerProfiles', '/net/hadess/PowerProfiles'],
];

export function isMeetingTitle(title) {
    const t = (title ?? '').trim();
    if (!t)
        return false;
    return ACTIVE_MEETING_TITLE_PATTERNS.some(re => re.test(t));
}

function isMeetingWindow(win) {
    if (!win || win.minimized)
        return false;
    return isMeetingTitle(win.get_title?.() || '');
}

function normalizeAppToken(s) {
    return (s ?? '').trim().toLowerCase().replace(/\.desktop$/, '');
}

export class RulesEngineController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;

        this._notifSettings = null;
        this._evalId = 0;
        this._trackedWins = new Map(); // Meta.Window -> owner object

        // Estado das regras (para reversão limpa)
        this._inMeeting = false;
        this._dndByRule = false;
        this._focusByRule = false;
        this._ultrawideActive = false;
        this._prevSnapLayout = null;
        this._lowBatteryActive = false;
        this._prevPowerProfile = null;
        this._upowerSubId = 0;
        this._lastFlashTs = new Map();
    }

    enable() {
        try {
            this._notifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        } catch (_e) {
            this._notifSettings = null;
        }

        // Rastreia notify::title das janelas já abertas e das novas (detecta entrada/saída em abas de Meet)
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (win)
                this._trackWindowTitle(win);
        }

        global.display.connectObject(
            'notify::focus-window', () => this._scheduleEval(),
            'window-created', (_d, win) => {
                if (win)
                    this._trackWindowTitle(win);
                this._scheduleEval();
            },
            this
        );
        global.window_manager.connectObject(
            'destroy', () => this._scheduleEval(),
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._evalUltrawide(),
            this
        );

        const RULE_KEYS = [
            'rules-engine-enabled',
            'rules-meeting-auto',
            'rules-focus-app-enabled',
            'rules-focus-apps',
            'rules-ultrawide-enabled',
            'rules-low-battery-enabled',
            'rules-low-battery-pct',
        ];
        this._settings.connectObject(
            ...RULE_KEYS.flatMap(k => [`changed::${k}`, () => this._onSettingsChanged()]),
            this
        );

        this._subscribeUPower();
        this._scheduleEval();
        this._evalUltrawide();
        this._queryBatteryNow();
    }

    _trackWindowTitle(win) {
        if (this._destroyed || !win || this._trackedWins.has(win))
            return;
        const entry = {owner: {}, wasMeeting: isMeetingWindow(win)};
        this._trackedWins.set(win, entry);
        const onChange = () => {
            const nowMeeting = isMeetingWindow(win);
            if (nowMeeting !== entry.wasMeeting) {
                entry.wasMeeting = nowMeeting;
                this._scheduleEval();
            }
        };
        win.connectObject(
            'notify::title', onChange,
            'notify::minimized', onChange,
            'unmanaged', () => this._untrackWindowTitle(win),
            entry.owner
        );
    }

    _untrackWindowTitle(win) {
        const entry = this._trackedWins.get(win);
        if (!entry)
            return;
        this._trackedWins.delete(win);
        try { win.disconnectObject(entry.owner); } catch (_e) {}
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (!this._locked)
            this._scheduleEval();
    }

    _enabled() {
        return !this._destroyed && this._settings.get_boolean('rules-engine-enabled');
    }

    _flashRule(key, icon, title, meta, color = '#64d2ff', secs = 4) {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        const pill = global._shelldeck?.livePill;
        if (!pill?.flash)
            return;
        const now = Date.now();
        if (now - (this._lastFlashTs.get(key) ?? 0) < 3500)
            return;
        this._lastFlashTs.set(key, now);
        pill.flash(icon, title, meta, color, secs);
        try { global._shelldeck?.edgeGlow?.pulse?.(color, {duration: 1050, source: 'rules'}); } catch (_e) {}
    }

    _onSettingsChanged() {
        if (!this._enabled()) {
            this._revertAll();
            return;
        }
        if (!this._settings.get_boolean('rules-meeting-auto') && this._inMeeting)
            this._exitMeetingMode(false);
        if (!this._settings.get_boolean('rules-focus-app-enabled') && this._focusByRule)
            this._setRuleFocus(false);
        if (!this._settings.get_boolean('rules-ultrawide-enabled') && this._ultrawideActive)
            this._exitUltrawideMode();
        if (!this._settings.get_boolean('rules-low-battery-enabled') && this._lowBatteryActive)
            this._exitLowBatteryMode(false);

        this._scheduleEval();
        this._evalUltrawide();
        this._queryBatteryNow();
    }

    _scheduleEval() {
        if (this._destroyed || this._evalId)
            return;
        this._evalId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 450, () => {
            this._evalId = 0;
            if (!this._destroyed && !this._locked) {
                this._evalMeeting();
                this._evalFocusApp();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Regra 1: Modo Reunião Automático ───────────────────────────────────
    _evalMeeting() {
        if (!this._enabled() || !this._settings.get_boolean('rules-meeting-auto')) {
            if (this._inMeeting)
                this._exitMeetingMode(false);
            return;
        }
        let hasMeeting = false;
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (isMeetingWindow(win)) {
                hasMeeting = true;
                break;
            }
        }
        if (hasMeeting && !this._inMeeting)
            this._enterMeetingMode();
        else if (!hasMeeting && this._inMeeting)
            this._exitMeetingMode(true);
    }

    _enterMeetingMode() {
        this._inMeeting = true;
        this._pauseAllMpris();
        let dndChanged = false;
        if (this._notifSettings && this._notifSettings.get_boolean('show-banners')) {
            try {
                this._notifSettings.set_boolean('show-banners', false);
                this._dndByRule = true;
                dndChanged = true;
            } catch (_e) {}
        }
        const meta = dndChanged ? 'Mídia pausada · DND ativado' : 'Mídia pausada';
        this._flashRule('meeting-on', 'camera-video-symbolic', 'Modo Reunião', meta, '#ff453a', 4);
    }

    _exitMeetingMode(notify = true) {
        this._inMeeting = false;
        if (this._dndByRule && this._notifSettings) {
            this._dndByRule = false;
            const pomo = !this._destroyed
                ? global._shelldeck?.manager?.applets?.find(a => a.appletId === 'pomodoro')
                : null;
            if (pomo?._running && this._settings.get_boolean('pomodoro-dnd')) {
                // Transfere a posse do DND para o Pomodoro restaurar ao concluir o bloco
                pomo._dndByMe = true;
            } else {
                try { this._notifSettings.set_boolean('show-banners', true); } catch (_e) {}
            }
        }
        if (notify)
            this._flashRule('meeting-off', 'emblem-ok-symbolic', 'Reunião encerrada', 'Modo normal restaurado', '#30d158', 3);
    }

    _pauseAllMpris() {
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames',
            null, null, Gio.DBusCallFlags.NONE, 1500, null, (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [names] = conn.call_finish(res).deep_unpack();
                    const players = names.filter(n => n.startsWith('org.mpris.MediaPlayer2.') && !n.includes('playerctld'));
                    for (const bus of players.slice(0, 6)) {
                        Gio.DBus.session.call(
                            bus, '/org/mpris/MediaPlayer2', MPRIS_IFACE, 'Pause',
                            null, null, Gio.DBusCallFlags.NONE, 1500, null, null
                        );
                    }
                } catch (_e) {}
            }
        );
    }

    // ── Regra 2: Focus Cinema Automático por App ───────────────────────────
    _evalFocusApp() {
        if (!this._enabled() || !this._settings.get_boolean('rules-focus-app-enabled')) {
            if (this._focusByRule)
                this._setRuleFocus(false);
            return;
        }
        const rawList = this._settings.get_strv('rules-focus-apps') ?? [];
        const wanted = new Set(rawList.map(normalizeAppToken).filter(Boolean));
        if (!wanted.size) {
            if (this._focusByRule)
                this._setRuleFocus(false);
            return;
        }
        const win = global.display.get_focus_window();
        const candidates = [
            normalizeAppToken(win?.get_wm_class_instance?.()),
            normalizeAppToken(win?.get_wm_class?.()),
            normalizeAppToken(win?.get_gtk_application_id?.()),
        ].filter(Boolean);

        const match = candidates.some(c => {
            if (wanted.has(c))
                return true;
            for (const w of wanted) {
                if (w.length >= 3 && (c === w || c.endsWith(`.${w}`)))
                    return true;
            }
            return false;
        });

        if (match && !this._focusByRule)
            this._setRuleFocus(true);
        else if (!match && this._focusByRule)
            this._setRuleFocus(false);
    }

    _setRuleFocus(on) {
        this._focusByRule = Boolean(on);
        try {
            global._shelldeck?.workspaceEnv?.setFocusOverride?.(this._focusByRule, 'rules');
        } catch (_e) {}
    }

    // ── Regra 3: Modo Ultrawide Automático (opt-in) ────────────────────────
    _evalUltrawide() {
        if (!this._enabled() || !this._settings.get_boolean('rules-ultrawide-enabled')) {
            if (this._ultrawideActive)
                this._exitUltrawideMode();
            return;
        }
        const hasUltrawide = Main.layoutManager.monitors.some(m =>
            m && m.height > 0 && (m.width / m.height) >= 2.1
        );
        if (hasUltrawide && !this._ultrawideActive) {
            this._ultrawideActive = true;
            try {
                const cur = this._settings.get_string('snap-zones-layout');
                if (cur === '50-50') {
                    this._prevSnapLayout = cur;
                    this._settings.set_string('snap-zones-layout', '3cols');
                    this._flashRule('uw-on', 'video-display-symbolic', 'Ultrawide detectado', 'Snap Zones 3 Colunas ativo', '#38bdf8', 4);
                }
            } catch (_e) {}
        } else if (!hasUltrawide && this._ultrawideActive) {
            this._exitUltrawideMode();
        }
    }

    _exitUltrawideMode() {
        this._ultrawideActive = false;
        if (this._prevSnapLayout) {
            const prev = this._prevSnapLayout;
            this._prevSnapLayout = null;
            try { this._settings.set_string('snap-zones-layout', prev); } catch (_e) {}
        }
    }

    // ── Regra 4: Economia Inteligente de Bateria (UPower D-Bus) ────────────
    _subscribeUPower() {
        try {
            this._upowerSubId = Gio.DBus.system.signal_subscribe(
                UPOWER_BUS,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                UPOWER_DISPLAY_PATH,
                UPOWER_DEV_IFACE,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _sig, params) => {
                    if (this._destroyed)
                        return;
                    try {
                        const [, changed] = params.deep_unpack();
                        if (changed && !('Percentage' in changed) && !('State' in changed) && !('IsPresent' in changed))
                            return;
                    } catch (_e) {}
                    this._queryBatteryNow();
                }
            );
        } catch (_e) {
            this._upowerSubId = 0;
        }
    }

    _queryBatteryNow() {
        if (!this._enabled() || !this._settings.get_boolean('rules-low-battery-enabled'))
            return;
        Gio.DBus.system.call(
            UPOWER_BUS, UPOWER_DISPLAY_PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [UPOWER_DEV_IFACE]), null, Gio.DBusCallFlags.NONE, 2000, null,
            (conn, res) => {
                if (this._destroyed || !this._enabled() || !this._settings.get_boolean('rules-low-battery-enabled'))
                    return;
                try {
                    const [props] = conn.call_finish(res).deep_unpack();
                    const isPresent = Boolean(props.IsPresent?.deep_unpack?.());
                    if (!isPresent)
                        return;
                    const pct = Number(props.Percentage?.deep_unpack?.() ?? 100);
                    // UPower Device.State: 2 = discharging; qualquer outro estado (1=charging, 4=full, 5=pending-charge) indica plugado
                    const state = Number(props.State?.deep_unpack?.() ?? 0);
                    const threshold = Math.max(5, Math.min(50, this._settings.get_int('rules-low-battery-pct')));

                    if (state === 2 && pct <= threshold && !this._lowBatteryActive)
                        this._enterLowBatteryMode(Math.round(pct));
                    else if ((state !== 2 || pct > threshold + 5) && this._lowBatteryActive)
                        this._exitLowBatteryMode(state !== 2);
                } catch (_e) {}
            }
        );
    }

    _getPowerProfile(onResult, idx = 0) {
        if (idx >= PP_ENDPOINTS.length || this._destroyed) {
            onResult(null);
            return;
        }
        const [bus, path] = PP_ENDPOINTS[idx];
        Gio.DBus.system.call(
            bus, path, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [bus, 'ActiveProfile']), null, Gio.DBusCallFlags.NONE, 1500, null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [val] = conn.call_finish(res).deep_unpack();
                    const cur = val?.deep_unpack?.() ?? '';
                    if (cur) {
                        onResult(cur);
                        return;
                    }
                } catch (_e) {}
                this._getPowerProfile(onResult, idx + 1);
            }
        );
    }

    _setPowerProfile(profile, idx = 0) {
        if (!profile || idx >= PP_ENDPOINTS.length)
            return;
        const [bus, path] = PP_ENDPOINTS[idx];
        try {
            Gio.DBus.system.call(
                bus, path, 'org.freedesktop.DBus.Properties', 'Set',
                new GLib.Variant('(ssv)', [bus, 'ActiveProfile', new GLib.Variant('s', profile)]),
                null, Gio.DBusCallFlags.NONE, 1500, null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                    } catch (_e) {
                        if (!this._destroyed)
                            this._setPowerProfile(profile, idx + 1);
                    }
                }
            );
        } catch (_e) {
            this._setPowerProfile(profile, idx + 1);
        }
    }

    _enterLowBatteryMode(pct) {
        this._lowBatteryActive = true;
        this._getPowerProfile(cur => {
            if (this._destroyed || !this._lowBatteryActive)
                return;
            if (cur && cur !== 'power-saver') {
                this._prevPowerProfile = cur;
                this._setPowerProfile('power-saver');
                this._flashRule('bat-low', 'battery-level-20-symbolic', 'Economia ativada', `Bateria em ${pct}% · Modo economia`, '#ffd60a', 5);
            }
        });
    }

    _exitLowBatteryMode(notify = false) {
        this._lowBatteryActive = false;
        if (this._prevPowerProfile) {
            const prev = this._prevPowerProfile;
            this._prevPowerProfile = null;
            this._setPowerProfile(prev);
            if (notify)
                this._flashRule('bat-ok', 'battery-level-100-charged-symbolic', 'Carregador conectado', `Perfil ${prev} restaurado`, '#30d158', 3);
        }
    }

    _revertAll() {
        if (this._inMeeting)
            this._exitMeetingMode(false);
        if (this._focusByRule)
            this._setRuleFocus(false);
        if (this._ultrawideActive)
            this._exitUltrawideMode();
        if (this._lowBatteryActive)
            this._exitLowBatteryMode(false);
    }

    destroy() {
        this._destroyed = true;
        if (this._evalId) {
            GLib.source_remove(this._evalId);
            this._evalId = 0;
        }
        if (this._upowerSubId) {
            try { Gio.DBus.system.signal_unsubscribe(this._upowerSubId); } catch (_e) {}
            this._upowerSubId = 0;
        }
        for (const win of [...this._trackedWins.keys()])
            this._untrackWindowTitle(win);
        this._revertAll();
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._notifSettings = null;
        this._lastFlashTs.clear();
    }
}
