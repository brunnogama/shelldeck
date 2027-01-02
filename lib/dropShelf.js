// Prateleira Flutuante de Arquivos ("Drop Shelf" — estilo Yoink / Dropover nativo para GNOME Wayland).
// - Ao arrastar arquivos até a borda esquerda (ou Super+Shift+D), abre uma bandeja em vidro fosco
//   que segura múltiplos arquivos enquanto você troca de janela/workspace.
// - Arraste qualquer item para fora, envie tudo para o S26 (Taildrop) ou compacte em ZIP em 1 clique!
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {buildContextualActions, DropQuickActionRunner} from './dropQuickActions.js';
import {attachFileDrag} from './fileDrag.js';
import {attachQuickLook, closeQuickLook} from './quickLook.js';

function fmtSize(b) {
    if (!Number.isFinite(b) || b < 0) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${Math.round(b / 1024)} KB`;
    return `${(b / 1048576).toFixed(1)} MB`;
}

export class DropShelfController {
    constructor(settings, sendPhoneFiles = null) {
        this._settings = settings;
        this._sendPhoneFiles = sendPhoneFiles;
        this._destroyed = false;
        this._keybound = false;

        this._items = []; // [{path, name, size, icon}]
        this._listeners = new Set();
        this._open = false;
        this._wrap = null;
        this._blur = null;
        this._list = null;
        this._countLbl = null;
        this._dnd = null;
        this._dndActive = false;
        this._dndOver = false;
        this._dndFiles = null;
        this._dndFetching = false;
        this._dndPendingDrop = false;
        this._enabled = false;
        this._locked = false;
        this._edgeTriggers = [];
        this._edgeMonIdx = -1;
        this._edgeTab = null;
        this._edgeTabIcon = null;
        this._edgeTabBadge = null;
        this._collapseTimerId = 0;
        this._autoHide = false;
        this._closedAtUs = 0;
        this._quickBox = null;
        this._quickRunner = new DropQuickActionRunner(paths => this.addPaths(paths));
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        this._destroyed = false;
        this._locked = Boolean(Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog');
        this._bindKey();
        this._setupDnd();
        this._rebuildEdgeTriggers();
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._rebuildEdgeTriggers();
            this._syncEdgeTab();
            if (this._open)
                this._position();
        }, this);
        Main.overview.connectObject(
            'showing', () => {
                this._syncEdgeTriggersVisibility();
                this._syncEdgeTab();
            },
            'hidden', () => {
                this._syncEdgeTriggersVisibility();
                this._syncEdgeTab();
            },
            this
        );
        Main.sessionMode.connectObject('updated', () => {
            this.setLocked(Main.sessionMode.isLocked || Main.sessionMode.currentMode === 'unlock-dialog');
        }, this);
        this._settings.connectObject(
            'changed::drop-shelf-enabled', () => {
                this._bindKey();
                this._rebuildEdgeTriggers();
                if (!this._settings.get_boolean('drop-shelf-enabled'))
                    this.close();
                this._syncEdgeTab();
            },
            'changed::drop-shelf-edge', () => {
                this._rebuildEdgeTriggers();
                this._syncEdgeTab();
            },
            'changed::drop-shelf-shortcut', () => this._bindKey(),
            this
        );
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._dndActive = false;
            this._dndOver = false;
            this.close();
        }
        this._syncEdgeTriggersVisibility();
        this._syncEdgeTab();
    }

    _hasOuterLeftEdge(mon) {
        if (!mon)
            return false;
        for (const other of Main.layoutManager.monitors) {
            if (!other || other.index === mon.index)
                continue;
            const touchingLeft = Math.abs((other.x + other.width) - mon.x) <= 2;
            const verticalOverlap = other.y < mon.y + mon.height && other.y + other.height > mon.y;
            if (touchingLeft && verticalOverlap)
                return false;
        }
        return true;
    }

    _clearEdgeTriggers() {
        for (const strip of this._edgeTriggers) {
            try { Main.layoutManager.removeChrome(strip); } catch (_e) {}
            try { strip.destroy(); } catch (_e) {}
        }
        this._edgeTriggers = [];
    }

    _syncEdgeTriggersVisibility() {
        const show = Boolean(!this._destroyed && !this._locked &&
            !Main.sessionMode.isLocked && !Main.overview.visible &&
            this._settings.get_boolean('drop-shelf-enabled') &&
            this._settings.get_boolean('drop-shelf-edge'));
        for (const strip of this._edgeTriggers)
            strip.visible = show;
    }

    // Faixa fina (2 px) apenas na borda esquerda EXTERNA (sem monitor vizinho à esquerda),
    // com trackFullscreen: true para nunca interferir em vídeos/jogos/apps em tela cheia.
    _rebuildEdgeTriggers() {
        this._clearEdgeTriggers();
        if (this._destroyed || !this._settings.get_boolean('drop-shelf-enabled') ||
            !this._settings.get_boolean('drop-shelf-edge'))
            return;
        for (const mon of Main.layoutManager.monitors) {
            if (!mon || mon.height < 220 || !this._hasOuterLeftEdge(mon))
                continue;
            const strip = new St.Widget({
                reactive: true,
                can_focus: false,
                visible: false,
                x: mon.x,
                y: mon.y + 80,
                width: 2,
                height: Math.max(80, mon.height - 180),
                style: 'background-color: transparent;',
            });
            Main.layoutManager.addChrome(strip, {affectsStruts: false, trackFullscreen: true});
            this._edgeTriggers.push(strip);
        }
        this._syncEdgeTriggersVisibility();
    }

    _monitorAt(x, y) {
        for (const m of Main.layoutManager.monitors) {
            if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _unbindKey() {
        if (this._keybound) {
            try { Main.wm.removeKeybinding('drop-shelf-shortcut'); } catch (_e) {}
            this._keybound = false;
        }
    }

    _bindKey() {
        this._unbindKey();
        if (this._destroyed || !this._settings.get_boolean('drop-shelf-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'drop-shelf-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
            this._keybound = true;
        } catch (e) {
            console.error(`[meny] dropShelf keybinding: ${e.message}`);
        }
    }

    get count() {
        return this._items.length;
    }

    subscribe(fn) {
        if (typeof fn !== 'function') return () => {};
        this._listeners.add(fn);
        try { fn(this._items.length); } catch (_e) {}
        return () => this._listeners.delete(fn);
    }

    _emitCount() {
        const n = this._items.length;
        for (const fn of [...this._listeners]) {
            try { fn(n); } catch (_e) {}
        }
    }

    _cancelCollapseTimer() {
        if (this._collapseTimerId) {
            GLib.source_remove(this._collapseTimerId);
            this._collapseTimerId = 0;
        }
    }

    _scheduleCollapse(delayMs = 380) {
        this._cancelCollapseTimer();
        if (this._destroyed || !this._open || !this._autoHide || this._dndActive)
            return;
        this._collapseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._collapseTimerId = 0;
            if (this._destroyed || !this._open || this._dndActive)
                return GLib.SOURCE_REMOVE;
            if (this._wrap?.hover || this._edgeTab?.hover)
                return GLib.SOURCE_REMOVE;
            this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resolveEdgeMonitor() {
        const cached = this._edgeMonIdx >= 0 ? Main.layoutManager.monitors[this._edgeMonIdx] : null;
        if (cached && this._hasOuterLeftEdge(cached))
            return cached;
        const primary = Main.layoutManager.primaryMonitor;
        if (primary && this._hasOuterLeftEdge(primary))
            return primary;
        for (const mon of Main.layoutManager.monitors) {
            if (mon && this._hasOuterLeftEdge(mon))
                return mon;
        }
        return primary;
    }

    _ensureEdgeTab() {
        if (this._edgeTab)
            return;
        const grip = new St.Widget({
            style_class: 'sd-shelf-tab-grip',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._edgeTabIcon = new St.Icon({
            icon_name: 'folder-documents-symbolic',
            icon_size: 18,
            style_class: 'sd-shelf-tab-ico',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._edgeTabBadge = new St.Label({
            text: '1',
            style_class: 'sd-shelf-tab-badge',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-shelf-tab-col',
            y_align: Clutter.ActorAlign.CENTER,
        });
        col.add_child(this._edgeTabIcon);
        col.add_child(this._edgeTabBadge);

        const inner = new St.BoxLayout({
            style_class: 'sd-shelf-tab-inner',
            y_align: Clutter.ActorAlign.CENTER,
        });
        inner.add_child(grip);
        inner.add_child(col);

        const tab = new St.Button({
            style_class: 'sd-shelf-tab',
            reactive: true,
            track_hover: true,
            can_focus: false,
            visible: false,
            accessible_name: 'Prateleira de arquivos',
            child: inner,
        });
        tab.connect('notify::hover', () => {
            if (this._destroyed || this._locked || !tab.hover)
                return;
            if ((GLib.get_monotonic_time() - this._closedAtUs) < 350_000)
                return;
            this._cancelCollapseTimer();
            if (!this._open)
                this.open(null, {fromEdge: true, monitor: this._resolveEdgeMonitor(), autoHide: true});
        });
        tab.connect('clicked', () => {
            if (this._destroyed || this._locked)
                return;
            this._cancelCollapseTimer();
            this.open(null, {fromEdge: true, monitor: this._resolveEdgeMonitor(), autoHide: true});
        });

        Main.layoutManager.addTopChrome(tab, {affectsStruts: false, trackFullscreen: true});
        this._edgeTab = tab;
    }

    _syncEdgeTab() {
        const shouldShow = Boolean(
            !this._destroyed &&
            !this._locked &&
            !Main.sessionMode.isLocked &&
            !Main.overview.visible &&
            this._settings?.get_boolean('drop-shelf-enabled') &&
            this._items.length > 0 &&
            !this._open
        );
        if (!shouldShow) {
            if (this._edgeTab)
                this._edgeTab.visible = false;
            return;
        }
        this._ensureEdgeTab();
        const first = this._items[0];
        if (first?.icon) {
            this._edgeTabIcon.gicon = first.icon;
        } else {
            this._edgeTabIcon.gicon = null;
            this._edgeTabIcon.icon_name = 'folder-documents-symbolic';
        }
        this._edgeTabBadge.text = String(this._items.length);

        const mon = this._resolveEdgeMonitor();
        if (mon) {
            const [, natH] = this._edgeTab.get_preferred_height(-1);
            const h = Math.max(64, Math.round(natH || 74));
            this._edgeTab.set_position(mon.x, Math.round(mon.y + (mon.height - h) / 2));
        }
        if (!this._edgeTab.visible) {
            this._edgeTab.visible = true;
            this._edgeTab.remove_all_transitions();
            this._edgeTab.set({opacity: 0, translation_x: -16});
            this._edgeTab.ease({
                opacity: 255,
                translation_x: 0,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
        }
    }

    clear() {
        if (!this._items.length) return;
        this._items = [];
        this._emitCount();
        this._render();
        this._syncEdgeTab();
        if (this._open && this._autoHide)
            this.close();
    }

    toggle(anchor = null) {
        if (this._open) this.close();
        else this.open(anchor);
    }

    _setupDnd() {
        const dnd = global.backend?.get_dnd?.();
        if (!dnd) return;
        this._dnd = dnd;
        dnd.connectObject(
            'dnd-enter', () => {
                if (this._locked || Main.sessionMode.isLocked || !this._settings.get_boolean('drop-shelf-enabled'))
                    return;
                this._dndActive = true;
                this._dndOver = false;
                this._dndFiles = null;
                this._dndFetching = false;
                this._dndPendingDrop = false;
            },
            'dnd-position-change', (_d, x, y) => {
                if (!this._dndActive || this._locked || Main.sessionMode.isLocked ||
                    !this._settings.get_boolean('drop-shelf-enabled'))
                    return;
                const mon = this._monitorAt(x, y);
                const nearEdge = mon && this._hasOuterLeftEdge(mon) &&
                    this._settings.get_boolean('drop-shelf-edge') &&
                    x >= mon.x && x <= mon.x + 34 && y >= mon.y + 80 && y <= mon.y + mon.height - 100;
                if (nearEdge && !this._open) {
                    this._readDndFiles();
                    this.open(null, {fromEdge: true, monitor: mon, autoHide: true});
                }
                if (this._open && this._wrap) {
                    const [wx, wy] = this._wrap.get_transformed_position();
                    const [ww, wh] = this._wrap.get_transformed_size();
                    const over = x >= wx - 10 && x <= wx + ww + 10 && y >= wy - 10 && y <= wy + wh + 10;
                    if (over !== this._dndOver) {
                        this._dndOver = over;
                        if (over) {
                            this._wrap.add_style_class_name('sd-shelf-drop');
                            this._readDndFiles();
                        } else {
                            this._wrap.remove_style_class_name('sd-shelf-drop');
                        }
                    }
                }
            },
            'dnd-leave', () => {
                const wasOver = this._dndOver;
                this._dndActive = false;
                this._dndOver = false;
                this._wrap?.remove_style_class_name('sd-shelf-drop');
                if (!wasOver) {
                    if (this._open && this._autoHide)
                        this._scheduleCollapse(350);
                    return;
                }
                if (this._dndFiles?.length) {
                    const fs = this._dndFiles;
                    this._dndFiles = null;
                    this.addPaths(fs);
                    // Após soltar na borda esquerda, recolhe para o indicador lateral estilo macOS
                    if (this._open && this._autoHide)
                        this._scheduleCollapse(900);
                } else if (this._dndFetching) {
                    this._dndPendingDrop = true;
                }
            },
            this
        );
    }

    _readDndFiles() {
        if (this._dndFiles || this._dndFetching) return;
        const sel = global.display.get_selection();
        const mimes = sel?.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
        const mime = ['text/uri-list', 'x-special/gnome-copied-files'].find(m => mimes.includes(m));
        if (!mime) return;
        this._dndFetching = true;
        try {
            const stream = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, mime, 65536, stream, null, (s, res) => {
                this._dndFetching = false;
                try {
                    s.transfer_finish(res);
                    stream.close(null);
                    const text = new TextDecoder().decode(stream.steal_as_bytes().get_data());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && l.startsWith('file://'))
                        .map(u => { try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; } })
                        .filter(p => p && GLib.file_test(p, GLib.FileTest.EXISTS));
                    this._dndFiles = paths;
                    if (this._dndPendingDrop && !this._destroyed) {
                        this._dndPendingDrop = false;
                        if (paths.length) {
                            this.addPaths(paths);
                            if (this._open && this._autoHide)
                                this._scheduleCollapse(900);
                        }
                    }
                } catch (_e) {
                    this._dndFiles = [];
                }
            });
        } catch (_e) {
            this._dndFetching = false;
        }
    }

    addPaths(paths, {autoOpen = true} = {}) {
        let added = 0;
        for (const p of paths) {
            if (!p || this._items.some(it => it.path === p))
                continue;
            try {
                const f = Gio.File.new_for_path(p);
                const info = f.query_info('standard::name,standard::size,standard::icon', Gio.FileQueryInfoFlags.NONE, null);
                this._items.push({
                    path: p,
                    name: info.get_name() || GLib.path_get_basename(p),
                    size: info.get_size(),
                    icon: info.get_icon(),
                });
                added++;
            } catch (_e) {}
        }
        if (added > 0) {
            this._emitCount();
            if (autoOpen || this._open) {
                if (!this._open)
                    this.open(null, {fromEdge: true, monitor: this._resolveEdgeMonitor(), autoHide: true});
                else
                    this._render();
            } else {
                this._syncEdgeTab();
            }
        }
        return added;
    }

    open(anchor = null, {fromEdge = false, monitor = null, autoHide = false} = {}) {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        this._cancelCollapseTimer();
        if (fromEdge)
            this._edgeMonIdx = monitor?.index ?? this._resolveEdgeMonitor()?.index ?? Main.layoutManager.primaryIndex;
        else
            this._edgeMonIdx = -1;
        this._autoHide = Boolean(autoHide);
        this._lastAnchor = fromEdge ? null : (anchor ?? global._shelldeck?.dock?._shelfBtn ?? this._lastAnchor ?? null);
        if (!this._wrap)
            this._build();
        this._open = true;
        if (this._edgeTab)
            this._edgeTab.visible = false;
        this._render();
        this._position();
        this._wrap.visible = true;
        if (this._blur?._root) this._blur._root.visible = true;
        this._wrap.remove_all_transitions();
        const fromDock = !fromEdge && Boolean(this._lastAnchor?.visible && this._lastAnchor?.get_stage?.());
        this._wrap.set(fromDock ? {opacity: 0, translation_y: 16} : {opacity: 0, translation_x: -24});
        this._wrap.ease({
            opacity: 255,
            translation_x: 0,
            translation_y: 0,
            duration: 190,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        // Evita ficar presa aberta se o ponteiro não chegou a entrar no _wrap
        if (this._autoHide && !this._dndActive)
            this._scheduleCollapse(1500);
    }

    close() {
        this._cancelCollapseTimer();
        closeQuickLook();
        this._open = false;
        this._closedAtUs = GLib.get_monotonic_time();
        if (!this._wrap || !this._wrap.visible) {
            if (this._blur?._root) this._blur._root.visible = false;
            this._syncEdgeTab();
            return;
        }
        this._wrap.remove_all_transitions();
        const fromDock = Boolean(this._lastAnchor?.visible && this._lastAnchor?.get_stage?.());
        this._wrap.ease({
            opacity: 0,
            ...(fromDock ? {translation_y: 14} : {translation_x: -24}),
            duration: 150,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (!this._destroyed && !this._open && this._wrap) {
                    this._wrap.visible = false;
                    this._wrap.translation_x = 0;
                    this._wrap.translation_y = 0;
                    if (this._blur?._root) this._blur._root.visible = false;
                    this._syncEdgeTab();
                }
            },
        });
    }

    _build() {
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-shelf',
            reactive: true,
            track_hover: true,
            visible: false,
        });
        wrap.connect('notify::hover', () => {
            if (this._destroyed || !this._open)
                return;
            if (wrap.hover)
                this._cancelCollapseTimer();
            else if (this._autoHide && !this._dndActive)
                this._scheduleCollapse(380);
        });

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-shelf-hdr'});
        hdr.add_child(new St.Icon({icon_name: 'folder-documents-symbolic', icon_size: 16}));
        this._countLbl = new St.Label({text: 'Prateleira', style_class: 'sd-galaxy-pop-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        hdr.add_child(this._countLbl);
        const clearBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            accessible_name: 'Limpar prateleira',
            child: new St.Icon({icon_name: 'edit-clear-all-symbolic', icon_size: 13}),
        });
        clearBtn.connect('clicked', () => this.clear());
        hdr.add_child(clearBtn);
        const closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            accessible_name: 'Fechar prateleira',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        closeBtn.connect('clicked', () => this.close());
        hdr.add_child(closeBtn);
        wrap.add_child(hdr);

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'sd-shelf-scroll',
        });
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        scroll.set_child(this._list);
        wrap.add_child(scroll);

        // Faixa contextual Quick Action Drop (grade de até 3 ações por linha para nunca truncar os rótulos)
        this._quickBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
            style_class: 'sd-drop-quick-grid',
        });
        wrap.add_child(this._quickBox);

        const acts = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        acts.layout_manager.homogeneous = true;
        const mkAct = (ic, lbl, cb) => {
            const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner', x_align: Clutter.ActorAlign.CENTER});
            inner.add_child(new St.Icon({icon_name: ic, icon_size: 13}));
            inner.add_child(new St.Label({text: lbl, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'button sd-galaxy-pill', can_focus: true, x_expand: true, child: inner});
            b.connect('clicked', cb);
            return b;
        };
        const phoneShort = global._shelldeck?.galaxy?.getPhoneShortName?.() || 'Celular';
        acts.add_child(mkAct('phone-symbolic', phoneShort, () => this._sendAllPhone()));
        acts.add_child(mkAct('package-x-generic-symbolic', 'ZIP', () => this._zipAll()));
        acts.add_child(mkAct('mail-send-symbolic', 'E-mail', () => this._emailAll()));
        wrap.add_child(acts);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;
        try {
            this._blur = new RoundedBlur(wrap, 20, {blurRadius: 26, brightness: 0.90});
            this._blur._root.visible = false;
        } catch (_e) {}
        wrap.connect('notify::allocation', () => this._syncBlur());
    }

    _position() {
        if (!this._wrap) return;
        const mon = (this._edgeMonIdx >= 0 ? Main.layoutManager.monitors[this._edgeMonIdx] : null) ??
            Main.layoutManager.primaryMonitor;
        const w = 276;
        this._wrap.width = w;
        const [, natH] = this._wrap.get_preferred_height(w);
        const h = Math.max(170, Math.min(420, Math.round(natH)));
        let x = (mon?.x ?? 0) + 4;
        let y = mon ? Math.round(mon.y + (mon.height - h) / 2) : 200;

        const anchor = this._lastAnchor;
        if (anchor?.visible && anchor.get_stage?.()) {
            const [ax, ay] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            x = Math.round(ax + aw / 2 - w / 2);
            y = Math.round(ay - h - 14);
            if (mon) {
                x = Math.max(mon.x + 12, Math.min(x, mon.x + mon.width - w - 12));
                y = Math.max(mon.y + Main.panel.height + 10, Math.min(y, mon.y + mon.height - h - 16));
            }
        }
        this._wrap.set_position(x, y);
        this._blur?.layout(x, y, w, h);
    }

    _syncBlur() {
        if (!this._wrap?.visible || !this._wrap.get_stage()) return;
        const [x, y] = this._wrap.get_position();
        const [w, h] = this._wrap.get_size();
        if (w > 0 && h > 0) this._blur?.layout(x, y, w, h);
    }

    _render() {
        this._emitCount();
        if (!this._list) return;
        this._countLbl.text = this._items.length ? `Prateleira (${this._items.length})` : 'Prateleira';
        this._list.destroy_all_children();

        if (!this._items.length) {
            const empty = new St.Label({
                text: 'Arraste arquivos para cá para guardá-los enquanto muda de janela ou área.',
                style_class: 'sd-galaxy-hint',
            });
            empty.clutter_text.line_wrap = true;
            this._list.add_child(empty);
            this._position();
            return;
        }

        for (const it of this._items) {
            const row = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
            const inner = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
            inner.add_child(new St.Icon({
                gicon: it.icon ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
                icon_size: 18,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            const nl = new St.Label({text: it.name, style_class: 'agenda-title'});
            nl.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            col.add_child(nl);
            col.add_child(new St.Label({text: `${fmtSize(it.size)} · arraste para soltar`, style_class: 'agenda-when'}));
            inner.add_child(col);

            const dragBtn = new St.Button({
                style_class: 'sd-dl-main',
                can_focus: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                child: inner,
            });
            dragBtn.connect('clicked', () => {
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(it.path).get_uri(), null); } catch (_e) {}
            });
            attachQuickLook(dragBtn, it.path);
            attachFileDrag(dragBtn, {path: it.path, name: it.name, gicon: it.icon, onDragStart: () => closeQuickLook()});

            const rmBtn = new St.Button({
                style_class: 'button sd-dl-act',
                can_focus: true,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            rmBtn.connect('clicked', () => {
                this._items = this._items.filter(x => x.path !== it.path);
                this._render();
                if (!this._items.length) {
                    this._syncEdgeTab();
                    if (this._open && this._autoHide)
                        this.close();
                }
            });
            row.add_child(dragBtn);
            row.add_child(rmBtn);
            this._list.add_child(row);
        }
        this._renderQuickActions();
        this._position();
    }

    _renderQuickActions() {
        if (!this._quickBox)
            return;
        this._quickBox.destroy_all_children();
        const qActs = buildContextualActions(this._items);
        this._quickBox.visible = qActs.length > 0;
        const perRow = qActs.length === 4 ? 2 : 3;
        for (let i = 0; i < qActs.length; i += perRow) {
            const slice = qActs.slice(i, i + perRow);
            const row = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
            row.layout_manager.homogeneous = true;
            for (const act of slice) {
                const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner', x_align: Clutter.ActorAlign.CENTER});
                inner.add_child(new St.Icon({icon_name: act.icon, icon_size: 12}));
                const lbl = new St.Label({text: act.label, y_align: Clutter.ActorAlign.CENTER});
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                inner.add_child(lbl);
                const b = new St.Button({
                    style_class: 'button sd-galaxy-pill',
                    can_focus: true,
                    x_expand: true,
                    child: inner,
                });
                b.connect('clicked', () => this._quickRunner?.run(act));
                row.add_child(b);
            }
            this._quickBox.add_child(row);
        }
    }

    _sendAllPhone() {
        if (!this._items.length) return;
        const paths = this._items.map(it => it.path);
        if (this._sendPhoneFiles)
            this._sendPhoneFiles(paths, this._wrap);
        else if (global._shelldeck?.galaxy?.notifyDevice)
            global._shelldeck.galaxy.notifyDevice('s26', 'Drop Shelf', 'Conecte o celular via Tailscale para enviar.');
        else
            Main.notify('Drop Shelf', 'Conecte o celular via Tailscale para enviar.');
    }

    _zipAll() {
        if (!this._items.length) return;
        const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.get_home_dir();
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        let outZip = GLib.build_filenamev([dlDir, `ShellDeck-Pacote-${stamp}.zip`]);
        for (let n = 2; n < 1000 && GLib.file_test(outZip, GLib.FileTest.EXISTS); n++)
            outZip = GLib.build_filenamev([dlDir, `ShellDeck-Pacote-${stamp}-${n}.zip`]);
        const paths = this._items.map(it => it.path);
        // Usa zipfile do Python para preservar subpastas sem achatar (-j) e evitar colisão de nomes
        const py = [
            'import os, sys, zipfile',
            'out_zip, inputs = sys.argv[1], sys.argv[2:]',
            'used = set()',
            'def uniq(name):',
            '    if name not in used:',
            '        used.add(name); return name',
            '    stem, ext = os.path.splitext(name)',
            '    i = 2',
            '    while f"{stem} ({i}){ext}" in used: i += 1',
            '    res = f"{stem} ({i}){ext}"',
            '    used.add(res); return res',
            'with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zf:',
            '    for p in inputs:',
            '        if not os.path.exists(p): continue',
            '        base = uniq(os.path.basename(p.rstrip(os.sep)) or "item")',
            '        if os.path.isdir(p):',
            '            for root, _dirs, files in os.walk(p):',
            '                rel_dir = os.path.relpath(root, p)',
            '                for fn in files:',
            '                    full = os.path.join(root, fn)',
            '                    arc = os.path.join(base, fn) if rel_dir == "." else os.path.join(base, rel_dir, fn)',
            '                    zf.write(full, arc)',
            '        else:',
            '            zf.write(p, base)',
        ].join('\n');
        try {
            const p = Gio.Subprocess.new(
                ['python3', '-c', py, outZip, ...paths],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE
            );
            p.communicate_utf8_async(null, null, (proc, res) => {
                try {
                    const [, , err] = proc.communicate_utf8_finish(res);
                    if (this._destroyed) return;
                    if (proc.get_successful()) {
                        Main.notify('Pacote ZIP criado', GLib.path_get_basename(outZip));
                        this.addPaths([outZip]);
                    } else {
                        Main.notify('Drop Shelf', `Falha ao compactar: ${(err || '').trim().slice(0, 120)}`);
                    }
                } catch (_e) {}
            });
        } catch (e) {
            Main.notify('Drop Shelf', `Compactador indisponível: ${e.message}`);
        }
    }

    _emailAll() {
        const paths = this._items
            .map(it => it.path)
            .filter(p => p && GLib.file_test(p, GLib.FileTest.IS_REGULAR));
        if (!paths.length) {
            Main.notify('Prateleira', 'Adicione arquivos regulares para anexar ao e-mail.');
            return;
        }
        // Detecta o cliente de e-mail padrão (Flatpak ou nativo):
        // - Para apps Flatpak em sandbox (ex.: Convey, Geary, Thunderbird), exporta cada anexo
        //   pelo XDG Document Portal (org.freedesktop.portal.Documents.AddFull) com permissão
        //   somente-leitura para o app_id exato e passa o caminho /run/user/<uid>/doc/... via mailto:
        // - Para apps nativos, abre direto com mailto:?attach=... (e fallback para xdg-email).
        const py = [
            'import os, re, sys, urllib.parse, gi',
            'gi.require_version("Gio", "2.0")',
            'from gi.repository import Gio, GLib',
            'paths = [os.path.realpath(p) for p in sys.argv[1:] if os.path.isfile(p)]',
            'if not paths: sys.exit(1)',
            'app = Gio.AppInfo.get_default_for_uri_scheme("mailto")',
            'if not app: sys.exit(2)',
            'flatpak_id = ""',
            'try:',
            '    fn = app.get_filename() if hasattr(app, "get_filename") else None',
            '    if fn and os.path.isfile(fn):',
            '        kf = GLib.KeyFile()',
            '        kf.load_from_file(fn, GLib.KeyFileFlags.NONE)',
            '        if kf.has_key("Desktop Entry", "X-Flatpak"):',
            '            flatpak_id = kf.get_string("Desktop Entry", "X-Flatpak").strip()',
            'except Exception:',
            '    pass',
            'if not flatpak_id:',
            '    cmd = app.get_commandline() or ""',
            '    m = re.search(r"flatpak\\s+run\\b.*?\\b([A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+){2,})\\b", cmd)',
            '    if m: flatpak_id = m.group(1)',
            'attach_paths = list(paths)',
            'if flatpak_id:',
            '    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)',
            '    mp_var = bus.call_sync("org.freedesktop.portal.Documents", "/org/freedesktop/portal/documents",',
            '        "org.freedesktop.portal.Documents", "GetMountPoint", None, GLib.VariantType("(ay)"),',
            '        Gio.DBusCallFlags.NONE, 5000, None)',
            '    mp = bytes(mp_var.unpack()[0]).rstrip(b"\\x00").decode("utf-8")',
            '    fds = []',
            '    try:',
            '        fd_list = Gio.UnixFDList.new()',
            '        idxs = []',
            '        for p in paths:',
            '            fd = os.open(p, os.O_RDONLY | os.O_CLOEXEC)',
            '            fds.append(fd)',
            '            idxs.append(fd_list.append(fd))',
            '        res, _ = bus.call_with_unix_fd_list_sync(',
            '            "org.freedesktop.portal.Documents",',
            '            "/org/freedesktop/portal/documents",',
            '            "org.freedesktop.portal.Documents",',
            '            "AddFull",',
            '            GLib.Variant("(ahusas)", (idxs, 1, flatpak_id, ["read"])),',
            '            GLib.VariantType("(asa{sv})"),',
            '            Gio.DBusCallFlags.NONE, 8000, fd_list, None)',
            '        doc_ids, _ = res.unpack()',
            '        attach_paths = [os.path.join(mp, did, os.path.basename(p)) for did, p in zip(doc_ids, paths)]',
            '    finally:',
            '        for fd in fds:',
            '            try: os.close(fd)',
            '            except OSError: pass',
            'qs = "&".join("attach=" + urllib.parse.quote(p, safe="/") for p in attach_paths)',
            'uri = "mailto:?" + qs',
            'app.launch_uris([uri], None)',
        ].join('\n');

        try {
            const p = Gio.Subprocess.new(
                ['python3', '-c', py, ...paths],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE
            );
            p.communicate_utf8_async(null, null, (proc, res) => {
                let ok = false;
                let err = '';
                try {
                    [, , err] = proc.communicate_utf8_finish(res);
                    ok = proc.get_successful();
                } catch (_e) {}
                if (!ok && !this._destroyed) {
                    if (err?.trim())
                        console.error(`[meny] dropShelf email: ${err.trim()}`);
                    this._emailFallback(paths);
                }
            });
        } catch (_e) {
            this._emailFallback(paths);
        }
    }

    _emailFallback(paths) {
        try {
            const argv = ['xdg-email'];
            for (const p of paths)
                argv.push('--attach', p);
            Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notify('Prateleira', `Não foi possível abrir o programa de e-mail: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        this._enabled = false;
        this._edgeMonIdx = -1;
        this._cancelCollapseTimer();
        this._clearEdgeTriggers();
        if (this._edgeTab) {
            try { Main.layoutManager.removeChrome(this._edgeTab); } catch (_e) {}
            try { this._edgeTab.destroy(); } catch (_e) {}
            this._edgeTab = null;
            this._edgeTabIcon = null;
            this._edgeTabBadge = null;
        }
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.sessionMode.disconnectObject(this); } catch (_e) {}
        this._quickRunner?.destroy();
        this._quickRunner = null;
        this._listeners.clear();
        this._unbindKey();
        try { this._dnd?.disconnectObject(this); } catch (_e) {}
        this._dnd = null;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }
}
