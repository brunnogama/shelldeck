// Relógio Editorial & Profundidade (iOS / Xiaomi) integrado ao papel de parede ("Desktop Clock"):
// 5 estilos: depth (iOS/Xiaomi com recorte de primeiro plano na frente do relógio),
// editorial (tipografia fina sem cortes), bauhaus (analógico Cairo), glass (cápsula gnome-blur) e focus.
// Vive estritamente abaixo de todas as janelas normais em global.window_group e esmaece quando há janelas abertas.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {
    adaptClockPlacementAsync,
    clearDepthMaskCache,
    drawDepthClock,
    getCustomClockPlacement,
    getDepthClockBounds,
    getDepthMaskInfo,
    resolveCurrentWallpaperPath,
    saveCustomClockPlacement,
} from './depthClockCore.js';
import {getProfileMeta, getTasksFile, getWorkspaceProfile} from './profilesStore.js';

const DEC = new TextDecoder();
const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);

const DAYS_PT = ['DOMINGO', 'SEGUNDA', 'TERÇA', 'QUARTA', 'QUINTA', 'SEXTA', 'SÁBADO'];
const MONTHS_PT = [
    'JANEIRO', 'FEVEREIRO', 'MARÇO', 'ABRIL', 'MAIO', 'JUNHO',
    'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO',
];

function isDesktopIconWindow(actor) {
    const w = actor?.meta_window;
    if (!w) return false;
    if (w.get_window_type?.() === Meta.WindowType.DESKTOP)
        return true;
    const appId = w.get_gtk_application_id?.() ?? '';
    const cls = w.get_wm_class?.() ?? '';
    return /com\.desktop\.ding|ding/i.test(appId) || /com\.desktop\.ding/i.test(cls);
}

function readNextDeadlineAsync() {
    return new Promise(resolve => {
        const f = Gio.File.new_for_path(GLib.build_filenamev([DATA_DIR, 'deadlines.json']));
        f.load_contents_async(null, (file, res) => {
            try {
                const [ok, bytes] = file.load_contents_finish(res);
                if (!ok) { resolve(null); return; }
                const arr = JSON.parse(DEC.decode(bytes));
                if (!Array.isArray(arr) || !arr.length) { resolve(null); return; }
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const upcoming = arr
                    .filter(it => it && typeof it.ts === 'number' && it.title)
                    .sort((a, b) => a.ts - b.ts);
                const next = upcoming.find(it => it.ts >= today.getTime()) ?? upcoming[0];
                if (!next) { resolve(null); return; }
                const days = Math.ceil((next.ts - today.getTime()) / 86400000);
                const when = days < 0 ? `há ${Math.abs(days)}d` : days === 0 ? 'Hoje' : days === 1 ? 'Amanhã' : `em ${days}d`;
                resolve({title: String(next.title), when});
            } catch (_e) {
                resolve(null);
            }
        });
    });
}

function countPendingTasksAsync(settings, profileId) {
    return new Promise(resolve => {
        try {
            const f = getTasksFile(settings, profileId);
            f.load_contents_async(null, (file, res) => {
                try {
                    const [ok, bytes] = file.load_contents_finish(res);
                    if (!ok) { resolve(0); return; }
                    const text = DEC.decode(bytes);
                    const pending = (text.match(/^\s*-\s*\[\s\]\s+.+/gm) ?? []).length;
                    resolve(pending);
                } catch (_e) {
                    resolve(0);
                }
            });
        } catch (_e) {
            resolve(0);
        }
    });
}

export class DesktopClockController {
    constructor(settings, extDir = null) {
        this._settings = settings;
        this._extDir = extDir;
        this._destroyed = false;

        this._bgSettings = null;
        this._ifaceSettings = null;
        this._layer = null;
        this._card = null;
        this._depthCanvas = null;
        this._fgActor = null;
        this._blur = null;
        this._timeLbl = null;
        this._dateLbl = null;
        this._subLbl = null;
        this._analog = null;

        this._tickId = 0;
        this._restackId = 0;
        this._dimId = 0;
        this._maskDebounceId = 0;
        this._maskCancel = null;
        this._lastWallKey = '';
        this._restacking = false;
        this._maskReqGen = 0;
        this._autoPlacement = {cx: 0.5, topY: 0.075, scale: 1.0};
        this._placement = {cx: 0.5, topY: 0.075, scale: 1.0};
        this._dragHandle = null;
        this._dragHint = null;
        this._drag = null;
        this._lastClickAt = 0;
        this._hintFadeId = 0;
        this._adaptAnimId = 0;
        this._adaptGen = 0;
        this._ignoreCustomPos = false;
        this._topClockHidden = false;
        this._metaCache = {deadline: null, pending: 0, at: 0};
    }

    enable() {
        this._destroyed = false;

        try {
            this._bgSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        } catch (_e) {}

        this._layer = new St.Widget({
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        this._layer._sdRole = 'desktop-clock';
        global.window_group.add_child(this._layer);
        this._restack();

        global.stage.connectObject('notify::size', () => {
            this._layer?.set_size(global.stage.width, global.stage.height);
            this._layoutCard();
        }, this);
        global.display.connectObject(
            'restacked', () => { this._restack(); this._scheduleDimCheck(); },
            'notify::focus-window', () => { this._restack(); this._scheduleDimCheck(); },
            'window-created', () => { this._restack(); this._scheduleDimCheck(); },
            this
        );
        global.window_manager.connectObject(
            'map', () => { this._restack(); this._scheduleDimCheck(); },
            'destroy', () => this._scheduleDimCheck(),
            'minimize', () => this._scheduleDimCheck(),
            'unminimize', () => { this._restack(); this._scheduleDimCheck(); },
            this
        );
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._metaCache.at = 0;
                this._updateText();
                this._restack();
                this._scheduleDimCheck();
            },
            this
        );
        global.window_group.connectObject(
            'child-added', () => this._scheduleRestack(),
            'child-removed', () => this._scheduleRestack(),
            this
        );
        Main.overview.connectObject(
            'showing', () => {
                if (Main.layoutManager._startingUp && this._settings.get_boolean('skip-overview-on-startup'))
                    return;
                this._endDrag(false);
                this._hideDragHint();
                if (this._layer) this._layer.visible = false;
                this._setTopClockHidden(false);
            },
            'hidden', () => this._syncEnabled(),
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layer?.set_size(global.stage.width, global.stage.height);
            this._rebuild();
        }, this);

