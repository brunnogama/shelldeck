// App "Scratchpad" / Gaveta Quake-Style (Super+` padrão):
// Desliza um aplicativo escolhido (ex.: Terminal, Obsidian, WhatsApp, Calculadora)
// por cima de qualquer workspace com um clique/atalho e recolhe devolvendo o foco.
import Clutter from 'gi://Clutter';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FALLBACK_APPS = [
    'org.gnome.Ptyxis.desktop',
    'org.gnome.Console.desktop',
    'org.gnome.Terminal.desktop',
    'com.mitchellh.ghostty.desktop',
    'Alacritty.desktop',
    'kitty.desktop',
];

export class ScratchpadController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._keybound = false;

        this._win = null;
        this._prevFocus = null;
        this._backdrop = null;
        this._waitSig = 0;
        this._waitTimerId = 0;
        this._applyIdleId = 0;
        this._winOwner = {};
        this._tracker = Shell.WindowTracker.get_default();
        this._appSystem = Shell.AppSystem.get_default();
    }

    enable() {
        this._destroyed = false;
        this._bindKey();
        this._settings.connectObject(
            'changed::scratchpad-enabled', () => this._bindKey(),
            'changed::scratchpad-shortcut', () => this._bindKey(),
            'changed::scratchpad-app', () => {
                // Trocar o app desvinculará a janela antiga sem fechá-la
                this._detachWindow(true);
            },
            this
        );
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._hideBackdrop(),
            this
        );
        global.display.connectObject(
            'notify::focus-window', () => {
                const fw = global.display.get_focus_window();
                if (this._backdrop && fw !== this._win)
                    this._hideBackdrop();
            },
            this
        );
    }

    _unbindKey() {
        if (this._keybound) {
            try { Main.wm.removeKeybinding('scratchpad-shortcut'); } catch (_e) {}
            this._keybound = false;
        }
    }

    _bindKey() {
        this._unbindKey();
        if (this._destroyed || !this._settings.get_boolean('scratchpad-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'scratchpad-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
            this._keybound = true;
        } catch (e) {
            console.error(`[meny] scratchpad keybinding: ${e.message}`);
        }
    }

    _resolveAppId() {
        const pref = (this._settings.get_string('scratchpad-app') || '').trim();
        const candidates = pref ? [pref, ...FALLBACK_APPS] : FALLBACK_APPS;
        for (const id of candidates) {
            const norm = id.endsWith('.desktop') ? id : `${id}.desktop`;
            if (this._appSystem.lookup_app(norm) || GioUnix.DesktopAppInfo.new(norm))
                return norm;
        }
        return '';
    }

    _activeMonitor() {
        const [px, py] = global.get_pointer();
        for (const m of Main.layoutManager.monitors) {
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _isWindowValid(win) {
        if (!win) return false;
        try {
            return Boolean(win.get_compositor_private?.() || win.get_workspace?.());
        } catch (_e) {
            return false;
        }
    }

    _findExistingWindow(appId) {
        if (this._isWindowValid(this._win))
            return this._win;
        const app = this._appSystem.lookup_app(appId);
        if (!app) return null;
        const wins = app.get_windows?.() ?? [];
        return wins.find(w => !w.is_skip_taskbar?.()) ?? null;
    }

    _attachWindow(win) {
        if (this._win === win) return;
        this._detachWindow(false);
        this._win = win;
        win.connectObject(
            'unmanaged', () => {
                if (this._win === win) {
                    this._win = null;
                    this._hideBackdrop();
                }
            },
            'notify::minimized', () => {
                if (this._win === win && win.minimized)
                    this._hideBackdrop();
            },
            this._winOwner
        );
    }

    _detachWindow(unmakeAbove = false) {
        if (this._win) {
            try { this._win.disconnectObject(this._winOwner); } catch (_e) {}
            if (unmakeAbove) {
                try { this._win.unmake_above(); } catch (_e) {}
            }
            this._win = null;
        }
        this._hideBackdrop();
    }

    _showBackdrop(mon) {
        this._hideBackdrop();
        if (!mon) return;
        const bd = new St.Widget({
            style_class: 'sd-scratch-backdrop',
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: false,
            opacity: 0,
        });
        const comp = this._win?.get_compositor_private?.();
        if (comp && comp.get_parent() === global.window_group)
            global.window_group.insert_child_below(bd, comp);
        else
            global.window_group.add_child(bd);
        this._backdrop = bd;
        bd.ease({opacity: 255, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    _hideBackdrop() {
        const bd = this._backdrop;
        this._backdrop = null;
        if (!bd) return;
        try {
            bd.remove_all_transitions();
            bd.destroy();
        } catch (_e) {}
    }

    _computeRect(mon) {
        const wa = Main.layoutManager.getWorkAreaForMonitor(mon.index);
        const wPct = Math.max(35, Math.min(95, this._settings.get_int('scratchpad-width-pct') || 68));
        const hPct = Math.max(35, Math.min(90, this._settings.get_int('scratchpad-height-pct') || 60));
        const pos = this._settings.get_string('scratchpad-position') || 'top';

        const w = Math.round(wa.width * (wPct / 100));
        const h = Math.round(wa.height * (hPct / 100));
        let x, y;
        if (pos === 'right') {
            x = wa.x + wa.width - w - 14;
            y = wa.y + Math.round((wa.height - h) / 2);
        } else if (pos === 'center') {
            x = wa.x + Math.round((wa.width - w) / 2);
            y = wa.y + Math.round((wa.height - h) / 2);
        } else {
            // 'top' — estilo Quake deslizando logo abaixo da barra
            x = wa.x + Math.round((wa.width - w) / 2);
            y = wa.y + 10;
        }
        return {x, y, w, h, pos};
    }

    _revealWindow(win) {
        if (this._destroyed || !this._isWindowValid(win)) return;
        this._attachWindow(win);

        const curFocus = global.display.get_focus_window();
        if (curFocus && curFocus !== win)
            this._prevFocus = curFocus;

        if (Main.overview.visibleTarget)
            Main.overview.hide();

        const mon = this._activeMonitor();
        const activeWs = global.workspace_manager.get_active_workspace();
        const now = global.get_current_time();
        const {x, y, w, h, pos} = this._computeRect(mon);

        try {
            if (win.get_workspace?.() !== activeWs)
                win.change_workspace(activeWs);
            if (win.is_maximized?.())
                win.unmaximize();
            if (win.minimized)
                win.unminimize();
            win.make_above();
            win.move_resize_frame(true, x, y, w, h);
            Main.activateWindow(win, now);
        } catch (e) {
            console.error(`[meny] scratchpad reveal: ${e.message}`);
        }

        const comp = win.get_compositor_private?.();
        if (comp) {
            this._showBackdrop(mon);
            try {
                comp.remove_all_transitions();
                comp.opacity = 0;
                if (pos === 'right') comp.translation_x = 44;
                else comp.translation_y = -34;
                comp.ease({
                    opacity: 255,
                    translation_x: 0,
                    translation_y: 0,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            } catch (_e) {}
        }
    }

    _stashWindow(win) {
        if (!this._isWindowValid(win)) {
            this._hideBackdrop();
            return;
        }
        const pos = this._settings.get_string('scratchpad-position') || 'top';
        const comp = win.get_compositor_private?.();
        this._hideBackdrop();

        const finishStash = () => {
            try {
                if (comp) {
                    comp.opacity = 255;
                    comp.translation_x = 0;
                    comp.translation_y = 0;
                }
                win.minimize();
            } catch (_e) {}
            const prev = this._prevFocus;
            this._prevFocus = null;
            if (prev && prev !== win && this._isWindowValid(prev) && !prev.minimized) {
                try {
                    const activeWs = global.workspace_manager.get_active_workspace();
                    if (prev.get_workspace?.() === activeWs)
                        Main.activateWindow(prev, global.get_current_time());
                } catch (_e) {}
            }
        };

        if (comp) {
            try {
                comp.remove_all_transitions();
                comp.ease({
                    opacity: 0,
                    translation_x: pos === 'right' ? 40 : 0,
                    translation_y: pos === 'right' ? 0 : -28,
                    duration: 130,
                    mode: Clutter.AnimationMode.EASE_IN_QUAD,
                    onComplete: finishStash,
                });
                return;
            } catch (_e) {}
        }
        finishStash();
    }

    _cancelPendingLaunch() {
        if (this._waitSig) {
            try { global.display.disconnect(this._waitSig); } catch (_e) {}
            this._waitSig = 0;
        }
        if (this._waitTimerId) {
            GLib.source_remove(this._waitTimerId);
            this._waitTimerId = 0;
        }
        if (this._applyIdleId) {
            GLib.source_remove(this._applyIdleId);
            this._applyIdleId = 0;
        }
    }

    toggle() {
        if (this._destroyed || Main.sessionMode.isLocked)
            return;
        const appId = this._resolveAppId();
        if (!appId) {
            Main.notify('Scratchpad', 'Nenhum aplicativo configurado ou encontrado para a gaveta.');
            return;
        }

        const win = this._findExistingWindow(appId);
        if (win) {
            const activeWs = global.workspace_manager.get_active_workspace();
            const isVisibleHere = !win.minimized && win.get_workspace?.() === activeWs;
            if (isVisibleHere && win.has_focus?.())
                this._stashWindow(win);
            else
                this._revealWindow(win);
            return;
        }

        // Já existe um lançamento em andamento → evita abrir duas janelas
        if (this._waitSig)
            return;

        // Ainda não está aberto → lança o app e captura a janela criada
        this._cancelPendingLaunch();
        const curFocus = global.display.get_focus_window();
        if (curFocus) this._prevFocus = curFocus;

        const targetBase = appId.replace(/\.desktop$/i, '').toLowerCase();
        this._waitSig = global.display.connect('window-created', (_d, newWin) => {
            if (!newWin || newWin.is_skip_taskbar?.()) return;
            const app = this._tracker.get_window_app(newWin);
            const gotId = (app?.get_id?.() || newWin.get_gtk_application_id?.() || newWin.get_wm_class?.() || '').toLowerCase();
            if (!gotId.includes(targetBase.split('.').pop()) && app?.get_id?.() !== appId)
                return;
            this._cancelPendingLaunch();
            this._applyIdleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                this._applyIdleId = 0;
                if (!this._destroyed)
                    this._revealWindow(newWin);
                return GLib.SOURCE_REMOVE;
            });
        });

        this._waitTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 6, () => {
            this._waitTimerId = 0;
            this._cancelPendingLaunch();
            return GLib.SOURCE_REMOVE;
        });

        try {
            const app = this._appSystem.lookup_app(appId);
            if (app)
                app.open_new_window(-1);
            else
                GioUnix.DesktopAppInfo.new(appId)?.launch([], null);
        } catch (e) {
            this._cancelPendingLaunch();
            Main.notify('Scratchpad', `Não foi possível abrir ${appId}: ${e.message}`);
        }
    }

    setLocked(locked) {
        if (locked) {
            this._cancelPendingLaunch();
            this._hideBackdrop();
            if (this._isWindowValid(this._win) && !this._win.minimized) {
                try { this._win.minimize(); } catch (_e) {}
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._unbindKey();
        this._cancelPendingLaunch();
        this._detachWindow(true);
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._prevFocus = null;
    }
}
