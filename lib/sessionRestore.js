// Salvar e Restaurar Estado das Janelas ao Reiniciar (estilo macOS):
// - Salva automaticamente (e sob demanda) os apps abertos, área de trabalho, monitor,
//   posição/tamanho relativos, maximizado e minimizado em ~/.config/shelldeck/session-windows.json.
// - Ao iniciar uma nova sessão (1x por login via $XDG_RUNTIME_DIR), reabre os apps e
//   reposiciona cada janela no seu workspace e geometria originais.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import {RoundedBlur} from './blur.js';

const SAVE_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'shelldeck']);
const SAVE_FILE = GLib.build_filenamev([SAVE_DIR, 'session-windows.json']);
const RUNTIME_MARKER = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'shelldeck-session-restored']);

function currentSessionToken() {
    const sid = GLib.getenv('XDG_SESSION_ID') || '';
    let pid = '';
    try {
        const [ok, bytes] = GLib.file_get_contents('/proc/self/stat');
        if (ok)
            pid = new TextDecoder().decode(bytes).split(' ')[0] || '';
    } catch (_e) {}
    return `${sid}:${pid}`;
}

function readMarkerToken() {
    try {
        if (!GLib.file_test(RUNTIME_MARKER, GLib.FileTest.IS_REGULAR))
            return '';
        const [ok, bytes] = GLib.file_get_contents(RUNTIME_MARKER);
        return ok ? new TextDecoder().decode(bytes).trim() : '';
    } catch (_e) {
        return '';
    }
}

const IGNORED_APPS = new Set([
    'org.gnome.Shell.desktop',
    'org.gnome.Shell.Extensions.desktop',
]);

function isTrackableWindow(win) {
    if (!win || win.is_skip_taskbar?.())
        return false;
    if (win.get_window_type?.() !== Meta.WindowType.NORMAL)
        return false;
    const appId = win.get_gtk_application_id?.() || '';
    if (/com\.desktop\.ding/i.test(appId))
        return false;
    return true;
}