        this._bgSettings?.connectObject(
            'changed::picture-uri', () => this._scheduleMaskRefresh(false, 150),
            'changed::picture-uri-dark', () => this._scheduleMaskRefresh(false, 150),
            this
        );
        this._ifaceSettings?.connectObject(
            'changed::color-scheme', () => this._scheduleMaskRefresh(false, 150),
            this
        );

        this._settings.connectObject(
            'changed::desktop-clock-enabled', () => this._rebuild(),
            'changed::desktop-clock-style', () => this._rebuild(),
            'changed::desktop-clock-position', () => this._layoutCard(),
            'changed::desktop-clock-dim-windows', () => this._updateDim(),
            'changed::desktop-clock-depth-enabled', () => this._refreshDepthMask(false),
            'changed::desktop-clock-depth-engine', () => this._refreshDepthMask(true),
            'changed::desktop-clock-depth-custom-mask', () => this._refreshDepthMask(false),
            'changed::desktop-clock-depth-stretch', () => {
                this._depthCanvas?.queue_repaint();
                this._syncDragHandle();
                this._scheduleMaskRefresh(false, 420);
            },
            'changed::desktop-clock-depth-element', () => {
                this._refreshDepthSubtitleAsync();
                this._depthCanvas?.queue_repaint();
            },
            'changed::desktop-clock-depth-y-offset', () => {
                this._depthCanvas?.queue_repaint();
            },
            'changed::desktop-clock-depth-scale', () => {
                this._depthCanvas?.queue_repaint();
            },
            'changed::desktop-clock-custom-positions', () => {
                if (!this._ignoreCustomPos)
                    this._applyCustomOrAutoPlacement();
            },
            'changed::workspace-profiles', () => { this._metaCache.at = 0; this._updateText(); },
            'changed::weather-name', () => this._updateText(),
            'changed::weather-neighborhood', () => this._updateText(),
            this
        );

