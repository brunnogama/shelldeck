// Ambiente por Workspace (substitui Customised Workspaces nativamente no ShellDeck):
// 1. Papel de parede próprio por área de trabalho (com fallback automático para o wallpaper padrão do GNOME).
// 2. Foco Suave de Janela (Dim Inactive Windows): escurece levemente janelas inativas em segundo plano.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {getActiveWorkspaceIndex, getWorkspaceProfile} from './profilesStore.js';

const EFFECT_NAME = 'sd-dim-inactive';

function normalizeFileUri(raw) {
    const s = (raw || '').trim();
    if (!s) return '';
    if (s.startsWith('file://')) return s;
    const expanded = s.startsWith('~/')
        ? GLib.build_filenamev([GLib.get_home_dir(), s.slice(2)])
        : s;
    return Gio.File.new_for_path(expanded).get_uri();
}

export class WorkspaceEnvController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._bgSettings = null;
        this._defaultLight = '';
        this._defaultDark = '';
        this._lastApplied = '';
        this._applying = false;
        this._dimSyncId = 0;
        this._inOverview = false;
    }

    enable() {
        this._destroyed = false;
        try {
            this._bgSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            this._defaultLight = this._bgSettings.get_string('picture-uri') || '';
            this._defaultDark = this._bgSettings.get_string('picture-uri-dark') || '';
            this._bgSettings.connectObject(
                'changed::picture-uri', () => this._onExternalBgChanged(),
                'changed::picture-uri-dark', () => this._onExternalBgChanged(),
                this
            );
        } catch (e) {
            console.error(`[meny] workspaceEnv background schema: ${e.message}`);
        }

        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._applyWorkspaceWallpaper();
                this._scheduleDimSync();
            },
            this
        );
        global.display.connectObject(
            'notify::focus-window', () => this._scheduleDimSync(),
            'window-created', () => this._scheduleDimSync(),
            this
        );
        global.window_group.connectObject(
            'child-added', () => this._scheduleDimSync(),
            this
        );
        Main.overview.connectObject(
            'showing', () => { this._inOverview = true; this._clearAllDim(); },
            'hidden', () => { this._inOverview = false; this._scheduleDimSync(); },
            this
        );

        this._settings.connectObject(
            'changed::ws-wallpaper-enabled', () => this._applyWorkspaceWallpaper(),
            'changed::ws-wallpapers', () => this._applyWorkspaceWallpaper(),
            'changed::workspace-profiles', () => this._applyWorkspaceWallpaper(),
            'changed::ws-dim-inactive', () => this._scheduleDimSync(),
            'changed::ws-dim-opacity', () => this._scheduleDimSync(),
            this
        );

        this._applyWorkspaceWallpaper();
        this._scheduleDimSync();
    }

    _readMap() {
        try {
            const parsed = JSON.parse(this._settings.get_string('ws-wallpapers') || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_e) {
            return {};
        }
    }

    _applyWorkspaceWallpaper() {
        if (this._destroyed || !this._bgSettings) return;
        if (!this._settings.get_boolean('ws-wallpaper-enabled')) {
            // Se já aplicamos um papel de parede customizado, restaura o padrão original do GNOME
            if (this._lastApplied) {
                this._lastApplied = '';
                this._setBgUris(this._defaultLight, this._defaultDark);
            }
            return;
        }

        const ws = getActiveWorkspaceIndex();
        const prof = getWorkspaceProfile(this._settings, ws);
        const map = this._readMap();
        const raw = map[String(ws)] || map[prof] || '';
        const uri = normalizeFileUri(raw);

        if (uri) {
            try {
                const file = Gio.File.new_for_uri(uri);
                if (!file.query_exists(null))
                    return;
            } catch (_e) {
                return;
            }
            this._lastApplied = uri;
            this._setBgUris(uri, uri);
        } else if (this._lastApplied) {
            // Esta workspace não tem papel de parede próprio -> restaura o padrão do usuário
            this._lastApplied = '';
            this._setBgUris(this._defaultLight, this._defaultDark);
        }
    }

    _onExternalBgChanged() {
        if (this._destroyed || this._applying || !this._bgSettings)
            return;
        const curLight = this._bgSettings.get_string('picture-uri') || '';
        const curDark = this._bgSettings.get_string('picture-uri-dark') || '';
        // Ignora eco tardio do próprio valor que acabamos de aplicar
        if (this._lastApplied && curLight === this._lastApplied && curDark === this._lastApplied)
            return;

        if (!this._settings.get_boolean('ws-wallpaper-enabled')) {
            this._defaultLight = curLight;
            this._defaultDark = curDark;
            return;
        }

        const ws = getActiveWorkspaceIndex();
        const prof = getWorkspaceProfile(this._settings, ws);
        const map = this._readMap();
        const hasCustom = Boolean(map[String(ws)] || map[prof]);
        if (hasCustom) {
            const targetKey = map[String(ws)] ? String(ws) : prof;
            const ifaceDark = (() => {
                try { return new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).get_string('color-scheme') === 'prefer-dark'; }
                catch (_e) { return true; }
            })();
            const chosen = ifaceDark ? (curDark || curLight) : (curLight || curDark);
            // Não sobrescreve a entrada customizada se o valor for apenas o padrão original restaurado
            if (chosen && chosen !== this._defaultDark && chosen !== this._defaultLight &&
                normalizeFileUri(map[targetKey]) !== chosen) {
                map[targetKey] = chosen;
                this._lastApplied = chosen;
                this._settings.set_string('ws-wallpapers', JSON.stringify(map));
            }
        } else {
            this._defaultLight = curLight;
            this._defaultDark = curDark;
        }
    }

    _setBgUris(lightUri, darkUri) {
        if (!this._bgSettings) return;
        this._applying = true;
        try {
            if (lightUri && this._bgSettings.get_string('picture-uri') !== lightUri)
                this._bgSettings.set_string('picture-uri', lightUri);
            if (darkUri && this._bgSettings.get_string('picture-uri-dark') !== darkUri)
                this._bgSettings.set_string('picture-uri-dark', darkUri);
        } catch (e) {
            console.error(`[meny] workspaceEnv wallpaper: ${e.message}`);
        } finally {
            this._applying = false;
        }
    }

    // ── Foco Suave de Janela (Dim Inactive Windows) ────────────────────────
    _scheduleDimSync() {
        if (this._dimSyncId || this._destroyed) return;
        this._dimSyncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._dimSyncId = 0;
            if (!this._destroyed) this._syncDim();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isDimmable(win) {
        if (!win || win.minimized || win.is_skip_taskbar?.())
            return false;
        const wt = win.get_window_type?.();
        if (wt !== Meta.WindowType.NORMAL && wt !== Meta.WindowType.UTILITY)
            return false;
        const appId = win.get_gtk_application_id?.() ?? '';
        if (/com\.desktop\.ding/i.test(appId))
            return false;
        return true;
    }

    _syncDim() {
        if (this._destroyed || this._inOverview || !this._settings.get_boolean('ws-dim-inactive')) {
            this._clearAllDim();
            return;
        }
        const focusWin = global.display.get_focus_window();
        const activeWs = global.workspace_manager.get_active_workspace();
        const pct = Math.max(5, Math.min(35, this._settings.get_int('ws-dim-opacity')));
        const brightness = -(pct / 100);

        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (!win) continue;
            const onWs = !activeWs || win.located_on_workspace?.(activeWs);
            const shouldDim = onWs && focusWin && win !== focusWin && this._isDimmable(win);

            const existing = actor.get_effect(EFFECT_NAME);
            if (shouldDim) {
                if (existing) {
                    existing.set_brightness(brightness);
                } else {
                    const fx = new Clutter.BrightnessContrastEffect();
                    fx.set_brightness(brightness);
                    actor.add_effect_with_name(EFFECT_NAME, fx);
                }
            } else if (existing) {
                actor.remove_effect(existing);
            }
        }
    }

    _clearAllDim() {
        for (const actor of global.get_window_actors()) {
            try {
                const fx = actor?.get_effect?.(EFFECT_NAME);
                if (fx) actor.remove_effect(fx);
            } catch (_e) {}
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._dimSyncId) {
            GLib.source_remove(this._dimSyncId);
            this._dimSyncId = 0;
        }
        this._clearAllDim();
        // Restaura os papéis de parede originais do usuário ao desativar/reconstruir a extensão
        if (this._lastApplied && this._bgSettings) {
            this._lastApplied = '';
            this._setBgUris(this._defaultLight, this._defaultDark);
        }
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_group.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { this._bgSettings?.disconnectObject(this); } catch (_e) {}
        try { this._settings.disconnectObject(this); } catch (_e) {}
        this._bgSettings = null;
    }
}