export class SessionRestoreController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._saveDebounceId = 0;
        this._bootRestoreId = 0;
        this._launchTimerIds = [];
        this._pending = []; // {appId, workspace, monitor, relRect, maximized, minimized, expiresAt}
        this._pendingExpireId = 0;
        this._winTimers = new Set();
        this._restoringUntilMs = 0;
        this._frozenUntilMs = 0;
        this._lastEventMs = 0;
        this._lastDestroyMs = 0;
        this._lastSavedCount = 0;
        this._pendingBootToken = null;
        this._loginMgr = null;

        // HUD central de progresso durante a restauração
        this._hud = null;
        this._hudBlur = null;
        this._hudRing = null;
        this._hudTitle = null;
        this._hudSub = null;
        this._hudProgress = 0;
        this._hudTarget = 0;
        this._hudTotal = 0;
        this._hudDone = 0;
        this._hudAnimId = 0;
        this._hudCloseId = 0;
    }

    enable() {
        this._destroyed = false;
        this._lastSavedCount = this.getSavedCount();

        global.display.connectObject(
            'window-created', (_d, win) => {
                this._onWindowCreated(win);
                this._scheduleAutoSave();
            },
            this
        );
        global.window_manager.connectObject(
            'map', () => this._scheduleAutoSave(),
            'destroy', () => {
                this._lastDestroyMs = Date.now();
                this._scheduleAutoSave();
            },
            'size-changed', () => this._scheduleAutoSave(),
            'minimize', () => this._scheduleAutoSave(),
            'unminimize', () => this._scheduleAutoSave(),
            'switch-workspace', () => this._scheduleAutoSave(),
            this
        );

        try {
            this._loginMgr = LoginManager.getLoginManager();
            this._loginMgr.connectObject('prepare-for-shutdown', (_lm, shuttingDown) => {
                if (shuttingDown)
                    this.freezeAutoSave(60_000);
            }, this);
        } catch (_e) {}

        // Restaura 1 vez por sessão de login/reinício comparando XDG_SESSION_ID + PID do gnome-shell.
        // Só grava o marcador quando a restauração realmente roda (se bloqueado no boot, adia até desbloquear).
        const token = currentSessionToken();
        if (this._settings.get_boolean('session-restore-enabled') && readMarkerToken() !== token) {
            this._pendingBootToken = token;
            this._restoringUntilMs = Date.now() + 35_000;
            this._bootRestoreId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2200, () => {
                this._bootRestoreId = 0;
                this._tryBootRestore();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _tryBootRestore() {
        if (this._destroyed || !this._pendingBootToken || Main.sessionMode.isLocked)
            return;
        const token = this._pendingBootToken;
        this._pendingBootToken = null;
        this._markBootRestored(token);
        if (this._settings.get_boolean('session-restore-enabled'))
            this.restoreSession(false);
    }

    freezeAutoSave(ms = 60_000) {
        this._frozenUntilMs = Math.max(this._frozenUntilMs, Date.now() + ms);
        if (this._saveDebounceId) {
            GLib.source_remove(this._saveDebounceId);
            this._saveDebounceId = 0;
        }
    }

    _markBootRestored(token) {
        try {
            GLib.file_set_contents(RUNTIME_MARKER, token || String(Date.now()));
        } catch (_e) {}
    }

    _scheduleAutoSave(delaySec = 4) {
        const now = Date.now();
        if (this._destroyed || Main.sessionMode.isLocked ||
            now < this._restoringUntilMs || now < this._frozenUntilMs ||
            !this._settings.get_boolean('session-restore-enabled'))
            return;
        this._lastEventMs = now;
        if (this._saveDebounceId)
            return;
        this._saveDebounceId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySec, () => {
            this._saveDebounceId = 0;
            const cur = Date.now();
            if (this._destroyed || Main.sessionMode.isLocked ||
                cur < this._restoringUntilMs || cur < this._frozenUntilMs)
                return GLib.SOURCE_REMOVE;
            // Se outro evento chegou há menos de 2s, aguarda mais um ciclo sem recriar timers a cada frame
            if (cur - this._lastEventMs < 2000) {
                this._scheduleAutoSave(4);
                return GLib.SOURCE_REMOVE;
            }
            // Proteção contra fechamento em cascata no logout: se o número de janelas caiu bruscamente
            // logo após um destroy, adia por 6s em vez de abandonar — se for logout o Shell encerra antes;
            // se o usuário realmente fechou janelas, o snapshot é atualizado fielmente para o estado atual.
            const wins = this._snapshotWindows();
            const suddenDrop = (this._lastSavedCount >= 2 && wins.length < Math.ceil(this._lastSavedCount * 0.5)) ||
                (this._lastSavedCount >= 1 && wins.length === 0);
            if (suddenDrop && (cur - this._lastDestroyMs) < 5500) {
                this._scheduleAutoSave(6);
                return GLib.SOURCE_REMOVE;
            }
            this.saveSession(false, {allowEmpty: true});
            return GLib.SOURCE_REMOVE;
        });
    }

    _snapshotWindows() {
        const tracker = Shell.WindowTracker.get_default();
        const items = [];
        const mons = Main.layoutManager.monitors;

        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (!isTrackableWindow(win))
                continue;
            const app = tracker.get_window_app(win);
            const appId = app?.get_id?.();
            if (!appId || IGNORED_APPS.has(appId) || appId.startsWith('window:'))
                continue;

            const ws = win.get_workspace?.();
            const wsIdx = ws ? ws.index() : 0;
            const monIdx = Math.max(0, Math.min(mons.length - 1, win.get_monitor?.() ?? 0));
            const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);
            const r = win.get_frame_rect();
            const relRect = (wa && wa.width > 0 && wa.height > 0)
                ? {
                    rx: Math.max(0, Math.min(0.95, (r.x - wa.x) / wa.width)),
                    ry: Math.max(0, Math.min(0.95, (r.y - wa.y) / wa.height)),
                    rw: Math.max(0.15, Math.min(1, r.width / wa.width)),
                    rh: Math.max(0.15, Math.min(1, r.height / wa.height)),
                }
                : {rx: 0.08, ry: 0.08, rw: 0.84, rh: 0.84};

            items.push({
                appId,
                workspace: Math.max(0, wsIdx),
                monitor: monIdx,
                relRect,
                maximized: Boolean(win.is_maximized?.()),
                minimized: Boolean(win.minimized),
                title: (win.get_title?.() || '').slice(0, 80),
            });
        }
        return items;
    }

    saveSession(notify = false, {allowEmpty = false} = {}) {
        if (this._destroyed) return 0;
        const windows = this._snapshotWindows();
        if (!notify && !allowEmpty && windows.length === 0)
            return 0;
        try {
            GLib.mkdir_with_parents(SAVE_DIR, 0o700);
            const data = JSON.stringify({
                savedAt: new Date().toISOString(),
                activeWorkspace: global.workspace_manager.get_active_workspace_index(),
                windows,
            }, null, 2);
            GLib.file_set_contents(SAVE_FILE, data);
            this._lastSavedCount = windows.length;
            if (notify) {
                Main.notify(
                    'Sessão salva',
                    windows.length > 0
                        ? `${windows.length} ${windows.length === 1 ? 'janela salva' : 'janelas salvas'} para restaurar ao reiniciar.`
                        : 'Nenhuma janela aberta — sessão limpa para o próximo reinício.'
                );
            }
            return windows.length;
        } catch (e) {
            console.error(`[meny] sessionRestore save: ${e.message}`);
            if (notify)
                Main.notify('Sessão', `Erro ao salvar: ${e.message}`);
            return 0;
        }
    }

    _readSaved() {
        if (!GLib.file_test(SAVE_FILE, GLib.FileTest.IS_REGULAR))
            return null;
        try {
            const [ok, bytes] = GLib.file_get_contents(SAVE_FILE);
            if (!ok) return null;
            const parsed = JSON.parse(new TextDecoder().decode(bytes));
            return parsed && Array.isArray(parsed.windows) ? parsed : null;
        } catch (e) {
            console.error(`[meny] sessionRestore read: ${e.message}`);
            return null;
        }
    }

    getSavedCount() {
        return this._readSaved()?.windows?.length ?? 0;
    }

    getLiveCount() {
        if (this._destroyed) return 0;
        try {
            return this._snapshotWindows().length;
        } catch (_e) {
            return 0;
        }
    }

    restoreSession(manual = false) {
        if (this._destroyed) return 0;
        const saved = this._readSaved();
        if (!saved?.windows?.length) {
            if (manual)
                Main.notify('Restaurar sessão', 'Nenhuma sessão salva encontrada ainda.');
            return 0;
        }

        const appSys = Shell.AppSystem.get_default();
        const tracker = Shell.WindowTracker.get_default();

        // Conta quantas janelas de cada app já estão abertas para não duplicar apps em autostart
        const alreadyOpen = new Map();
        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (!isTrackableWindow(win)) continue;
            const id = tracker.get_window_app(win)?.get_id?.();
            if (id) alreadyOpen.set(id, (alreadyOpen.get(id) ?? 0) + 1);
        }

        const toLaunch = [];
        for (const item of saved.windows) {
            const openCount = alreadyOpen.get(item.appId) ?? 0;
            if (openCount > 0) {
                alreadyOpen.set(item.appId, openCount - 1);
                continue;
            }
            const app = appSys.lookup_app(item.appId);
            if (app)
                toLaunch.push({app, item});
        }

        if (toLaunch.length === 0) {
            if (manual)
                Main.notify('Restaurar sessão', 'Todos os aplicativos salvos já estão abertos.');
            return 0;
        }

        const expiresAt = Date.now() + 28_000;
        // Congela o auto-save durante a restauração para não sobrescrever o snapshot parcial
        this._restoringUntilMs = Date.now() + 32_000;
        if (this._saveDebounceId) {
            GLib.source_remove(this._saveDebounceId);
            this._saveDebounceId = 0;
        }
        for (const {item} of toLaunch)
            this._pending.push({...item, expiresAt});

        // Limpa pendências expiradas após 30s
        if (this._pendingExpireId) GLib.source_remove(this._pendingExpireId);
        this._pendingExpireId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._pendingExpireId = 0;
            this._pending = [];
            this._finishRestoreHud();
            return GLib.SOURCE_REMOVE;
        });

        // Mostra animação de progresso no centro da tela em vez da notificação padrão do GNOME
        this._showRestoreHud(toLaunch.length);

        // Abre os apps com intervalo suave de 280ms para não travar o Wayland
        toLaunch.forEach(({app}, idx) => {
            const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, idx * 280, () => {
                this._launchTimerIds = this._launchTimerIds.filter(x => x !== tid);
                if (!this._destroyed) {
                    const appName = app.get_name?.() || app.get_id();
                    this._updateRestoreHud(this._hudDone, this._hudTotal, `Abrindo ${appName}…`,
                        Math.min(0.88, (idx + 0.5) / Math.max(1, this._hudTotal)));
                    try { app.open_new_window(-1); } catch (e) {
                        console.error(`[meny] sessionRestore launch ${app.get_id()}: ${e.message}`);
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
            this._launchTimerIds.push(tid);
        });

        // Garante que o HUD conclua suavemente mesmo que algum app abra em segundo plano/bandeja
        const autoFinishMs = Math.max(4500, toLaunch.length * 450 + 2600);
        if (this._hudCloseId) GLib.source_remove(this._hudCloseId);
        this._hudCloseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, autoFinishMs, () => {
            this._hudCloseId = 0;
            if (!this._destroyed && this._hud)
                this._finishRestoreHud();
            return GLib.SOURCE_REMOVE;
        });

        return toLaunch.length;
    }

    // ── HUD Central de Progresso da Restauração (vidro + anel animado em Cairo) ──
    _showRestoreHud(total) {
        this._hideRestoreHud(true);
        if (this._destroyed || Main.sessionMode.isLocked)
            return;
        this._hudTotal = Math.max(1, total);
        this._hudDone = 0;
        this._hudProgress = 0.04;
        this._hudTarget = 0.08;

        const card = new St.BoxLayout({
            style_class: 'sd-restore-hud',
            reactive: false,
            opacity: 0,
        });

        const ring = new St.DrawingArea({
            width: 54,
            height: 54,
            y_align: Clutter.ActorAlign.CENTER,
        });
        ring.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                const cx = w / 2, cy = h / 2, r = 21;
                cr.setLineCap(Cairo.LineCap.ROUND);

                // Trilho de fundo
                cr.setLineWidth(4);
                cr.setSourceRGBA(1, 1, 1, 0.14);
                cr.arc(cx, cy, r, 0, Math.PI * 2);
                cr.stroke();

                // Arco de progresso luminoso
                const p = Math.max(0.02, Math.min(1, this._hudProgress));
                const start = -Math.PI / 2;
                const end = start + Math.PI * 2 * p;
                cr.setLineWidth(4.2);
                if (p >= 0.995)
                    cr.setSourceRGBA(0.22, 0.86, 0.48, 0.98);
                else
                    cr.setSourceRGBA(0.39, 0.82, 1.0, 0.98);
                cr.arc(cx, cy, r, start, end);
                cr.stroke();

                // Porcentagem / check no centro
                const txt = p >= 0.995 ? '✓' : `${Math.round(p * 100)}%`;
                cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
                cr.setFontSize(p >= 0.995 ? 16 : 12);
                const ext = cr.textExtents(txt);
                cr.setSourceRGBA(1, 1, 1, 0.96);
                cr.moveTo(cx - ext.width / 2 - (ext.xBearing ?? 0), cy - ext.height / 2 - (ext.yBearing ?? 0));
                cr.showText(txt);
            } finally {
                cr.$dispose();
            }
        });

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-restore-hud-col',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        const title = new St.Label({
            text: 'Restaurando sessão…',
            style_class: 'sd-restore-hud-title',
        });
        const sub = new St.Label({
            text: `Preparando ${total} ${total === 1 ? 'janela' : 'janelas'}…`,
            style_class: 'sd-restore-hud-sub',
        });
        sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(title);
        col.add_child(sub);

        card.add_child(ring);
        card.add_child(col);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._hud = card;
        this._hudRing = ring;
        this._hudTitle = title;
        this._hudSub = sub;

        const mon = Main.layoutManager.primaryMonitor ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};
        const w = 310;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(76, Math.round(natH));
        const x = Math.round(mon.x + (mon.width - w) / 2);
        const y = Math.round(mon.y + (mon.height - h) / 2);
        card.set_position(x, y);
        try {
            this._hudBlur = new RoundedBlur(card, 22, {blurRadius: 28, brightness: 0.90});
            this._hudBlur.layout(x, y, w, h);
        } catch (_e) {}

        card.set_pivot_point(0.5, 0.5);
        card.set({opacity: 0, scale_x: 0.92, scale_y: 0.92});
        card.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._hudAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            if (this._destroyed || !this._hud || !this._hudRing?.get_stage()) {
                this._hudAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const diff = this._hudTarget - this._hudProgress;
            if (Math.abs(diff) > 0.004) {
                this._hudProgress += diff * 0.22;
                this._hudRing.queue_repaint();
            } else if (this._hudProgress !== this._hudTarget) {
                this._hudProgress = this._hudTarget;
                this._hudRing.queue_repaint();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _updateRestoreHud(done, total, subText, minFrac = 0) {
        if (!this._hud || this._destroyed) return;
        const frac = Math.max(minFrac, Math.min(1, done / Math.max(1, total)));
        this._hudTarget = Math.max(this._hudTarget, frac);
        if (this._hudTitle)
            this._hudTitle.text = done >= total ? 'Sessão restaurada' : `Restaurando sessão (${done}/${total})`;
        if (this._hudSub && subText)
            this._hudSub.text = subText;
        this._hudRing?.queue_repaint();
    }

    _finishRestoreHud() {
        if (!this._hud || this._destroyed) return;
        this._hudTarget = 1;
        this._hudProgress = 1;
        if (this._hudTitle) this._hudTitle.text = 'Sessão restaurada';
        if (this._hudSub) this._hudSub.text = `${this._hudTotal} ${this._hudTotal === 1 ? 'janela pronta' : 'janelas prontas'}`;
        this._hudRing?.queue_repaint();
        if (this._hudCloseId) GLib.source_remove(this._hudCloseId);
        this._hudCloseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1050, () => {
            this._hudCloseId = 0;
            this._hideRestoreHud(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideRestoreHud(immediate = false) {
        if (this._hudAnimId) { GLib.source_remove(this._hudAnimId); this._hudAnimId = 0; }
        if (this._hudCloseId) { GLib.source_remove(this._hudCloseId); this._hudCloseId = 0; }
        const card = this._hud;
        const blur = this._hudBlur;
        this._hud = null;
        this._hudBlur = null;
        this._hudRing = null;
        this._hudTitle = null;
        this._hudSub = null;
        if (!card) return;
        if (immediate) {
            try { blur?.destroy(); } catch (_e) {}
            try { Main.layoutManager.removeChrome(card); } catch (_e) {}
            try { card.destroy(); } catch (_e) {}
            return;
        }
        try { blur?.destroy(); } catch (_e) {}
        card.ease({
            opacity: 0,
            scale_x: 0.92,
            scale_y: 0.92,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                try { Main.layoutManager.removeChrome(card); } catch (_e) {}
                try { card.destroy(); } catch (_e) {}
            },
        });
    }

    _onWindowCreated(win) {
        if (this._destroyed || !this._pending.length || !win)
            return;
        const now = Date.now();
        this._pending = this._pending.filter(p => p.expiresAt > now);
        if (!this._pending.length)
            return;

        // Aguarda 220ms para o Shell associar o appId e o cliente Wayland commitar o primeiro frame
        const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 220, () => {
            this._winTimers.delete(tid);
            if (this._destroyed || !win || !isTrackableWindow(win))
                return GLib.SOURCE_REMOVE;
            const appId = Shell.WindowTracker.get_default().get_window_app(win)?.get_id?.();
            if (!appId)
                return GLib.SOURCE_REMOVE;
            const idx = this._pending.findIndex(p => p.appId === appId);
            if (idx < 0)
                return GLib.SOURCE_REMOVE;

            const spec = this._pending.splice(idx, 1)[0];
            this._applyWindowSpec(win, spec);
            this._hudDone = Math.min(this._hudTotal, this._hudDone + 1);
            const appName = Shell.WindowTracker.get_default().get_window_app(win)?.get_name?.() || spec.title || appId;
            if (this._pending.length === 0)
                this._finishRestoreHud();
            else
                this._updateRestoreHud(this._hudDone, this._hudTotal, `${appName} posicionado`);
            return GLib.SOURCE_REMOVE;
        });
        this._winTimers.add(tid);
    }

    _applyWindowSpec(win, spec) {
        try {
            const targetIdx = Math.max(0, Math.min(8, spec.workspace ?? 0));
            // change_workspace_by_index(idx, true) cria o workspace sob demanda mesmo com workspaces dinâmicos
            if (typeof win.change_workspace_by_index === 'function') {
                win.change_workspace_by_index(targetIdx, true);
            } else {
                const wm = global.workspace_manager;
                const ws = wm.get_workspace_by_index(Math.min(targetIdx, wm.n_workspaces - 1));
                if (ws) win.change_workspace(ws);
            }

            const mons = Main.layoutManager.monitors;
            const monIdx = Math.max(0, Math.min(spec.monitor ?? 0, mons.length - 1));
            const wa = Main.layoutManager.getWorkAreaForMonitor(monIdx);
            if (wa && spec.relRect) {
                if (win.is_maximized?.())
                    win.unmaximize();
                const x = Math.round(wa.x + spec.relRect.rx * wa.width);
                const y = Math.round(wa.y + spec.relRect.ry * wa.height);
                const w = Math.max(240, Math.round(spec.relRect.rw * wa.width));
                const h = Math.max(180, Math.round(spec.relRect.rh * wa.height));
                win.move_resize_frame(true, x, y, w, h);
            }
            if (spec.maximized)
                win.maximize();
            if (spec.minimized)
                win.minimize();
        } catch (e) {
            console.error(`[meny] sessionRestore apply: ${e.message}`);
        }
    }

    setLocked(locked) {
        if (locked)
            this._hideRestoreHud(true);
        else if (this._pendingBootToken)
            this._tryBootRestore();
    }

    destroy() {
        // Durante o logout o gnome-session fecha apps antes do disable(); só grava se não encolheu nem congelou
        if (!this._destroyed && !Main.sessionMode.isLocked &&
            Date.now() >= this._restoringUntilMs && Date.now() >= this._frozenUntilMs &&
            this._settings?.get_boolean('session-restore-enabled')) {
            try {
                const curCount = this._snapshotWindows().length;
                if (curCount > 0 && curCount >= this._lastSavedCount)
                    this.saveSession(false, {allowEmpty: false});
            } catch (_e) {}
        }
        this._destroyed = true;
        this._hideRestoreHud(true);
        try { this._loginMgr?.disconnectObject(this); } catch (_e) {}
        this._loginMgr = null;
        for (const id of [this._saveDebounceId, this._bootRestoreId, this._pendingExpireId, ...this._launchTimerIds, ...this._winTimers]) {
            if (id) GLib.source_remove(id);
        }
        this._saveDebounceId = this._bootRestoreId = this._pendingExpireId = 0;
        this._launchTimerIds = [];
        this._winTimers.clear();
        this._pending = [];
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
    }
}
