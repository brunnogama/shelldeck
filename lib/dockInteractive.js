// Recursos interativos da Dock (Fase 2 — ShellDeck):
// - UnityProgressTracker: progresso ao vivo via D-Bus (com.canonical.Unity.LauncherEntry)
// - AppAudioController: controle síncrono de volume/mudo por aplicativo via Gvc/PipeWire
// - createIconOverlayCanvas: barra de progresso ao vivo e HUD de volume direto no ícone
// - snapWindowHalf: encaixe rápido esquerda/direita no monitor atual
// - AppExposeOverlay: grade centralizada em vidro fosco apenas das janelas de um aplicativo
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {RoundedBlur} from './blur.js';

const IGNORED_STREAMS = /^(gnome-shell|mutter|gsd-media-keys|canberra)$/i;

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

function normalizeDesktopId(uriOrId) {
    if (typeof uriOrId !== 'string')
        return '';
    let id = uriOrId.trim();
    if (id.startsWith('application://'))
        id = id.slice('application://'.length);
    if (id.includes('/'))
        id = id.split('/').pop();
    return id.toLowerCase();
}

/**
 * Escuta sinais `com.canonical.Unity.LauncherEntry.Update` na sessão D-Bus
 * (suportado por Firefox, Chrome, Nautilus, Steam, Telegram, Flatpaks, etc.).
 */
export class UnityProgressTracker {
    constructor(onChange) {
        this._onChange = onChange;
        this._entries = new Map(); // normalized desktopId -> {progress, visible, count, countVisible}
        this._subId = 0;
        this._throttleId = 0;
        this._destroyed = false;
    }

    enable() {
        if (this._subId || this._destroyed)
            return;
        try {
            this._subId = Gio.DBus.session.signal_subscribe(
                null,
                'com.canonical.Unity.LauncherEntry',
                'Update',
                null,
                null,
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _signal, params) => {
                    if (this._destroyed)
                        return;
                    this._handleSignal(params);
                }
            );
        } catch (e) {
            console.error(`[meny] UnityProgressTracker D-Bus: ${e.message}`);
        }
    }

    _scheduleNotify() {
        if (this._throttleId || this._destroyed)
            return;
        this._throttleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._throttleId = 0;
            if (!this._destroyed)
                this._onChange?.();
            return GLib.SOURCE_REMOVE;
        });
    }

    _handleSignal(params) {
        try {
            const [appUri, props] = params.recursiveUnpack();
            const key = normalizeDesktopId(appUri);
            if (!key || !props || typeof props !== 'object')
                return;
            const cur = this._entries.get(key) ?? {
                progress: 0,
                visible: false,
                count: 0,
                countVisible: false,
            };
            if (typeof props['progress'] === 'number' && Number.isFinite(props['progress']))
                cur.progress = Math.max(0, Math.min(1, props['progress']));
            if (typeof props['progress-visible'] === 'boolean')
                cur.visible = props['progress-visible'];
            if (typeof props['count'] === 'number' && Number.isFinite(props['count']))
                cur.count = Math.max(0, Math.round(props['count']));
            if (typeof props['count-visible'] === 'boolean')
                cur.countVisible = props['count-visible'];

            if (!cur.visible && !cur.countVisible) {
                this._entries.delete(key);
            } else {
                if (!this._entries.has(key) && this._entries.size >= 64) {
                    const oldest = this._entries.keys().next().value;
                    if (oldest !== undefined)
                        this._entries.delete(oldest);
                }
                this._entries.set(key, cur);
            }

            this._scheduleNotify();
        } catch (_e) {}
    }

    pruneNotRunning(runningAppIds) {
        if (this._entries.size === 0)
            return;
        const normRunning = new Set();
        for (const id of runningAppIds ?? [])
            normRunning.add(normalizeDesktopId(id));
        let changed = false;
        for (const [key, entry] of [...this._entries.entries()]) {
            if (!normRunning.has(key) && entry.visible) {
                entry.visible = false;
                entry.progress = 0;
                if (!entry.countVisible)
                    this._entries.delete(key);
                changed = true;
            }
        }
        if (changed)
            this._scheduleNotify();
    }

    getEntry(app) {
        const id = app?.get_id?.();
        if (!id)
            return null;
        const norm = normalizeDesktopId(id);
        return this._entries.get(norm) ?? null;
    }

    destroy() {
        this._destroyed = true;
        if (this._throttleId) {
            GLib.source_remove(this._throttleId);
            this._throttleId = 0;
        }
        if (this._subId) {
            try { Gio.DBus.session.signal_unsubscribe(this._subId); } catch (_e) {}
            this._subId = 0;
        }
        this._entries.clear();
        this._onChange = null;
    }
}

