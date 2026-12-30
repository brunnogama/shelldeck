// Edge Stash (#9) — Guardar janelas na borda da tela como abas translúcidas flutuantes (gnome-blur)
// Pressione o atalho (padrão Super+Shift+E) para guardar a janela focada na borda;
// clique na aba para trazer de volta imediatamente, ou clique com o botão direito para desfixar.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const KEYBINDING = 'edge-stash-shortcut';
const MAX_STASHED = 6;
const TAB_W = 34;
const TAB_H = 44;

export class EdgeStashController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._stashed = []; // [{win, app, tab}]
        this._rail = null;
        this._kbAdded = false;
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        this._syncRailVisibility();
    }

    enable() {
        this._destroyed = false;
        this._buildRail();
        this._syncKeybinding();

        this._settings.connectObject(
            'changed::edge-stash-enabled', () => {
                this._syncKeybinding();
                if (!this._settings.get_boolean('edge-stash-enabled'))
                    this._restoreAll();
                this._syncRailVisibility();
            },
            'changed::edge-stash-side', () => this._layoutRail(),
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => this._layoutRail(), this);
        Main.overview.connectObject(
            'showing', () => this._syncRailVisibility(),
            'hidden', () => this._syncRailVisibility(),
            this
        );
    }

    _syncKeybinding() {
        if (this._kbAdded) {
            try { Main.wm.removeKeybinding(KEYBINDING); } catch (_e) {}
            this._kbAdded = false;
        }
        if (this._destroyed || !this._settings.get_boolean('edge-stash-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                KEYBINDING,
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL,
                () => this.toggleFocusedWindow()
            );
            this._kbAdded = true;
        } catch (e) {
            console.error(`[meny] edgeStash keybinding: ${e.message}`);
        }
    }

    _buildRail() {
        this._rail = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-edge-stash-rail',
            reactive: false,
            visible: false,
        });
        Main.layoutManager.addChrome(this._rail, {affectsStruts: false, trackFullscreen: false});
    }

    toggleFocusedWindow() {
        if (this._destroyed || this._locked || !this._settings.get_boolean('edge-stash-enabled'))
            return;
        const win = global.display.get_focus_window();
        if (!win || win.get_window_type() !== Meta.WindowType.NORMAL) {
            // Se não há janela normal focada, restaura a última guardada
            if (this._stashed.length > 0)
                this._popEntry(this._stashed[this._stashed.length - 1], true);
            return;
        }
        const existing = this._stashed.find(e => e.win === win);
        if (existing) {
            this._popEntry(existing, true);
            return;
        }
        this._stashWindow(win);
    }

    stashWindow(win) {
        if (this._destroyed || this._locked || !win)
            return false;
        if (!this._settings?.get_boolean('edge-stash-enabled'))
            return false;
        if (this._stashed.some(e => e.win === win))
            return false;
        return this._stashWindow(win);
    }

    _stashWindow(win) {
        if (!win || !win.can_minimize?.() || this._stashed.length >= MAX_STASHED)
            return false;
        if (this._stashed.some(e => e.win === win))
            return false;
        const tracker = Shell.WindowTracker.get_default();
        const app = tracker.get_window_app(win);
        const icon = app?.create_icon_texture?.(20) ?? new St.Icon({
            icon_name: 'application-x-executable-symbolic',
            icon_size: 18,
        });

        const tab = new St.Button({
            style_class: 'sd-edge-stash-tab',
            reactive: true,
            can_focus: false,
            width: TAB_W,
            height: TAB_H,
            child: icon,
        });

        const entry = {win, app, tab};
        tab.connect('button-press-event', (_a, ev) => {
            const btn = ev.get_button();
            if (btn === 1) {
                this._popEntry(entry, true);
                return Clutter.EVENT_STOP;
            }
            if (btn === 3) {
                this._popEntry(entry, false);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Se a janela for fechada ou restaurada por fora (ex.: Alt+Tab), remove a aba automaticamente
        win.connectObject(
            'unmanaged', () => this._removeEntry(entry),
            'notify::minimized', () => {
                if (!this._destroyed && !win.minimized)
                    this._removeEntry(entry);
            },
            this
        );

        this._stashed.push(entry);
        this._rail.add_child(tab);
        try { win.minimize(); } catch (_e) {}

        this._syncRailVisibility();
        this._layoutRail();
        return true;
    }

    _popEntry(entry, activate = true) {
        if (!entry)
            return;
        const win = entry.win;
        this._removeEntry(entry);
        if (win) {
            try {
                if (win.minimized)
                    win.unminimize();
                if (activate)
                    Main.activateWindow(win);
            } catch (_e) {}
        }
    }

    _removeEntry(entry) {
        const idx = this._stashed.indexOf(entry);
        if (idx < 0)
            return;
        this._stashed.splice(idx, 1);
        try { entry.win?.disconnectObject(this); } catch (_e) {}
        try { entry.tab?.destroy(); } catch (_e) {}
        this._syncRailVisibility();
        this._layoutRail();
        return true;
    }

    _restoreAll() {
        for (const entry of [...this._stashed])
            this._popEntry(entry, false);
    }

    _syncRailVisibility() {
        if (!this._rail)
            return;
        const show = !this._destroyed &&
            !this._locked &&
            !Main.sessionMode.isLocked &&
            !Main.overview.visible &&
            this._settings.get_boolean('edge-stash-enabled') &&
            this._stashed.length > 0;
        this._rail.visible = show;
    }

    _layoutRail() {
        if (this._destroyed || !this._rail || !this._stashed.length)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const side = this._settings.get_string('edge-stash-side') === 'left' ? 'left' : 'right';
        const totalH = this._stashed.length * TAB_H + Math.max(0, this._stashed.length - 1) * 6;
        const x = side === 'left' ? mon.x : (mon.x + mon.width - TAB_W);
        const y = Math.round(mon.y + (mon.height - totalH) / 2);

        this._rail.remove_style_class_name('sd-edge-stash-left');
        this._rail.remove_style_class_name('sd-edge-stash-right');
        this._rail.add_style_class_name(side === 'left' ? 'sd-edge-stash-left' : 'sd-edge-stash-right');
        this._rail.set_position(x, y);
    }

    destroy() {
        this._destroyed = true;
        if (this._kbAdded) {
            try { Main.wm.removeKeybinding(KEYBINDING); } catch (_e) {}
            this._kbAdded = false;
        }
        this._restoreAll();
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        if (this._rail) {
            try { Main.layoutManager.removeChrome(this._rail); } catch (_e) {}
            try { this._rail.destroy(); } catch (_e) {}
            this._rail = null;
        }
    }
}
