// Salvar e Restaurar Estado das Janelas ao Reiniciar (estilo macOS):
// - Salva automaticamente (e sob demanda) os apps abertos, área de trabalho, monitor,
//   posição/tamanho relativos, maximizado e minimizado em ~/.config/shelldeck/session-windows.json.
// - Ao iniciar uma nova sessão (1x por login via $XDG_RUNTIME_DIR), reabre os apps e
//   reposiciona cada janela no seu workspace e geometria originais.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const SAVE_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'shelldeck']);
const SAVE_FILE = GLib.build_filenamev([SAVE_DIR, 'session-windows.json']);
const RUNTIME_MARKER = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'shelldeck-session-restored']);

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
    }

    enable() {
        this._destroyed = false;

        global.display.connectObject(
            'window-created', (_d, win) => {
                this._onWindowCreated(win);
                this._scheduleAutoSave();
            },
            this
        );
        global.window_manager.connectObject(
            'destroy', () => this._scheduleAutoSave(),
            'size-changed', () => this._scheduleAutoSave(),
            'switch-workspace', () => this._scheduleAutoSave(),
            this
        );

        // Restaura apenas 1 vez por login/reinício (não reabre apps ao recarregar extensão ou desbloquear tela)
        if (this._settings.get_boolean('session-restore-enabled') &&
            !GLib.file_test(RUNTIME_MARKER, GLib.FileTest.EXISTS)) {
            this._markBootRestored();
            this._bootRestoreId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
                this._bootRestoreId = 0;
                if (!this._destroyed && !Main.sessionMode.isLocked &&
                    this._settings.get_boolean('session-restore-enabled'))
                    this.restoreSession(false);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _markBootRestored() {
        try {
            GLib.file_set_contents(RUNTIME_MARKER, String(Date.now()));
        } catch (_e) {}
    }

    _scheduleAutoSave() {
        if (this._destroyed || Main.sessionMode.isLocked ||
            Date.now() < this._restoringUntilMs ||
            !this._settings.get_boolean('session-restore-enabled'))
            return;
        if (this._saveDebounceId)
            return;
        this._saveDebounceId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            this._saveDebounceId = 0;
            if (!this._destroyed && !Main.sessionMode.isLocked)
                this.saveSession(false);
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

    saveSession(notify = false) {
        if (this._destroyed) return 0;
        const windows = this._snapshotWindows();
        // Não sobrescreve um snapshot válido com lista vazia durante logout se não foi manual
        if (!notify && windows.length === 0)
            return 0;
        try {
            GLib.mkdir_with_parents(SAVE_DIR, 0o700);
            const data = JSON.stringify({
                savedAt: new Date().toISOString(),
                activeWorkspace: global.workspace_manager.get_active_workspace_index(),
                windows,
            }, null, 2);
            GLib.file_set_contents(SAVE_FILE, data);
            if (notify) {
                Main.notify(
                    'Sessão salva',
                    windows.length > 0
                        ? `${windows.length} ${windows.length === 1 ? 'janela salva' : 'janelas salvas'} para restaurar ao reiniciar.`
                        : 'Nenhuma janela aberta para salvar.'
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
            return GLib.SOURCE_REMOVE;
        });

        // Abre os apps com intervalo suave de 280ms para não travar o Wayland
        toLaunch.forEach(({app}, idx) => {
            const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, idx * 280, () => {
                this._launchTimerIds = this._launchTimerIds.filter(x => x !== tid);
                if (!this._destroyed) {
                    try { app.open_new_window(-1); } catch (e) {
                        console.error(`[meny] sessionRestore launch ${app.get_id()}: ${e.message}`);
                    }
                }
                return GLib.SOURCE_REMOVE;
            });
            this._launchTimerIds.push(tid);
        });

        Main.notify('Sessão restaurada', `Reabrindo ${toLaunch.length} ${toLaunch.length === 1 ? 'janela' : 'janelas'}…`);
        return toLaunch.length;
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
            return GLib.SOURCE_REMOVE;
        });
        this._winTimers.add(tid);
    }

    _applyWindowSpec(win, spec) {
        try {
            const wm = global.workspace_manager;
            const targetWsIdx = Math.max(0, Math.min(spec.workspace, wm.n_workspaces - 1));
            const ws = wm.get_workspace_by_index(targetWsIdx);
            if (ws)
                win.change_workspace(ws);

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

    destroy() {
        // Salva um último snapshot limpo antes de encerrar a sessão (exceto durante restauração)
        if (!this._destroyed && !Main.sessionMode.isLocked &&
            Date.now() >= this._restoringUntilMs &&
            this._settings?.get_boolean('session-restore-enabled')) {
            try { this.saveSession(false); } catch (_e) {}
        }
        this._destroyed = true;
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