/**
 * Controle de volume e mudo individual por aplicativo usando o Gvc.MixerControl nativo.
 */
export class AppAudioController {
    _getControl() {
        try {
            return Volume.getMixerControl();
        } catch (_e) {
            return null;
        }
    }

    findStreamsForApp(app) {
        if (!app)
            return [];
        const ctrl = this._getControl();
        if (!ctrl)
            return [];
        let inputs;
        try {
            inputs = ctrl.get_sink_inputs() ?? [];
        } catch (_e) {
            return [];
        }

        const rawId = (app.get_id?.() || '').toLowerCase();
        const baseId = rawId.replace(/\.desktop$/, '');
        const shortId = baseId.includes('.') ? baseId.split('.').pop() : baseId;
        const appName = (app.get_name?.() || '').toLowerCase().trim();

        // Tier 1: correspondência exata por application_id ou icon_name (sem falsos positivos)
        const exactMatches = [];
        const nameMatches = [];
        for (const s of inputs) {
            try {
                if (s.is_event_stream?.())
                    continue;
                const sName = (s.get_name?.() || '').toLowerCase().trim();
                if (!sName || IGNORED_STREAMS.test(sName))
                    continue;
                const sAppId = (s.get_application_id?.() || '').toLowerCase().replace(/\.desktop$/, '');
                const sIcon = (s.get_icon_name?.() || '').toLowerCase();
                const sShort = sAppId.includes('.') ? sAppId.split('.').pop() : sAppId;

                if ((sAppId && (sAppId === baseId || (shortId && sShort === shortId))) ||
                    (sIcon && (sIcon === baseId || (shortId && sIcon === shortId)))) {
                    exactMatches.push(s);
                } else if ((appName && sName === appName) || (shortId && sName === shortId)) {
                    nameMatches.push(s);
                }
            } catch (_e) {}
        }
        return exactMatches.length > 0 ? exactMatches : nameMatches;
    }

    getAppAudioState(app) {
        const ctrl = this._getControl();
        const streams = this.findStreamsForApp(app);
        if (!ctrl || !streams.length)
            return {hasAudio: false, volumePct: 100, muted: false, streams: []};
        const maxNorm = Math.max(1, ctrl.get_vol_max_norm());
        const vol = streams[0].volume ?? 0;
        const volumePct = Math.max(0, Math.min(150, Math.round((vol / maxNorm) * 100)));
        const muted = streams.every(s => Boolean(s.is_muted));
        return {hasAudio: true, volumePct, muted, streams};
    }

    adjustAppVolume(app, deltaPct) {
        const ctrl = this._getControl();
        const streams = this.findStreamsForApp(app);
        if (!ctrl || !streams.length)
            return null;
        const maxNorm = Math.max(1, ctrl.get_vol_max_norm());
        const curPct = Math.round(((streams[0].volume ?? 0) / maxNorm) * 100);
        const cap = curPct > 100 ? 150 : 100;
        const nextPct = Math.max(0, Math.min(cap, curPct + deltaPct));
        const nextVol = Math.round((nextPct / 100) * maxNorm);

        for (const s of streams) {
            try {
                if (nextPct > 0 && s.is_muted)
                    s.change_is_muted(false);
                s.volume = nextVol;
                s.push_volume();
                if (nextPct === 0 && !s.is_muted)
                    s.change_is_muted(true);
            } catch (_e) {}
        }
        return {volumePct: nextPct, muted: nextPct === 0};
    }

    toggleAppMute(app) {
        const state = this.getAppAudioState(app);
        if (!state.hasAudio)
            return null;
        const nextMute = !state.muted;
        for (const s of state.streams) {
            try { s.change_is_muted(nextMute); } catch (_e) {}
        }
        return {muted: nextMute, volumePct: state.volumePct};
    }
}

