// Alt+Tab Moderno em Vidro (Control Center Glass) com Prévia ao Vivo (Clutter.Clone):
// - Substitui switch-applications / switch-windows via setCustomKeybindingHandler (restaura no destroy).
// - Miniaturas ao vivo das janelas com indicador de workspace, ícone do app e estado minimizado/fixado.
// - Atalhos diretos no switcher: Tab/Setas navegam, W fecha, M minimiza, T fixa no topo, / ou Ctrl+F filtra.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {fuzzyMatch} from './fuzzySearch.js';

const BINDINGS = [
    'switch-applications',
    'switch-applications-backward',
    'switch-windows',
    'switch-windows-backward',
];

const CARD_W = 216;
const THUMB_W = 196;
const THUMB_H = 114;

export class GlassSwitcherController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._hooked = false;

        this._wrap = null;
        this._blur = null;
        this._grab = null;
        this._capId = 0;
        this._blurIdleId = 0;
        this._entry = null;
        this._scroll = null;
        this._strip = null;
        this._filterMode = false;
        this._wsOnly = false;
        this._allWindows = [];
        this._windows = [];
        this._cards = [];
        this._selIdx = 0;
        this._tracker = Shell.WindowTracker.get_default();
    }

    enable() {
        this._destroyed = false;
        this._syncHook();
        this._settings.connectObject(
            'changed::alt-tab-enabled', () => this._syncHook(),
            this
        );
    }

    _syncHook() {
        const want = !this._destroyed && this._settings.get_boolean('alt-tab-enabled');
        if (want && !this._hooked) {
            for (const name of BINDINGS) {
                try {
                    Main.wm.setCustomKeybindingHandler(
                        name,
                        Shell.ActionMode.NORMAL,
                        (display, win, binding) => this._onTrigger(display, win, binding)
                    );
                } catch (e) {
                    console.error(`[meny] glassSwitcher bind ${name}: ${e.message}`);
                }
            }
            this._hooked = true;
        } else if (!want && this._hooked) {
            this.close();
            this._restoreHandlers();
            this._hooked = false;
        }
    }

    _restoreHandlers() {
        for (const name of BINDINGS) {
            try {
                Main.wm.setCustomKeybindingHandler(
                    name,
                    Shell.ActionMode.NORMAL,
                    Main.wm._startSwitcher.bind(Main.wm)
                );
            } catch (_e) {}
        }
    }

    _activeMonitor() {
        const [px, py] = global.get_pointer();
        for (const m of Main.layoutManager.monitors) {
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _collectWindows() {
        const allWs = this._settings.get_boolean('alt-tab-all-workspaces');
        const activeWs = global.workspace_manager.get_active_workspace();
        try {
            return global.display
                .get_tab_list(Meta.TabList.NORMAL_ALL, allWs ? null : activeWs)
                .filter(w => w && !w.is_skip_taskbar?.());
        } catch (_e) {
            return [];
        }
    }

    _onTrigger(_display, _win, binding) {
        if (this._destroyed || Main.sessionMode.isLocked)
            return;
        const backward = binding?.get_name?.().endsWith('-backward') ?? false;
        if (this._wrap) {
            this._step(backward ? -1 : 1);
            return;
        }
        const wins = this._collectWindows();
        if (!wins.length)
            return;
        const initialIdx = wins.length > 1
            ? (backward ? wins.length - 1 : 1)
            : 0;
        this._open(wins, initialIdx);
    }

    _open(wins, initialIdx) {
        this._allWindows = wins;
        this._windows = [...wins];
        this._selIdx = Math.max(0, Math.min(wins.length - 1, initialIdx));
        this._filterMode = false;

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-switcher',
            reactive: true,
        });

        // Cabeçalho com filtro instantâneo
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-switcher-hdr'});
        hdr.add_child(new St.Icon({
            icon_name: 'focus-windows-symbolic',
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 210,
        }));
        hdr.add_child(new St.Label({
            text: `Janelas abertas (${wins.length})`,
            style_class: 'sd-cc-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const entry = new St.Entry({
            hint_text: 'Filtrar (/)…',
            style_class: 'sd-switcher-entry',
            can_focus: true,
            reactive: true,
            width: 190,
        });
        entry.clutter_text.editable = true;
        entry.clutter_text.connect('text-changed', () => {
            if (!this._wrap) return;
            this._filterMode = true;
            this._applyFilter(entry.get_text());
        });
        entry.clutter_text.connect('activate', () => this._activateSelected());
        hdr.add_child(entry);
        wrap.add_child(hdr);

        // Faixa horizontal com scroll de cards ao vivo
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.NEVER,
            overlay_scrollbars: true,
            style_class: 'sd-switcher-scroll',
        });
        const strip = new St.BoxLayout({style_class: 'sd-switcher-strip'});
        scroll.set_child(strip);
        wrap.add_child(scroll);

        // Rodapé de atalhos (compacto para caber mesmo em 480 px)
        wrap.add_child(new St.Label({
            text: 'Tab/←→ · W fechar · M min · T fixar · E guardar · 1-9 área · S esta área · / filtrar',
            style_class: 'sd-palette-foot',
            x_align: Clutter.ActorAlign.CENTER,
        }));

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        this._entry = entry;
        this._scroll = scroll;
        this._strip = strip;

        this._renderCards();

        const mon = this._activeMonitor();
        const maxW = Math.min(1180, Math.max(480, (mon?.width ?? 1280) - 96));
        const desiredW = Math.min(maxW, Math.max(480, this._windows.length * (CARD_W + 10) + 34));
        wrap.width = desiredW;
        const x = mon ? Math.round(mon.x + (mon.width - desiredW) / 2) : 200;
        const y = mon ? Math.round(mon.y + (mon.height - 268) / 2) : 260;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 24, {blurRadius: 32, brightness: 0.86});
        } catch (_e) {}
        const syncBlur = () => {
            if (!wrap.get_stage()) return;
            const [bx, by] = wrap.get_position();
            const [bw, bh] = wrap.get_size();
            if (bw > 0 && bh > 0) this._blur?.layout(bx, by, bw, bh);
        };
        wrap.connect('notify::allocation', syncBlur);

        wrap.set({opacity: 0, scale_x: 0.96, scale_y: 0.96});
        wrap.set_pivot_point(0.5, 0.5);
        wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 130,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: syncBlur,
        });

        try {
            this._grab = Main.pushModal(wrap, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            this.close();
            return;
        }
        wrap.grab_key_focus();

        // Se o usuário soltou Alt/Super/Ctrl antes de o pushModal concluir, ativa imediatamente
        const [, , curMods] = global.get_pointer();
        const holdMask = Clutter.ModifierType.MOD1_MASK |
            Clutter.ModifierType.SUPER_MASK |
            Clutter.ModifierType.CONTROL_MASK;
        if (!(curMods & holdMask)) {
            this._activateSelected();
            return;
        }

        this._capId = wrap.connect('captured-event', (_a, ev) => {
            const t = ev.type();
            if (t === Clutter.EventType.KEY_RELEASE) {
                const sym = ev.get_key_symbol();
                if (!this._filterMode &&
                    (sym === Clutter.KEY_Alt_L || sym === Clutter.KEY_Alt_R ||
                     sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R ||
                     sym === Clutter.KEY_Control_L || sym === Clutter.KEY_Control_R ||
                     sym === Clutter.KEY_ISO_Level3_Shift)) {
                    this._activateSelected();
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                const state = ev.get_state();
                const entryFocused = this._entry?.clutter_text?.has_key_focus?.() ?? false;

                if (sym === Clutter.KEY_Escape) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
                    this._activateSelected();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Tab || sym === Clutter.KEY_KP_Tab) {
                    const back = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
                    this._step(back ? -1 : 1);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_ISO_Left_Tab) {
                    this._step(-1);
                    return Clutter.EVENT_STOP;
                }
                if (!entryFocused && (sym === Clutter.KEY_Right || sym === Clutter.KEY_KP_Right)) {
                    this._step(1);
                    return Clutter.EVENT_STOP;
                }
                if (!entryFocused && (sym === Clutter.KEY_Left || sym === Clutter.KEY_KP_Left)) {
                    this._step(-1);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_slash ||
                    ((state & Clutter.ModifierType.CONTROL_MASK) !== 0 && (sym === Clutter.KEY_f || sym === Clutter.KEY_F))) {
                    this._filterMode = true;
                    this._entry?.grab_key_focus();
                    return Clutter.EVENT_STOP;
                }
                if (!entryFocused) {
                    if (sym === Clutter.KEY_w || sym === Clutter.KEY_W || sym === Clutter.KEY_Delete) {
                        this._closeSelectedWindow();
                        return Clutter.EVENT_STOP;
                    }
                    if (sym === Clutter.KEY_m || sym === Clutter.KEY_M) {
                        this._toggleMinimizeSelected();
                        return Clutter.EVENT_STOP;
                    }
                    if (sym === Clutter.KEY_t || sym === Clutter.KEY_T) {
                        this._togglePinSelected();
                        return Clutter.EVENT_STOP;
                    }
                    if (sym === Clutter.KEY_e || sym === Clutter.KEY_E) {
                        this._stashSelectedWindow();
                        return Clutter.EVENT_STOP;
                    }
                    if (sym === Clutter.KEY_s || sym === Clutter.KEY_S) {
                        this._wsOnly = !this._wsOnly;
                        this._applyFilter(this._entry?.get_text?.() ?? '');
                        return Clutter.EVENT_STOP;
                    }
                    if (sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
                        this._moveSelectedToWorkspace(sym - Clutter.KEY_1);
                        return Clutter.EVENT_STOP;
                    }
                }
            }
            if (t === Clutter.EventType.BUTTON_PRESS) {
                const [mx, my] = ev.get_coords();
                const [px, py] = wrap.get_transformed_position();
                const [pw, ph] = wrap.get_transformed_size();
                if (mx < px || mx > px + pw || my < py || my > py + ph) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._blurIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._blurIdleId = 0;
            syncBlur();
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyFilter(raw) {
        const q = (raw || '').trim();
        const fuzzy = this._settings?.get_boolean('fuzzy-search-enabled') ?? true;
        const activeWsIdx = global.workspace_manager.get_active_workspace_index();
        const base = this._wsOnly
            ? this._allWindows.filter(w => (w.get_workspace?.()?.index?.() ?? activeWsIdx) === activeWsIdx)
            : [...this._allWindows];
        this._windows = !q
            ? base
            : base.filter(w => {
                const app = this._tracker.get_window_app(w);
                const hay = `${w.get_title() || ''} ${w.get_wm_class() || ''} ${app?.get_name?.() || ''}`;
                return fuzzyMatch(hay, q, fuzzy);
            });
        this._selIdx = 0;
        this._renderCards();
    }

    _renderCards() {
        if (!this._strip) return;
        this._strip.destroy_all_children();
        this._cards = [];

        if (!this._windows.length) {
            this._strip.add_child(new St.Label({
                text: 'Nenhuma janela corresponde ao filtro.',
                style_class: 'sd-devports-empty',
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
            }));
            return;
        }

        const activeWsIdx = global.workspace_manager.get_active_workspace_index();

        this._windows.forEach((win, idx) => {
            const app = this._tracker.get_window_app(win);
            const wsIdx = win.get_workspace?.()?.index?.() ?? activeWsIdx;

            const inner = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-switcher-card-inner',
                width: CARD_W - 16,
            });

            // Área de prévia ao vivo (Clutter.Clone)
            const previewBox = new St.Widget({
                style_class: 'sd-switcher-thumb',
                width: THUMB_W,
                height: THUMB_H,
                clip_to_allocation: true,
            });

            const comp = win.get_compositor_private?.();
            if (comp && !win.minimized && comp.width > 0 && comp.height > 0) {
                const scale = Math.min(THUMB_W / comp.width, THUMB_H / comp.height);
                const cw = Math.max(1, Math.round(comp.width * scale));
                const ch = Math.max(1, Math.round(comp.height * scale));
                const clone = new Clutter.Clone({
                    source: comp,
                    width: cw,
                    height: ch,
                    x: Math.round((THUMB_W - cw) / 2),
                    y: Math.round((THUMB_H - ch) / 2),
                });
                previewBox.add_child(clone);
            } else {
                const fallback = new St.Bin({
                    width: THUMB_W,
                    height: THUMB_H,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: app
                        ? app.create_icon_texture(48)
                        : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 44}),
                });
                previewBox.add_child(fallback);
            }

            // Badges sobrepostos (Workspace + Minimizada/Fixada)
            const wsBadge = new St.Label({
                text: `Área ${wsIdx + 1}`,
                style_class: wsIdx !== activeWsIdx ? 'sd-switcher-ws sd-switcher-ws-other' : 'sd-switcher-ws',
                x: 6,
                y: 6,
            });
            previewBox.add_child(wsBadge);

            if (win.is_above?.()) {
                const pinBadge = new St.Bin({
                    style_class: 'sd-switcher-pin',
                    x: THUMB_W - 24,
                    y: 6,
                    child: new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 11}),
                });
                previewBox.add_child(pinBadge);
            } else if (win.minimized) {
                const minLbl = new St.Label({
                    text: 'Min',
                    style_class: 'sd-switcher-ws',
                    x: THUMB_W - 34,
                    y: 6,
                });
                previewBox.add_child(minLbl);
            }
            inner.add_child(previewBox);

            // Rodapé do card: ícone + título
            const metaRow = new St.BoxLayout({style_class: 'sd-switcher-meta', x_expand: true});
            const appIco = app
                ? app.create_icon_texture(18)
                : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 18});
            appIco.y_align = Clutter.ActorAlign.CENTER;
            metaRow.add_child(appIco);

            const titleCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const tLbl = new St.Label({
                text: win.get_title() || app?.get_name?.() || 'Janela',
                style_class: 'sd-cc-title',
            });
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            const aLbl = new St.Label({
                text: app?.get_name?.() || win.get_wm_class() || '',
                style_class: 'sd-cc-sub',
            });
            aLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            titleCol.add_child(tLbl);
            titleCol.add_child(aLbl);
            metaRow.add_child(titleCol);
            inner.add_child(metaRow);

            const card = new St.Button({
                style_class: idx === this._selIdx ? 'button sd-switcher-card sd-switcher-card-on' : 'button sd-switcher-card',
                can_focus: false,
                width: CARD_W,
                child: inner,
            });
            card.connect('clicked', () => {
                this._selIdx = idx;
                this._activateSelected();
            });
            card.connect('enter-event', () => {
                this._select(idx);
                return Clutter.EVENT_PROPAGATE;
            });
            card.set_pivot_point(0.5, 0.5);
            this._strip.add_child(card);
            this._cards.push(card);
        });
        this._applyDepthVisuals(false);
    }

    _allowDepthAnim() {
        try {
            const st = St.Settings.get();
            if (!st.enable_animations)
                return false;
            if (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE)
                return false;
        } catch (_e) {}
        return true;
    }

    _applyDepthVisuals(animate = true) {
        const doAnim = animate && this._allowDepthAnim();
        for (let i = 0; i < this._cards.length; i++) {
            const c = this._cards[i];
            const on = i === this._selIdx;
            const target = on
                ? {scale_x: 1.045, scale_y: 1.045, translation_y: -4, opacity: 255}
                : {scale_x: 0.96, scale_y: 0.96, translation_y: 0, opacity: 205};
            if (on)
                c.add_style_class_name('sd-switcher-card-on');
            else
                c.remove_style_class_name('sd-switcher-card-on');
            if (doAnim) {
                c.ease({
                    ...target,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_OUT_EXPO,
                });
            } else {
                c.remove_all_transitions();
                c.set(target);
            }
        }
    }

    _step(delta) {
        if (!this._windows.length) return;
        this._select((this._selIdx + delta + this._windows.length) % this._windows.length);
    }

    _select(idx) {
        if (!this._cards.length) return;
        this._selIdx = Math.max(0, Math.min(this._cards.length - 1, idx));
        this._applyDepthVisuals(true);
        if (this._scroll && this._cards[this._selIdx]) {
            try { ensureActorVisibleInScrollView(this._scroll, this._cards[this._selIdx]); } catch (_e) {}
        }
    }

    _activateSelected() {
        const win = this._windows[this._selIdx];
        this.close();
        if (!win) return;
        try {
            const ws = win.get_workspace?.();
            const now = global.get_current_time();
            if (ws && ws !== global.workspace_manager.get_active_workspace())
                ws.activate(now);
            if (win.minimized)
                win.unminimize();
            Main.activateWindow(win, now);
        } catch (e) {
            console.error(`[meny] glassSwitcher activate: ${e.message}`);
        }
    }

    _closeSelectedWindow() {
        const win = this._windows[this._selIdx];
        if (!win) return;
        try { win.delete(global.get_current_time()); } catch (_e) {}
        this._allWindows = this._allWindows.filter(w => w !== win);
        this._windows = this._windows.filter(w => w !== win);
        if (!this._windows.length) {
            this.close();
            return;
        }
        this._selIdx = Math.min(this._selIdx, this._windows.length - 1);
        this._renderCards();
    }

    _toggleMinimizeSelected() {
        const win = this._windows[this._selIdx];
        if (!win) return;
        try {
            if (win.minimized) win.unminimize();
            else win.minimize();
        } catch (_e) {}
        this._renderCards();
    }

    _togglePinSelected() {
        const win = this._windows[this._selIdx];
        if (!win) return;
        const pinCtl = global._shelldeck?.windowPinPip;
        if (pinCtl?.toggleWindowPin)
            pinCtl.toggleWindowPin(win);
        else {
            try {
                if (win.is_above?.()) win.unmake_above();
                else win.make_above();
            } catch (_e) {}
        }
        this._renderCards();
    }

    _stashSelectedWindow() {
        const win = this._windows[this._selIdx];
        if (!win) return;
        const stash = global._shelldeck?.edgeStash;
        if (stash?.stashWindow?.(win)) {
            this._allWindows = this._allWindows.filter(w => w !== win);
            this._windows = this._windows.filter(w => w !== win);
            if (!this._windows.length) {
                this.close();
                return;
            }
            this._selIdx = Math.min(this._selIdx, this._windows.length - 1);
            this._renderCards();
        }
    }

    _moveSelectedToWorkspace(wsIndex) {
        const win = this._windows[this._selIdx];
        if (!win) return;
        const wm = global.workspace_manager;
        const n = wm.get_n_workspaces?.() ?? 0;
        if (wsIndex < 0 || wsIndex >= n)
            return;
        try {
            win.change_workspace_by_index(wsIndex, false);
            if (this._wsOnly)
                this._applyFilter(this._entry?.get_text?.() ?? '');
            else
                this._renderCards();
        } catch (_e) {}
    }

    close() {
        this._wsOnly = false;
        if (this._blurIdleId) {
            GLib.source_remove(this._blurIdleId);
            this._blurIdleId = 0;
        }
        if (this._capId && this._wrap) {
            try { this._wrap.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
        this._entry = null;
        this._scroll = null;
        this._strip = null;
        this._allWindows = [];
        this._windows = [];
        this._cards = [];
        this._filterMode = false;
    }

    setLocked(locked) {
        if (locked) this.close();
    }

    destroy() {
        this._destroyed = true;
        this.close();
        if (this._hooked) {
            this._restoreHandlers();
            this._hooked = false;
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