        this._rebuild();
        const scheduleMinuteTick = () => {
            if (this._destroyed) return;
            const now = GLib.DateTime.new_now_local();
            const delaySec = Math.max(1, 60 - (now ? now.get_second() : 0));
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySec, () => {
                this._tickId = 0;
                if (this._destroyed)
                    return GLib.SOURCE_REMOVE;
                if (this._settings.get_boolean('desktop-clock-enabled'))
                    this._updateText();
                scheduleMinuteTick();
                return GLib.SOURCE_REMOVE;
            });
        };
        scheduleMinuteTick();
    }

    refreshMaskNow() {
        clearDepthMaskCache();
        this._refreshDepthMask(true);
    }

    _scheduleRestack() {
        if (this._restackId || this._destroyed) return;
        this._restackId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._restackId = 0;
            if (!this._destroyed) this._restack();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleMaskRefresh(forceRefresh = false, delayMs = 150) {
        if (this._destroyed) return;
        if (this._maskDebounceId) {
            GLib.source_remove(this._maskDebounceId);
            this._maskDebounceId = 0;
        }
        this._maskDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._maskDebounceId = 0;
            if (!this._destroyed)
                this._refreshDepthMask(forceRefresh);
            return GLib.SOURCE_REMOVE;
        });
    }

    _restack() {
        if (this._restacking || !this._layer || this._layer.get_parent() !== global.window_group)
            return;
        const children = global.window_group.get_children();
        let lastDesktopActor = null;
        let firstNormalWin = null;
        const bg = Main.layoutManager._backgroundGroup;
        const bgIdx = (bg && bg.get_parent() === global.window_group) ? children.indexOf(bg) : -1;
        for (const ch of children) {
            if (ch === this._layer || ch === bg || ch._sdRole === 'desktop-widgets')
                continue;
            if (isDesktopIconWindow(ch)) {
                lastDesktopActor = ch;
            } else if (!firstNormalWin && ch.meta_window) {
                firstNormalWin = ch;
            }
        }
        const myIdx = children.indexOf(this._layer);
        const firstWinIdx = firstNormalWin ? children.indexOf(firstNormalWin) : -1;
        this._restacking = true;
        try {
            // Fica SEMPRE logo acima do papel de parede (e ícones de desktop), NUNCA acima de nenhuma janela normal!
            if (lastDesktopActor) {
                const deskIdx = children.indexOf(lastDesktopActor);
                if (firstWinIdx >= 0 && deskIdx > firstWinIdx) {
                    if (myIdx > firstWinIdx)
                        global.window_group.set_child_below_sibling(this._layer, firstNormalWin);
                } else if (myIdx !== deskIdx + 1) {
                    global.window_group.set_child_above_sibling(this._layer, lastDesktopActor);
                }
            } else if (bgIdx >= 0) {
                if (firstWinIdx >= 0 && firstWinIdx < bgIdx) {
                    if (myIdx > firstWinIdx)
                        global.window_group.set_child_below_sibling(this._layer, firstNormalWin);
                } else if (myIdx !== bgIdx + 1) {
                    global.window_group.set_child_above_sibling(this._layer, bg);
                }
            } else if (firstNormalWin) {
                if (myIdx > firstWinIdx)
                    global.window_group.set_child_below_sibling(this._layer, firstNormalWin);
            } else if (myIdx !== 0) {
                global.window_group.set_child_at_index(this._layer, 0);
            }
        } catch (_e) {
        } finally {
            this._restacking = false;
        }
    }

    _syncEnabled() {
        if (!this._layer) return;
        const skipStartupOv = Main.layoutManager._startingUp && this._settings.get_boolean('skip-overview-on-startup');
        const on = this._settings.get_boolean('desktop-clock-enabled') && (!Main.overview.visible || skipStartupOv);
        this._layer.visible = on;
        if (on) {
            this._layoutCard();
            this._updateDim();
        } else {
            this._endDrag(false);
            this._hideDragHint();
            this._setTopClockHidden(false);
        }
    }

    _setTopClockHidden(hide) {
        if (Main.sessionMode.isLocked)
            return;
        const dm = Main.panel.statusArea.dateMenu;
        const actor = dm?.container;
        if (!actor) return;
        const shouldHide = Boolean(hide && !dm.menu?.isOpen);
        if (this._topClockHidden === shouldHide && actor.visible === !shouldHide)
            return;
        this._topClockHidden = shouldHide;
        actor.remove_all_transitions();
        if (shouldHide) {
            actor.ease({
                opacity: 0,
                duration: 160,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._topClockHidden && !this._destroyed)
                        actor.visible = false;
                },
            });
        } else {
            actor.visible = true;
            actor.ease({
                opacity: 255,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _clearCard() {
        this._endDrag(false);
        this._stopAdaptAnim();
        if (this._hintFadeId) { GLib.source_remove(this._hintFadeId); this._hintFadeId = 0; }
        try { this._dragHint?.destroy(); } catch (_e) {}
        this._dragHint = null;
        try { this._dragHandle?.destroy(); } catch (_e) {}
        this._dragHandle = null;
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        try { this._fgActor?.destroy(); } catch (_e) {}
        this._fgActor = null;
        try { this._depthCanvas?.destroy(); } catch (_e) {}
        this._depthCanvas = null;
        try { this._card?.destroy(); } catch (_e) {}
        this._card = null;
        this._timeLbl = null;
        this._dateLbl = null;
        this._subLbl = null;
        this._analog = null;
    }

    _buildDragHandle() {
        if (!this._layer) return;
        const handle = new St.Widget({
            style_class: 'sd-dclock-handle',
            reactive: true,
            visible: true,
        });
        handle.connect('button-press-event', (_a, ev) => {
            const btn = ev.get_button();
            if (btn === Clutter.BUTTON_SECONDARY) {
                // Preserva o menu de contexto do desktop (+ Widgets) mesmo clicando sobre o relógio
                try {
                    const bgMgr = Main.layoutManager._bgManagers?.[Main.layoutManager.primaryIndex];
                    const menu = bgMgr?.backgroundActor?._backgroundMenu;
                    if (menu && !menu.isOpen) {
                        const [px, py] = ev.get_coords();
                        Main.layoutManager.setDummyCursorGeometry(px, py, 0, 0);
                        menu.open(BoxPointer.PopupAnimation.FULL);
                        return Clutter.EVENT_STOP;
                    }
                } catch (_e) {}
                return Clutter.EVENT_PROPAGATE;
            }
            if (btn !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;

            const now = Date.now();
            const isDouble = ev.get_click_count?.() >= 2 || (now - this._lastClickAt < 340);
            this._lastClickAt = isDouble ? 0 : now;
            if (isDouble) {
                this._resetCustomPlacement();
                return Clutter.EVENT_STOP;
            }
            this._startDrag(ev);
            return Clutter.EVENT_STOP;
        });
        handle.connect('scroll-event', (_a, ev) => {
            if (!this._depthCanvas)
                return Clutter.EVENT_PROPAGATE;
            const mod = ev.get_state();
            if (!this._drag && !(mod & Clutter.ModifierType.CONTROL_MASK))
                return Clutter.EVENT_PROPAGATE;
            const dir = ev.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP) delta = 0.04;
            else if (dir === Clutter.ScrollDirection.DOWN) delta = -0.04;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = ev.get_scroll_delta();
                if (Math.abs(dy) > 0.02) delta = dy < 0 ? 0.03 : -0.03;
            }
            if (!delta) return Clutter.EVENT_PROPAGATE;
            this._nudgeScale(delta, !this._drag);
            return Clutter.EVENT_STOP;
        });
        this._layer.add_child(handle);
        this._dragHandle = handle;

        const hint = new St.Label({
            style_class: 'sd-dclock-hint',
            text: '',
            reactive: false,
            visible: false,
        });
        hint.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._layer.add_child(hint);
        this._dragHint = hint;
    }

    _syncDragHandle() {
        if (this._destroyed || !this._dragHandle) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        let x, y, w, h;
        if (this._depthCanvas) {
            const stretchPct = this._settings.get_int('desktop-clock-depth-stretch');
            const b = getDepthClockBounds(mon.width, mon.height, {
                stretchPct,
                placement: this._placement,
            });
            x = mon.x + Math.max(4, b.x - 10);
            y = mon.y + Math.max(4, b.y - 6);
            w = Math.min(mon.width - 8, b.width + 20);
            h = Math.min(mon.height - 8, b.height + 12);
        } else if (this._card) {
            const [cx, cy] = this._card.get_position();
            const [cw, ch] = this._card.get_size();
            x = Math.round(cx) - 8;
            y = Math.round(cy) - 6;
            w = Math.max(120, Math.round(cw) + 16);
            h = Math.max(60, Math.round(ch) + 12);
        } else {
            this._dragHandle.visible = false;
            return;
        }
        this._dragHandle.set_position(x, y);
        this._dragHandle.set_size(w, h);
        this._dragHandle.visible = true;
        if (this._dragHint?.visible)
            this._positionDragHint();
    }

    _positionDragHint() {
        if (!this._dragHint || !this._dragHandle) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        this._dragHint.set_size(-1, -1);
        const [, nw] = this._dragHint.get_preferred_width(-1);
        const [, nh] = this._dragHint.get_preferred_height(nw);
        const [hx, hy] = this._dragHandle.get_position();
        const [hw, hh] = this._dragHandle.get_size();
        const px = Math.max(mon.x + 16, Math.min(mon.x + mon.width - nw - 16, Math.round(hx + (hw - nw) / 2)));
        let py = Math.round(hy + hh + 10);
        if (py + nh > mon.y + mon.height - 96)
            py = Math.max(mon.y + (Main.panel.height || 32) + 8, Math.round(hy - nh - 10));
        this._dragHint.set_position(px, py);
    }

    _showDragHint(text, autoHideMs = 0) {
        if (this._destroyed || !this._dragHint) return;
        if (this._hintFadeId) { GLib.source_remove(this._hintFadeId); this._hintFadeId = 0; }
        this._dragHint.remove_all_transitions();
        this._dragHint.text = text;
        this._dragHint.opacity = 255;
        this._dragHint.visible = true;
        this._positionDragHint();
        if (autoHideMs > 0) {
            this._hintFadeId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, autoHideMs, () => {
                this._hintFadeId = 0;
                this._hideDragHint(true);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _hideDragHint(animate = false) {
        if (this._hintFadeId) { GLib.source_remove(this._hintFadeId); this._hintFadeId = 0; }
        if (!this._dragHint) return;
        this._dragHint.remove_all_transitions();
        if (!animate) {
            this._dragHint.visible = false;
            return;
        }
        this._dragHint.ease({
            opacity: 0,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (this._dragHint) this._dragHint.visible = false;
            },
        });
    }

    _stopAdaptAnim() {
        if (this._adaptAnimId) {
            GLib.source_remove(this._adaptAnimId);
            this._adaptAnimId = 0;
        }
    }

    _animatePlacementTo(target, onDone = null) {
        this._stopAdaptAnim();
        const from = {
            cx: this._placement.cx ?? 0.5,
            topY: this._placement.topY ?? 0.08,
            scale: this._placement.scale ?? 1.0,
            bgLum: Number.isFinite(this._placement.bgLum) ? this._placement.bgLum : 95,
        };
        const to = {
            cx: Math.max(0.10, Math.min(0.90, target.cx ?? from.cx)),
            topY: Math.max(0.04, Math.min(0.72, target.topY ?? from.topY)),
            scale: Math.max(0.68, Math.min(1.18, target.scale ?? from.scale)),
            bgLum: Number.isFinite(target.bgLum) ? target.bgLum : from.bgLum,
            custom: Boolean(target.custom),
        };
        const startUs = GLib.get_monotonic_time();
        const durUs = 240_000;
        this._adaptAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (this._destroyed) {
                this._adaptAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const t = Math.min(1, (GLib.get_monotonic_time() - startUs) / durUs);
            const e = 1 - Math.pow(1 - t, 3);
            this._placement = {
                cx: from.cx + (to.cx - from.cx) * e,
                topY: from.topY + (to.topY - from.topY) * e,
                scale: from.scale + (to.scale - from.scale) * e,
                bgLum: from.bgLum + (to.bgLum - from.bgLum) * e,
                custom: to.custom,
            };
            if (this._depthCanvas) {
                this._depthCanvas.queue_repaint();
                this._syncDragHandle();
            } else {
                this._layoutCard();
            }
            if (t >= 1) {
                this._adaptAnimId = 0;
                this._placement = {...to};
                if (this._depthCanvas) {
                    this._depthCanvas.queue_repaint();
                    this._syncDragHandle();
                } else {
                    this._layoutCard();
                }
                onDone?.();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _saveCustomPlacementQuiet(wallPath, placement) {
        this._ignoreCustomPos = true;
        try {
            saveCustomClockPlacement(this._settings, wallPath, placement);
        } finally {
            this._ignoreCustomPos = false;
        }
    }

    _applyCustomOrAutoPlacement() {
        if (this._destroyed || this._drag) return;
        const custom = getCustomClockPlacement(this._settings);
        const target = custom || this._autoPlacement || {cx: 0.5, topY: 0.075, scale: 1.0};
        this._placement = {...target};
        if (this._depthCanvas) {
            this._depthCanvas.queue_repaint();
            this._syncDragHandle();
        } else {
            this._layoutCard();
        }
    }

    _resetCustomPlacement() {
        this._endDrag(false);
        this._adaptGen++;
        const wallPath = resolveCurrentWallpaperPath();
        this._saveCustomPlacementQuiet(wallPath, null);
        if (this._depthCanvas) {
            const target = {...(this._autoPlacement || {cx: 0.5, topY: 0.075, scale: 1.0}), custom: false};
            this._animatePlacementTo(target);
        } else {
            this._placement = {...(this._autoPlacement || {cx: 0.5, topY: 0.075, scale: 1.0})};
            this._layoutCard();
        }
        this._showDragHint('Posição automática restaurada', 1600);
    }

    _nudgeScale(delta, commitAfter = false) {
        if (!this._depthCanvas) return;
        const nextScale = Math.max(0.68, Math.min(1.18, (this._placement.scale ?? 1.0) + delta));
        this._placement = {...this._placement, scale: nextScale, custom: true};
        this._depthCanvas.queue_repaint();
        this._syncDragHandle();
        if (this._drag) {
            this._drag.moved = true;
            this._showDragHint(`Tamanho ${Math.round(nextScale * 100)}% · Solte para adaptar`);
        } else if (commitAfter) {
            const mon = Main.layoutManager.primaryMonitor;
            const wallPath = resolveCurrentWallpaperPath();
            this._saveCustomPlacementQuiet(wallPath, this._placement);
            this._showDragHint(`Tamanho ${Math.round(nextScale * 100)}%`, 1100);
            if (mon) this._runAdaptForCurrentSpot(mon, wallPath, false);
        }
    }

    _runAdaptForCurrentSpot(mon, wallPath, showToast = true) {
        const gen = ++this._adaptGen;
        const cx = this._placement.cx ?? 0.5;
        const topY = this._placement.topY ?? 0.08;
        const scale = this._placement.scale ?? 1.0;
        if (showToast)
            this._showDragHint('Adaptando ao novo local...');
        adaptClockPlacementAsync(this._extDir, this._settings, mon.width, mon.height, cx, topY, scale)
            .then(adapted => {
                if (this._destroyed || gen !== this._adaptGen || this._drag)
                    return;
                const finalPlace = {
                    cx: adapted?.cx ?? cx,
                    topY: adapted?.topY ?? topY,
                    scale: adapted?.scale ?? scale,
                    ...(Number.isFinite(adapted?.bgLum) ? {bgLum: adapted.bgLum} : {}),
                    custom: true,
                };
                this._saveCustomPlacementQuiet(wallPath, finalPlace);
                this._animatePlacementTo(finalPlace);
                if (showToast) {
                    const msg = adapted?.snapped
                        ? 'Encaixado no relevo · Duplo clique: automático'
                        : 'Adaptado ao local · Duplo clique: automático';
                    this._showDragHint(msg, 2000);
                }
            })
            .catch(() => {
                if (showToast && !this._destroyed && gen === this._adaptGen)
                    this._showDragHint('Posição salva · Duplo clique: automático', 1500);
            });
    }

    _startDrag(ev) {
        this._endDrag(false);
        this._stopAdaptAnim();
        this._adaptGen++;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const [startX, startY] = ev.get_coords();
        const isDepth = Boolean(this._depthCanvas);
        const origPlace = {...this._placement};
        const [cardStartX, cardStartY] = this._card ? this._card.get_position() : [0, 0];
        const [cardW, cardH] = this._card ? this._card.get_size() : [0, 0];

        if (this._blur?._root)
            this._blur._root.visible = false;
        this._dragHandle?.add_style_class_name('sd-dclock-handle-drag');
        this._showDragHint(
            isDepth
                ? 'Arraste para mover · Roda / + -: tamanho · Esc: cancelar'
                : 'Arraste para mover · Duplo clique: automático · Esc: cancelar'
        );

        const capId = global.stage.connect('captured-event', (_s, e) => {
            const t = e.type();
            if (t === Clutter.EventType.KEY_PRESS) {
                const sym = e.get_key_symbol();
                if (sym === Clutter.KEY_Escape) {
                    this._endDrag(false);
                    return Clutter.EVENT_STOP;
                }
                if (isDepth && (sym === Clutter.KEY_plus || sym === Clutter.KEY_equal || sym === Clutter.KEY_KP_Add)) {
                    this._nudgeScale(0.04, false);
                    return Clutter.EVENT_STOP;
                }
                if (isDepth && (sym === Clutter.KEY_minus || sym === Clutter.KEY_KP_Subtract)) {
                    this._nudgeScale(-0.04, false);
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.SCROLL && isDepth) {
                const dir = e.get_scroll_direction();
                let delta = 0;
                if (dir === Clutter.ScrollDirection.UP) delta = 0.04;
                else if (dir === Clutter.ScrollDirection.DOWN) delta = -0.04;
                else if (dir === Clutter.ScrollDirection.SMOOTH) {
                    const [, dy] = e.get_scroll_delta();
                    if (Math.abs(dy) > 0.02) delta = dy < 0 ? 0.03 : -0.03;
                }
                if (delta) {
                    this._nudgeScale(delta, false);
                    return Clutter.EVENT_STOP;
                }
            }
            if (t === Clutter.EventType.MOTION) {
                if (!(e.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                    this._endDrag(true);
                    return Clutter.EVENT_STOP;
                }
                const [mx, my] = e.get_coords();
                const dx = mx - startX;
                const dy = my - startY;
                if (Math.hypot(dx, dy) > 4)
                    this._drag.moved = true;
                if (!this._drag.moved)
                    return Clutter.EVENT_STOP;

                if (isDepth) {
                    const nextCx = Math.max(0.10, Math.min(0.90, origPlace.cx + dx / Math.max(1, mon.width)));
                    const nextTopY = Math.max(0.04, Math.min(0.72, origPlace.topY + dy / Math.max(1, mon.height)));
                    this._placement = {
                        ...this._placement,
                        cx: nextCx,
                        topY: nextTopY,
                        custom: true,
                    };
                    this._depthCanvas?.queue_repaint();
                    this._syncDragHandle();
                } else if (this._card) {
                    const panelH = Main.panel.height || 32;
                    const nx = Math.max(mon.x + 12, Math.min(mon.x + mon.width - cardW - 12, Math.round(cardStartX + dx)));
                    const ny = Math.max(mon.y + panelH + 8, Math.min(mon.y + mon.height - cardH - 16, Math.round(cardStartY + dy)));
                    this._card.set_position(nx, ny);
                    this._placement = {
                        cx: Math.max(0.10, Math.min(0.90, (nx + cardW / 2 - mon.x) / Math.max(1, mon.width))),
                        topY: Math.max(0.04, Math.min(0.72, (ny - mon.y) / Math.max(1, mon.height))),
                        scale: 1.0,
                        custom: true,
                    };
                    this._syncDragHandle();
                }
                global.stage.queue_redraw();
                return Clutter.EVENT_STOP;
            }
            if (t === Clutter.EventType.BUTTON_RELEASE && e.get_button() === Clutter.BUTTON_PRIMARY) {
                this._endDrag(true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const watchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 18, () => {
            if (this._drag) this._drag.watchdogId = 0;
            this._endDrag(false);
            return GLib.SOURCE_REMOVE;
        });

        this._drag = {capId, watchdogId, origPlace, moved: false, isDepth};
    }

    _endDrag(commit = true) {
        const d = this._drag;
        if (!d) return;
        this._drag = null;
        try { global.stage.disconnect(d.capId); } catch (_e) {}
        if (d.watchdogId) { try { GLib.source_remove(d.watchdogId); } catch (_e) {} }
        this._dragHandle?.remove_style_class_name('sd-dclock-handle-drag');

        if (!commit) {
            this._placement = {...d.origPlace};
            if (this._depthCanvas) {
                this._depthCanvas.queue_repaint();
                this._syncDragHandle();
            } else {
                this._layoutCard();
            }
            this._hideDragHint(false);
            return;
        }

        if (!d.moved) {
            if (this._blur?._root) {
                this._layoutCard();
                this._blur._root.visible = this._layer?.visible ?? false;
            }
            this._showDragHint('Arraste para mover · Duplo clique: automático', 1500);
            return;
        }

        const mon = Main.layoutManager.primaryMonitor;
        const wallPath = resolveCurrentWallpaperPath();
        this._saveCustomPlacementQuiet(wallPath, this._placement);

        if (this._blur?._root) {
            this._layoutCard();
            this._blur._root.visible = this._layer?.visible ?? false;
        }

        if (d.isDepth && mon) {
            this._runAdaptForCurrentSpot(mon, wallPath, true);
        } else {
            this._showDragHint('Posição salva · Duplo clique: automático', 1600);
        }
    }

    _usesDepthOverlay(style) {
        return (style === 'depth' || style === 'editorial')
            && this._settings.get_boolean('desktop-clock-depth-enabled');
    }

    _getDepthSubtitle() {
        const mode = this._settings.get_string('desktop-clock-depth-element') || 'clock';
        if (mode === 'greeting') {
            const h = new Date().getHours();
            const greet = h >= 5 && h < 12 ? 'Bom dia' : h >= 12 && h < 18 ? 'Boa tarde' : 'Boa noite';
            const name = (this._settings.get_string('morning-brief-name') || '').trim();
            return name ? `${greet}, ${name}` : greet;
        }
        if (mode === 'agenda')
            return this._depthAgendaSub || '';
        if (mode === 'weather')
            return this._depthWeatherSub || '';
        return '';
    }

    _refreshDepthSubtitleAsync() {
        const mode = this._settings.get_string('desktop-clock-depth-element') || 'clock';
        if (mode === 'agenda') {
            readNextDeadlineAsync().then(next => {
                if (this._destroyed) return;
                this._depthAgendaSub = next ? `Próximo prazo: ${next.title} (${next.when})` : '';
                this._depthCanvas?.queue_repaint();
            }).catch(() => {});
        } else if (mode === 'weather') {
            const wp = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'weather-last.json']);
            if (!GLib.file_test(wp, GLib.FileTest.IS_REGULAR))
                return;
            Gio.File.new_for_path(wp).load_contents_async(null, (f, res) => {
                if (this._destroyed) return;
                try {
                    const [ok, bytes] = f.load_contents_finish(res);
                    if (!ok) return;
                    const data = JSON.parse(DEC.decode(bytes));
                    if (Number.isFinite(data?.temp)) {
                        const parts = [`${Math.round(data.temp)}°C`];
                        if (data.desc) parts.push(String(data.desc));
                        if (data.city) parts.push(String(data.city));
                        this._depthWeatherSub = parts.join(' · ');
                        this._depthCanvas?.queue_repaint();
                    }
                } catch (_e) {}
            });
        }
    }

    _rebuild() {
        this._clearCard();
        if (this._destroyed || !this._layer) return;
        if (!this._settings.get_boolean('desktop-clock-enabled')) {
            this._layer.visible = false;
            return;
        }

        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        const savedCustom = getCustomClockPlacement(this._settings);
        if (savedCustom)
            this._placement = {...savedCustom};
        const style = this._settings.get_string('desktop-clock-style') || 'depth';

        if (style === 'depth') {
            // Relógio gigante estilo iOS / Xiaomi renderizado em PangoCairo (zero corte!)
            const canvas = new St.DrawingArea({
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                reactive: false,
            });
            canvas.connect('repaint', area => {
                const cr = area.get_context();
                const [w, h] = area.get_surface_size();
                const basePlace = this._placement || {cx: 0.5, topY: 0.08, scale: 1.0, bgLum: 95};
                const yOff = (this._settings.get_int('desktop-clock-depth-y-offset') || 0) / 100.0;
                const scaleMult = Math.max(0.7, Math.min(1.3, (this._settings.get_int('desktop-clock-depth-scale') || 100) / 100.0));
                const effectivePlace = {
                    ...basePlace,
                    topY: Math.max(0.04, Math.min(0.72, (basePlace.topY ?? 0.08) + yOff)),
                    scale: Math.max(0.68, Math.min(1.18, (basePlace.scale ?? 1.0) * scaleMult)),
                };
                drawDepthClock(cr, w, h, {
                    stretchPct: this._settings.get_int('desktop-clock-depth-stretch'),
                    placement: effectivePlace,
                    lockScreen: false,
                    subtitle: this._getDepthSubtitle(),
                });
                cr.$dispose();
            });
            this._refreshDepthSubtitleAsync();
            this._layer.add_child(canvas);
            this._depthCanvas = canvas;
        } else {
            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: style === 'glass' ? 'sd-dclock-wrap sd-dclock-glass' : 'sd-dclock-wrap',
                reactive: false,
                x_align: Clutter.ActorAlign.CENTER,
            });

            if (style === 'bauhaus') {
                const analog = new St.DrawingArea({
                    width: 136,
                    height: 136,
                    x_align: Clutter.ActorAlign.CENTER,
                    reactive: false,
                });
                analog.connect('repaint', area => this._drawBauhaus(area));
                card.add_child(analog);
                this._analog = analog;

                this._dateLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-editorial-date',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._dateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                this._subLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-sub',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                card.add_child(this._dateLbl);
                card.add_child(this._subLbl);
            } else if (style === 'focus') {
                this._timeLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-focus-time',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._timeLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                this._dateLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-editorial-date',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._dateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                this._subLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-focus-pill',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                card.add_child(this._timeLbl);
                card.add_child(this._dateLbl);
                card.add_child(this._subLbl);
            } else {
                // 'editorial' ou 'glass'
                this._timeLbl = new St.Label({
                    text: '',
                    style_class: style === 'glass' ? 'sd-dclock-focus-time' : 'sd-dclock-editorial-time',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._timeLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                this._dateLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-editorial-date',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._dateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                this._subLbl = new St.Label({
                    text: '',
                    style_class: 'sd-dclock-sub',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                this._subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                card.add_child(this._timeLbl);
                card.add_child(this._dateLbl);
                card.add_child(this._subLbl);
            }

            this._layer.add_child(card);
            this._card = card;

            if (style === 'glass') {
                try {
                    this._blur = new RoundedBlur(card, 22, {blurRadius: 22, brightness: 0.94});
                } catch (_e) {}
            }
        }

        // Camada de primeiro plano recortada (fica NA FRENTE do relógio, ABAIXO das janelas normais)
        this._fgActor = new St.Widget({
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: false,
            visible: false,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        this._layer.add_child(this._fgActor);
        this._buildDragHandle();

        this._metaCache.at = 0;
        this._updateText();
        this._syncEnabled();
        this._restack();
        this._refreshDepthMask(false);
    }

    _refreshDepthMask(forceRefresh = false) {
        // Sempre invalida pedidos anteriores ANTES de qualquer retorno antecipado (evita race)
        const gen = ++this._maskReqGen;
        try { this._maskCancel?.cancel(); } catch (_e) {}
        this._maskCancel = null;

        if (this._destroyed || !this._fgActor) return;
        const style = this._settings.get_string('desktop-clock-style') || 'depth';
        if (!this._usesDepthOverlay(style)) {
            this._lastWallKey = '';
            this._fgActor.visible = false;
            this._fgActor.content = null;
            this._applyCustomOrAutoPlacement();
            return;
        }
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;

        const wallPath = resolveCurrentWallpaperPath();
        const wallKey = `${wallPath}|${this._settings.get_string('desktop-clock-depth-custom-mask')}|${this._settings.get_int('desktop-clock-depth-stretch')}|${mon.width}x${mon.height}`;
        if (!forceRefresh && wallKey === this._lastWallKey && this._fgActor.content) {
            this._applyCustomOrAutoPlacement();
            return;
        }
        this._lastWallKey = wallKey;
        this._fgActor.visible = false;
        this._fgActor.content = null;

        const cancellable = new Gio.Cancellable();
        this._maskCancel = cancellable;
        getDepthMaskInfo(this._extDir, this._settings, mon.width, mon.height, forceRefresh, {cancellable})
            .then(({content, placement}) => {
                if (this._destroyed || gen !== this._maskReqGen || !this._fgActor)
                    return;
                this._autoPlacement = placement || {cx: 0.5, topY: 0.075, scale: 1.0};
                const custom = getCustomClockPlacement(this._settings, wallPath);
                this._placement = custom ? {...custom} : {...this._autoPlacement};
                this._depthCanvas?.queue_repaint();
                this._syncDragHandle();
                if (content) {
                    this._fgActor.set_position(mon.x, mon.y);
                    this._fgActor.set_size(mon.width, mon.height);
                    this._fgActor.content = content;
                    this._fgActor.visible = true;
                } else {
                    this._fgActor.visible = false;
                    this._fgActor.content = null;
                }
                this._restack();
            })
            .catch(() => {});
    }

    _updateText() {
        if (this._destroyed) return;
        if (this._depthCanvas) {
            this._depthCanvas.queue_repaint();
            return;
        }
        if (!this._card) return;
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        const dateStr = `${DAYS_PT[now.getDay()]}, ${now.getDate()} DE ${MONTHS_PT[now.getMonth()]}`;

        if (this._timeLbl)
            this._timeLbl.text = `${hh}:${mm}`;
        if (this._dateLbl)
            this._dateLbl.text = dateStr;
        if (this._analog)
            this._analog.queue_repaint();

        const style = this._settings.get_string('desktop-clock-style') || 'depth';
        const profId = getWorkspaceProfile(this._settings);
        const prof = getProfileMeta(profId);

        if (style === 'focus') {
            this._refreshFocusMeta(profId, prof.label);
        } else if (this._subLbl) {
            const nb = this._settings.get_string('weather-neighborhood')?.trim();
            const city = this._settings.get_string('weather-name')?.trim();
            const loc = nb || city || '';
            this._subLbl.text = loc ? `${prof.label}  ·  ${loc}` : prof.label;
        }

        this._layoutCard();
    }

    _refreshFocusMeta(profId, profLabel) {
        if (!this._subLbl) return;
        const stale = Date.now() - this._metaCache.at > 45_000;
        const render = () => {
            if (this._destroyed || !this._subLbl) return;
            const parts = [profLabel];
            if (this._metaCache.pending > 0)
                parts.push(`${this._metaCache.pending} tarefa${this._metaCache.pending > 1 ? 's' : ''}`);
            if (this._metaCache.deadline)
                parts.push(`${this._metaCache.deadline.title} (${this._metaCache.deadline.when})`);
            this._subLbl.text = parts.join('  ·  ');
            this._layoutCard();
        };
        if (!stale) {
            render();
            return;
        }
        this._metaCache.at = Date.now();
        Promise.all([
            readNextDeadlineAsync(),
            countPendingTasksAsync(this._settings, profId),
        ]).then(([deadline, pending]) => {
            if (this._destroyed) return;
            this._metaCache = {deadline, pending, at: Date.now()};
            render();
        }).catch(() => render());
    }

    _drawBauhaus(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2;
        const cy = h / 2;
        const r = Math.min(w, h) / 2 - 4;

        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSourceRGBA(0.08, 0.09, 0.13, 0.56);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(1.2);
        cr.stroke();

        for (let i = 0; i < 12; i++) {
            const ang = (i * Math.PI) / 6 - Math.PI / 2;
            const major = i % 3 === 0;
            const r1 = r - (major ? 13 : 8);
            const r2 = r - 4;
            cr.setSourceRGBA(1, 1, 1, major ? 0.78 : 0.28);
            cr.setLineWidth(major ? 2.0 : 1.1);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.moveTo(cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1);
            cr.lineTo(cx + Math.cos(ang) * r2, cy + Math.sin(ang) * r2);
            cr.stroke();
        }

        const now = new Date();
        const mins = now.getMinutes();
        const hrs = (now.getHours() % 12) + mins / 60;

        const hAng = (hrs * Math.PI) / 6 - Math.PI / 2;
        cr.setSourceRGBA(1, 1, 1, 0.94);
        cr.setLineWidth(3.4);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.moveTo(cx, cy);
        cr.lineTo(cx + Math.cos(hAng) * (r * 0.48), cy + Math.sin(hAng) * (r * 0.48));
        cr.stroke();

        const mAng = (mins * Math.PI) / 30 - Math.PI / 2;
        cr.setSourceRGBA(1, 1, 1, 0.76);
        cr.setLineWidth(2.1);
        cr.moveTo(cx, cy);
        cr.lineTo(cx + Math.cos(mAng) * (r * 0.72), cy + Math.sin(mAng) * (r * 0.72));
        cr.stroke();

        cr.arc(cx, cy, 3.6, 0, Math.PI * 2);
        cr.setSourceRGBA(0.39, 0.82, 1.0, 0.95);
        cr.fill();

        cr.$dispose();
    }

    _layoutCard() {
        if (this._destroyed) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;

        if (this._depthCanvas) {
            this._depthCanvas.set_position(mon.x, mon.y);
            this._depthCanvas.set_size(mon.width, mon.height);
            this._depthCanvas.queue_repaint();
            if (this._fgActor) {
                this._fgActor.set_position(mon.x, mon.y);
                this._fgActor.set_size(mon.width, mon.height);
            }
            this._syncDragHandle();
            return;
        }
        if (!this._card) return;

        // Reseta largura natural para impedir que Clutter/St.Label corte o texto com "..."
        this._card.set_size(-1, -1);
        const [, natW] = this._card.get_preferred_width(-1);
        const [, natH] = this._card.get_preferred_height(natW);
        const w = Math.max(260, Math.ceil(natW) + 12);
        const h = Math.max(80, Math.ceil(natH) + 4);
        this._card.set_size(w, h);

        const panelH = Main.panel.height || 32;
        const custom = getCustomClockPlacement(this._settings);
        let x, y;
        if (custom) {
            x = Math.max(mon.x + 12, Math.min(mon.x + mon.width - w - 12, Math.round(mon.x + custom.cx * mon.width - w / 2)));
            y = Math.max(mon.y + panelH + 8, Math.min(mon.y + mon.height - h - 16, Math.round(mon.y + custom.topY * mon.height)));
        } else {
            const pos = this._settings.get_string('desktop-clock-position') || 'top-center';
            x = mon.x + Math.round((mon.width - w) / 2);
            y = mon.y + panelH + 46;

            if (pos === 'top-left') {
                x = mon.x + 56;
                y = mon.y + panelH + 42;
            } else if (pos === 'top-right') {
                x = mon.x + mon.width - w - 56;
                y = mon.y + panelH + 42;
            } else if (pos === 'center') {
                x = mon.x + Math.round((mon.width - w) / 2);
                y = mon.y + Math.round((mon.height - h) * 0.34);
            }
        }

        this._card.set_position(x, y);
        if (this._blur) {
            this._blur.layout(x, y, w, h);
            this._blur._root.visible = (this._layer?.visible ?? false) && !this._drag;
        }
        this._syncDragHandle();
    }

    _scheduleDimCheck() {
        if (this._dimId || this._destroyed) return;
        this._dimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._dimId = 0;
            if (!this._destroyed) this._updateDim();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hasVisibleWindowOnActiveWs() {
        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return false;
        for (const w of ws.list_windows()) {
            if (!w || w.minimized || w.is_skip_taskbar?.())
                continue;
            const wt = w.get_window_type?.();
            if (wt === Meta.WindowType.DESKTOP || wt === Meta.WindowType.DOCK ||
                wt === Meta.WindowType.SPLASHSCREEN)
                continue;
            const appId = w.get_gtk_application_id?.() ?? '';
            if (/com\.desktop\.ding/i.test(appId))
                continue;
            return true;
        }
        return false;
    }

    _updateDim() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        const clockActor = this._depthCanvas || this._card;
        const enabled = this._settings.get_boolean('desktop-clock-enabled') && !Main.overview.visible;
        const hasWin = this._hasVisibleWindowOnActiveWs();

        // Quando estiver mostrando o Desktop vazio (e o relógio do desktop estiver ativo),
        // oculta o relógio da barra superior para não duplicar a hora.
        this._setTopClockHidden(enabled && !hasWin);

        if (!clockActor) return;
        const dimEnabled = this._settings.get_boolean('desktop-clock-dim-windows');
        // Como o relógio já é translúcido por padrão, esmaece suavemente (185) sem sumir demais
        const target = (dimEnabled && hasWin) ? 185 : 255;

        clockActor.remove_all_transitions();
        clockActor.ease({
            opacity: target,
            duration: 240,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        if (this._blur?._root) {
            this._blur._root.remove_all_transitions();
            this._blur._root.ease({
                opacity: target,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    destroy() {
        this._destroyed = true;
        this._maskReqGen++;
        try { this._maskCancel?.cancel(); } catch (_e) {}
        this._maskCancel = null;
        if (this._maskDebounceId) { GLib.source_remove(this._maskDebounceId); this._maskDebounceId = 0; }
        this._setTopClockHidden(false);
        const dmActor = Main.panel.statusArea.dateMenu?.container;
        if (dmActor) {
            try {
                dmActor.remove_all_transitions();
                dmActor.visible = true;
                dmActor.opacity = 255;
            } catch (_e) {}
        }
        if (this._tickId) { GLib.source_remove(this._tickId); this._tickId = 0; }
        if (this._restackId) { GLib.source_remove(this._restackId); this._restackId = 0; }
        if (this._dimId) { GLib.source_remove(this._dimId); this._dimId = 0; }
        try { global.stage.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { global.window_group.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._bgSettings?.disconnectObject(this); } catch (_e) {}
        try { this._ifaceSettings?.disconnectObject(this); } catch (_e) {}
        try { this._settings.disconnectObject(this); } catch (_e) {}
        this._bgSettings = null;
        this._ifaceSettings = null;
        this._clearCard();
        try { this._layer?.destroy(); } catch (_e) {}
        this._layer = null;
    }
}