/**
 * Overlay Cairo sobre o ícone da Dock para:
 * - Barra de progresso ao vivo (Unity LauncherEntry)
 * - Barra HUD transitória de volume individual ao rolar o mouse sobre o ícone
 */
export function createIconOverlayCanvas(size) {
    const area = new St.DrawingArea({
        width: size,
        height: size,
        reactive: false,
        x_expand: true,
        y_expand: true,
    });
    area._progress = 0;
    area._progressVisible = false;
    area._volPct = null;
    area._volMuted = false;
    area._volTimerId = 0;

    area.connect('repaint', a => {
        const showVol = a._volPct !== null;
        const showProg = !showVol && a._progressVisible && a._progress > 0;
        if (!showVol && !showProg)
            return;

        const cr = a.get_context();
        try {
            const [w, h] = a.get_surface_size();
            const padX = Math.max(3, Math.round(w * 0.08));
            const barW = Math.max(12, w - padX * 2);
            const barH = showVol ? 6 : 5;
            const x = padX;
            const y = h - barH - 2;
            const r = barH / 2;

            // Trilho escuro translúcido
            roundedRect(cr, x - 0.5, y - 0.5, barW + 1, barH + 1, r + 0.5);
            cr.setSourceRGBA(0.06, 0.08, 0.12, 0.86);
            cr.fill();

            const ratio = showVol
                ? (a._volMuted ? 0 : Math.max(0, Math.min(1, a._volPct / 100)))
                : Math.max(0.05, Math.min(1, a._progress));
            const fillW = Math.max(barH, barW * ratio);

            if (showVol && a._volMuted) {
                roundedRect(cr, x, y, barW, barH, r);
                cr.setSourceRGBA(1.0, 0.27, 0.23, 0.85);
                cr.fill();
            } else {
                roundedRect(cr, x, y, fillW, barH, r);
                const grad = new Cairo.LinearGradient(x, y, x + fillW, y);
                if (showVol) {
                    grad.addColorStopRGBA(0, 0.19, 0.82, 0.35, 0.96);
                    grad.addColorStopRGBA(1, 0.39, 0.82, 1.0, 0.98);
                } else {
                    grad.addColorStopRGBA(0, 0.24, 0.55, 1.0, 0.95);
                    grad.addColorStopRGBA(1, 0.45, 0.88, 1.0, 0.98);
                }
                cr.setSource(grad);
                cr.fill();
            }

            // Borda fina
            roundedRect(cr, x - 0.5, y - 0.5, barW + 1, barH + 1, r + 0.5);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.setLineWidth(0.8);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    });

    area.setProgress = (visible, value) => {
        area._progressVisible = Boolean(visible);
        area._progress = Math.max(0, Math.min(1, Number(value) || 0));
        area.queue_repaint();
    };

    area.flashVolume = (pct, muted) => {
        area._volPct = Math.max(0, Math.min(100, Math.round(pct)));
        area._volMuted = Boolean(muted);
        area.queue_repaint();
        if (area._volTimerId)
            GLib.source_remove(area._volTimerId);
        area._volTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1300, () => {
            area._volTimerId = 0;
            area._volPct = null;
            if (area.get_stage())
                area.queue_repaint();
            return GLib.SOURCE_REMOVE;
        });
    };

    area.connect('destroy', () => {
        if (area._volTimerId) {
            GLib.source_remove(area._volTimerId);
            area._volTimerId = 0;
        }
    });

    return area;
}

/**
 * Encaixa uma janela na metade esquerda ou direita da área útil do seu monitor atual.
 */
export function snapWindowHalf(win, side = 'left') {
    if (!win)
        return;
    try {
        if (win.allows_resize?.() === false)
            return;
        if (win.minimized)
            win.unminimize();
        if (win.is_fullscreen?.())
            win.unmake_fullscreen?.();

        const wasMax = Boolean(win.is_maximized?.() || win.get_maximized?.());
        if (win.is_maximized?.())
            win.unmaximize();
        else if (win.get_maximized?.() && Meta.MaximizeFlags)
            win.unmaximize(Meta.MaximizeFlags.BOTH);

        const applyFrame = () => {
            try {
                if (!win.get_compositor_private?.())
                    return;
                const monIdx = win.get_monitor?.() ?? Main.layoutManager.primaryIndex;
                const area = win.get_work_area_for_monitor?.(monIdx) ??
                    Main.layoutManager.getWorkAreaForMonitor(monIdx);
                if (!area)
                    return;
                const gap = 8;
                const halfW = Math.floor((area.width - gap * 3) / 2);
                const h = Math.max(200, area.height - gap * 2);
                const x = side === 'right' ? (area.x + gap * 2 + halfW) : (area.x + gap);
                const y = area.y + gap;
                win.move_resize_frame(true, x, y, halfW, h);
                Main.activateWindow(win);
            } catch (_e) {}
        };

        if (wasMax) {
            // No Wayland o unmaximize é assíncrono: aguarda o configure antes de redimensionar
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 65, () => {
                applyFrame();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            applyFrame();
        }
    } catch (_e) {}
}

/**
 * App Exposé: grade centralizada em vidro fosco apenas das janelas de um aplicativo.
 */
export class AppExposeOverlay {
    constructor(audioCtrl) {
        this._audio = audioCtrl;
        this._backdrop = null;
        this._panel = null;
        this._blur = null;
        this._capId = 0;
        this._winSigs = [];
        this._destroyed = false;
    }

    get isOpen() {
        return Boolean(this._backdrop);
    }

    open(app, wins) {
        this.close();
        if (this._destroyed || !app || !wins?.length)
            return;

        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;

        const backdrop = new St.Widget({
            style_class: 'sd-expose-backdrop',
            reactive: true,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
        });
        backdrop.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (target === backdrop) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-expose-panel',
            reactive: true,
        });

        const hdr = new St.BoxLayout({
            style_class: 'sd-expose-hdr',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const appIcon = app.create_icon_texture(26);
        hdr.add_child(appIcon);
        hdr.add_child(new St.Label({
            text: `${app.get_name()} · ${wins.length} janela${wins.length > 1 ? 's' : ''}`,
            style_class: 'sd-expose-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const audioState = this._audio?.getAppAudioState(app);
        if (audioState?.hasAudio) {
            const muteBtn = new St.Button({
                style_class: `sd-expose-hdr-btn${audioState.muted ? ' muted' : ''}`,
                child: new St.Icon({
                    icon_name: audioState.muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic',
                    icon_size: 15,
                }),
            });
            muteBtn.connect('clicked', () => {
                const res = this._audio.toggleAppMute(app);
                if (!res) return;
                muteBtn.child.icon_name = res.muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
                if (res.muted) muteBtn.add_style_class_name('muted');
                else muteBtn.remove_style_class_name('muted');
            });
            hdr.add_child(muteBtn);
        }

        const closeAllBtn = new St.Button({
            style_class: 'sd-expose-hdr-btn',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 15}),
        });
        closeAllBtn.connect('clicked', () => this.close());
        hdr.add_child(closeAllBtn);
        panel.add_child(hdr);

        const cols = wins.length <= 2 ? wins.length : Math.min(3, wins.length);
        const THUMB_W = Math.min(310, Math.floor((mon.width - 180) / cols) - 24);
        const THUMB_H = Math.round(THUMB_W * 0.60);

        const grid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-expose-grid'});
        for (let i = 0; i < wins.length; i += cols) {
            const row = new St.BoxLayout({style_class: 'sd-expose-row', x_align: Clutter.ActorAlign.CENTER});
            for (let j = 0; j < cols; j++) {
                const w = wins[i + j];
                if (!w) continue;
                const card = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: `sd-expose-card${w.has_focus() ? ' active' : ''}`,
                    reactive: true,
                });

                const top = new St.BoxLayout({style_class: 'sd-expose-card-top'});
                const title = w.get_title() || app.get_name();
                top.add_child(new St.Label({
                    text: title.length > 34 ? `${title.slice(0, 33)}…` : title,
                    style_class: 'sd-expose-card-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const xBtn = new St.Button({
                    style_class: 'sd-dock-preview-close',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                });
                xBtn.connect('clicked', () => {
                    if (w.get_compositor_private?.())
                        w.delete(global.get_current_time());
                });
                top.add_child(xBtn);
                card.add_child(top);

                const unmanId = w.connect('unmanaged', () => {
                    if (!card.get_stage())
                        return;
                    card.destroy();
                    if (row.get_stage() && row.get_n_children() === 0)
                        row.destroy();
                    if (grid.get_stage() && grid.get_n_children() === 0)
                        this.close();
                });
                this._winSigs.push([w, unmanId]);

                let thumb = null;
                try {
                    const actor = w.get_compositor_private?.();
                    const [aw, ah] = actor ? actor.get_size() : [0, 0];
                    if (actor && aw > 0 && ah > 0) {
                        const sc = Math.min(THUMB_W / aw, THUMB_H / ah);
                        thumb = new Clutter.Clone({
                            source: actor,
                            width: Math.max(1, Math.round(aw * sc)),
                            height: Math.max(1, Math.round(ah * sc)),
                        });
                    }
                } catch (_e) {}
                if (!thumb)
                    thumb = app.create_icon_texture(64);

                const thumbBtn = new St.Button({
                    style_class: 'sd-dock-preview-thumb',
                    width: THUMB_W,
                    height: THUMB_H,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: thumb,
                });
                thumbBtn.connect('clicked', () => {
                    this.close();
                    if (w.get_compositor_private?.()) {
                        if (w.minimized) w.unminimize();
                        Main.activateWindow(w);
                    }
                });
                card.add_child(thumbBtn);

                // Barra de micro-ações na janela
                const actions = new St.BoxLayout({style_class: 'sd-preview-act-bar', x_align: Clutter.ActorAlign.CENTER});
                const mkMini = (iconName, label, cb) => {
                    const b = new St.Button({
                        style_class: 'sd-preview-act-btn',
                        child: new St.Icon({icon_name: iconName, icon_size: 13}),
                        accessible_name: label,
                    });
                    b.connect('clicked', () => {
                        this.close();
                        cb();
                    });
                    return b;
                };
                actions.add_child(mkMini('view-pin-symbolic', 'Fixar no topo', () =>
                    global._shelldeck?.windowPinPip?.toggleWindowPin?.(w)));
                actions.add_child(mkMini('go-last-symbolic', 'Guardar no Edge Stash', () =>
                    global._shelldeck?.edgeStash?.stashWindow?.(w)));
                actions.add_child(mkMini('object-flip-horizontal-symbolic', 'Snap esquerda', () =>
                    snapWindowHalf(w, 'left')));
                actions.add_child(mkMini('go-next-symbolic', 'Snap direita', () =>
                    snapWindowHalf(w, 'right')));
                card.add_child(actions);

                row.add_child(card);
            }
            grid.add_child(row);
        }
        panel.add_child(grid);

        backdrop.add_child(panel);
        const blur = new RoundedBlur(panel, 22);

        Main.layoutManager.addTopChrome(backdrop, {affectsStruts: false, trackFullscreen: true});

        const syncLayout = () => {
            if (!panel.get_stage())
                return;
            const [, pw] = panel.get_preferred_width(-1);
            const [, ph] = panel.get_preferred_height(-1);
            const finalW = Math.min(mon.width - 64, Math.max(260, Math.round(pw)));
            const finalH = Math.min(mon.height - 80, Math.max(180, Math.round(ph)));
            const px = Math.round((mon.width - finalW) / 2);
            const py = Math.round((mon.height - finalH) / 2);
            panel.set_position(px, py);
            blur.layout(px, py, finalW, finalH);
        };
        panel.connect('notify::allocation', syncLayout);
        syncLayout();

        backdrop.opacity = 0;
        backdrop.ease({
            opacity: 255,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });

        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        Main.layoutManager.connectObject('monitors-changed', () => this.close(), this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.close(), this);

        this._backdrop = backdrop;
        this._panel = panel;
        this._blur = blur;
    }

    close() {
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        for (const [w, sigId] of this._winSigs.splice(0)) {
            try { w.disconnect(sigId); } catch (_e) {}
        }
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._backdrop) {
            try { Main.layoutManager.removeChrome(this._backdrop); } catch (_e) {}
            try { this._backdrop.destroy(); } catch (_e) {}
            this._backdrop = null;
        }
        this._panel = null;
    }

    destroy() {
        this._destroyed = true;
        this.close();
    }
}
