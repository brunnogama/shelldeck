// Ilha Dinâmica no Topo ("Live Pill") — pílula central em vidro fosco (gnome-blur)
// que só aparece quando algo está acontecendo ao vivo: Reunião, Pomodoro, Download, Mídia ou Flash Galaxy.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const MPRIS_IFACE = 'org.mpris.MediaPlayer2.Player';

export class LivePillController {
    constructor(settings, getManager) {
        this._settings = settings;
        this._getManager = getManager;
        this._destroyed = false;

        this._wrap = null;
        this._blur = null;
        this._bgCanvas = null;
        this._eqCanvas = null;
        this._icon = null;
        this._titleLbl = null;
        this._metaLbl = null;
        this._controls = null;
        this._hover = false;

        this._pollId = 0;
        this._animId = 0;
        this._flashTimer = 0;
        this._layoutId = 0;
        this._phase = 0;

        this._flash = null;  // {icon, title, meta, color}
        this._tasks = new Map(); // id -> {icon, title, meta, progress, color, onClick, indeterminate}
        this._activeTask = null;
        this._media = null;  // {bus, title, playing}
        this._currentMode = null;
        this._progress = 0;
        this._accent = '#64d2ff';
        this._locked = false;
        this._suppressed = false;
    }

    setSuppressed(suppressed) {
        this._suppressed = Boolean(suppressed);
        if (this._suppressed)
            this._setVisible(false);
        else
            this._sync();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._flash = null;
            this._setVisible(false);
        } else {
            this._pollLive();
        }
    }

    enable() {
        this._destroyed = false;
        this._build();

        this._settings.connectObject(
            'changed::live-pill-enabled', () => this._sync(),
            'changed::live-pill-progress-enabled', () => this._sync(),
            this
        );
        Main.overview.connectObject(
            'showing', () => this._setVisible(false),
            'hidden', () => this._sync(),
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => this._layout(), this);
        Main.panel.connectObject('notify::allocation', () => this._layout(), this);
        Main.panel._centerBox?.connectObject('notify::allocation', () => this._layout(), this);
        Main.panel._rightBox?.connectObject('notify::allocation', () => this._layout(), this);

        this._unsubGalaxy = global._shelldeck?.galaxy?.subscribe?.(st => {
            if (this._destroyed) return;
            if (st.buds.connected && !this._lastBudsConn) {
                this.flash('audio-headphones-symbolic', st.buds.name || 'Fones Buds',
                    `Conectado · ${st.buds.ancMode.toUpperCase()}`, '#bf5af2');
            }
            this._lastBudsConn = st.buds.connected;
            if (st.focusActive !== this._lastFocus) {
                this._lastFocus = st.focusActive;
                if (st.focusActive)
                    this.flash('notifications-disabled-symbolic', 'Modo Foco Ecossistema', 'DND + ANC ativados', '#64d2ff');
            }
        });

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._pollLive();
            return GLib.SOURCE_CONTINUE;
        });
        this._pollLive();
    }

    flash(iconName, title, meta = '', color = '#64d2ff', secs = 4) {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('live-pill-enabled'))
            return;
        this._flash = {icon: iconName, title, meta, color};
        if (this._flashTimer)
            GLib.source_remove(this._flashTimer);
        this._flashTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
            this._flashTimer = 0;
            this._flash = null;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
        this._sync();
    }

    setTask(id, {icon = 'emblem-synchronizing-symbolic', title = '', meta = '', progress = null, color = '#93c5fd', onClick = null} = {}) {
        if (this._destroyed || !id)
            return;
        if (id !== 'screenshare' && !this._settings.get_boolean('live-pill-progress-enabled'))
            return;
        const indeterminate = progress === null || !Number.isFinite(progress);
        const clamped = indeterminate ? 0.45 : Math.max(0.04, Math.min(1, progress));
        this._tasks.set(id, {icon, title, meta, progress: clamped, indeterminate, color, onClick});
        this._sync();
    }

    clearTask(id, doneFlash = null) {
        if (this._destroyed || !id)
            return;
        const existed = this._tasks.delete(id);
        if (doneFlash && existed && !this._locked && !Main.sessionMode.isLocked) {
            this.flash(
                doneFlash.icon || 'emblem-ok-symbolic',
                doneFlash.title || 'Concluído',
                doneFlash.meta || '',
                doneFlash.color || '#6ee7b7',
                doneFlash.secs || 3
            );
        } else {
            this._sync();
        }
    }

    _build() {
        const wrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-live-pill-wrap',
            reactive: true,
            visible: false,
        });

        this._bgCanvas = new St.DrawingArea({x_expand: true, y_expand: true, reactive: false});
        this._bgCanvas.connect('repaint', area => this._drawBg(area));
        wrap.add_child(this._bgCanvas);

        const row = new St.BoxLayout({style_class: 'sd-live-pill-row', y_align: Clutter.ActorAlign.CENTER});
        this._icon = new St.Icon({icon_name: 'audio-x-generic-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
        this._eqCanvas = new St.DrawingArea({width: 16, height: 14, y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._eqCanvas.connect('repaint', area => this._drawEq(area));

        this._titleLbl = new St.Label({text: '', style_class: 'sd-live-pill-title', y_align: Clutter.ActorAlign.CENTER});
        this._titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._metaLbl = new St.Label({text: '', style_class: 'sd-live-pill-meta', y_align: Clutter.ActorAlign.CENTER});

        this._controls = new St.BoxLayout({style_class: 'sd-live-pill-ctrls', y_align: Clutter.ActorAlign.CENTER, visible: false});
        const mkCtrl = (ic, cb) => {
            const b = new St.Button({
                style_class: 'button sd-live-pill-btn',
                can_focus: true,
                child: new St.Icon({icon_name: ic, icon_size: 12}),
            });
            b.connect('clicked', cb);
            return b;
        };
        this._controls.add_child(mkCtrl('media-skip-backward-symbolic', () => this._mprisCall('Previous')));
        this._controls.add_child(mkCtrl('media-playback-pause-symbolic', () => this._mprisCall('PlayPause')));
        this._controls.add_child(mkCtrl('media-skip-forward-symbolic', () => this._mprisCall('Next')));

        row.add_child(this._icon);
        row.add_child(this._eqCanvas);
        row.add_child(this._titleLbl);
        row.add_child(this._metaLbl);
        row.add_child(this._controls);
        wrap.add_child(row);

        wrap.connect('enter-event', () => {
            this._hover = true;
            this._syncControls();
            this._layout();
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('leave-event', () => {
            this._hover = false;
            this._syncControls();
            this._layout();
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            let src = ev.get_source();
            while (src && src !== wrap) {
                if (src instanceof St.Button) return Clutter.EVENT_PROPAGATE;
                src = src.get_parent();
            }
            if (this._currentMode === 'task' && this._activeTask?.onClick) {
                try { this._activeTask.onClick(); } catch (_e) {}
            } else if (this._currentMode === 'media')
                this._mprisCall('PlayPause');
            else if (this._currentMode === 'pomodoro')
                this._findApplet('pomodoro')?._toggleRun?.();
            else if (this._currentMode === 'meeting')
                this._findApplet('reuniao')?.menu?.toggle?.();
            else if (this._currentMode === 'download')
                this._findApplet('downloads')?.menu?.toggle?.();
            return Clutter.EVENT_STOP;
        });

        Main.layoutManager.addChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        const uiGroup = Main.layoutManager.uiGroup;
        if (Main.layoutManager.panelBox?.get_parent() === uiGroup)
            uiGroup.set_child_above_sibling(wrap, Main.layoutManager.panelBox);
        this._wrap = wrap;
        try {
            this._blur = new RoundedBlur(wrap, 16, {blurRadius: 20, brightness: 0.90});
            this._blur._root.visible = false;
        } catch (_e) {}
    }

    _findApplet(id) {
        return this._getManager?.()?.applets?.find(a => a.appletId === id) ?? null;
    }

    _pollLive() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked ||
            !this._settings.get_boolean('live-pill-enabled')) {
            this._setVisible(false);
            return;
        }
        // Verifica MPRIS tocando de forma assíncrona leve
        Gio.DBus.session.call(
            'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'ListNames',
            null, null, Gio.DBusCallFlags.NONE, 1500, null, (conn, res) => {
                if (this._destroyed) return;
                try {
                    const [names] = conn.call_finish(res).deep_unpack();
                    const players = names.filter(n => n.startsWith('org.mpris.MediaPlayer2.') && !n.includes('playerctld'));
                    if (!players.length) {
                        this._media = null;
                        this._sync();
                        return;
                    }
                    let checked = 0;
                    let playingFound = null;
                    for (const bus of players.slice(0, 4)) {
                        Gio.DBus.session.call(
                            bus, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'GetAll',
                            new GLib.Variant('(s)', [MPRIS_IFACE]), null, Gio.DBusCallFlags.NONE, 1500, null,
                            (c2, r2) => {
                                checked++;
                                if (!this._destroyed && !playingFound) {
                                    try {
                                        const [props] = c2.call_finish(r2).deep_unpack();
                                        const st = props.PlaybackStatus?.deep_unpack?.() ?? '';
                                        if (st === 'Playing') {
                                            const md = props.Metadata?.deep_unpack?.() ?? {};
                                            const title = md['xesam:title']?.deep_unpack?.() ?? '';
                                            const artists = md['xesam:artist']?.deep_unpack?.();
                                            const artist = Array.isArray(artists) ? artists[0] : '';
                                            playingFound = {
                                                bus,
                                                title: title || 'Reproduzindo',
                                                artist: artist || '',
                                                playing: true,
                                            };
                                        }
                                    } catch (_e) {}
                                }
                                if (checked >= Math.min(players.length, 4) && !this._destroyed) {
                                    this._media = playingFound;
                                    this._sync();
                                }
                            }
                        );
                    }
                } catch (_e) {
                    this._sync();
                }
            }
        );
    }

    _mprisCall(method) {
        if (!this._media?.bus) return;
        try {
            Gio.DBus.session.call(
                this._media.bus, '/org/mpris/MediaPlayer2', MPRIS_IFACE, method,
                null, null, Gio.DBusCallFlags.NONE, 1500, null, null
            );
        } catch (_e) {}
    }

    _syncControls() {
        if (this._controls)
            this._controls.visible = this._hover && this._currentMode === 'media';
    }

    _sync() {
        if (this._destroyed || !this._wrap) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (this._suppressed || !this._settings.get_boolean('live-pill-enabled') || Main.overview.visible || mon?.inFullscreen) {
            this._setVisible(false);
            return;
        }

        const pomo = this._findApplet('pomodoro');
        const reuniao = this._findApplet('reuniao');
        const dl = this._findApplet('downloads');

        let mode = null;
        let icon = 'starred-symbolic';
        let title = '';
        let meta = '';
        let prog = 0;
        let accent = '#64d2ff';
        this._activeTask = null;

        if (this._flash) {
            mode = 'flash';
            ({icon, title, meta} = this._flash);
            accent = this._flash.color || '#64d2ff';
            prog = 0;
        } else if (this._tasks.size > 0) {
            // Prioridade: tarefa ao vivo mais recente (Sync Pixel, Radar IA, Compartilhamento de tela, etc.)
            const latest = [...this._tasks.values()].at(-1);
            this._activeTask = latest;
            mode = 'task';
            icon = latest.icon;
            title = latest.title;
            meta = latest.meta;
            prog = latest.progress;
            accent = latest.color || '#93c5fd';
        } else if (reuniao?._cameraActive) {
            mode = 'meeting';
            icon = 'camera-video-symbolic';
            title = 'Reunião ativa';
            meta = 'Câmera';
            accent = '#ff453a';
        } else if (pomo?._running && pomo._total > 0) {
            mode = 'pomodoro';
            icon = 'alarm-symbolic';
            const m = Math.floor(pomo._left / 60);
            const s = pomo._left % 60;
            title = 'Foco';
            meta = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
            prog = Math.max(0.05, Math.min(1, 1 - pomo._left / pomo._total));
            accent = '#30d158';
        } else if (dl?._partials?.size > 0) {
            mode = 'download';
            icon = 'folder-download-symbolic';
            const n = dl._partials.size;
            title = n === 1 ? 'Baixando 1 arquivo' : `Baixando ${n} arquivos`;
            meta = '…';
            prog = 0.55;
            accent = '#3898ff';
        } else if (this._media?.playing) {
            mode = 'media';
            icon = 'audio-x-generic-symbolic';
            title = this._media.title.slice(0, 28);
            meta = this._media.artist ? this._media.artist.slice(0, 18) : '';
            accent = '#bf5af2';
        }

        if (!mode) {
            this._currentMode = null;
            this._setVisible(false);
            return;
        }

        this._currentMode = mode;
        this._progress = prog;
        this._accent = accent;
        this._icon.icon_name = icon;
        this._icon.visible = mode !== 'media';
        this._eqCanvas.visible = mode === 'media';
        this._titleLbl.text = title;
        this._metaLbl.text = meta;
        this._metaLbl.visible = !!meta;
        this._syncControls();
        this._setVisible(true);
        this._bgCanvas?.queue_repaint();
        this._layout();
    }

    _setVisible(show) {
        if (!this._wrap) return;
        if (show) {
            if (!this._wrap.visible) {
                this._wrap.visible = true;
                if (this._blur?._root) this._blur._root.visible = true;
                this._wrap.set({opacity: 0, translation_y: -8});
                this._wrap.ease({opacity: 255, translation_y: 0, duration: 200, mode: Clutter.AnimationMode.EASE_OUT_CUBIC});
            }
            const needsPulse = this._currentMode === 'media' || this._currentMode === 'download' ||
                (this._currentMode === 'task' && this._activeTask?.indeterminate);
            if (!this._animId && needsPulse) {
                this._animId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                    const stillPulse = this._currentMode === 'media' || this._currentMode === 'download' ||
                        (this._currentMode === 'task' && this._activeTask?.indeterminate);
                    if (this._destroyed || !this._wrap?.visible || !stillPulse) {
                        this._animId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._phase = (this._phase + 0.16) % (Math.PI * 2);
                    this._eqCanvas?.queue_repaint();
                    if (this._currentMode === 'download' || this._currentMode === 'task')
                        this._bgCanvas?.queue_repaint();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            if (this._animId) {
                GLib.source_remove(this._animId);
                this._animId = 0;
            }
            this._wrap.visible = false;
            if (this._blur?._root) this._blur._root.visible = false;
        }
    }

    _layout() {
        if (this._destroyed || !this._wrap?.visible) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        if (this._layoutId) {
            GLib.source_remove(this._layoutId);
            this._layoutId = 0;
        }
        this._layoutId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutId = 0;
            if (this._destroyed || !this._wrap?.visible || !this._wrap.get_stage())
                return GLib.SOURCE_REMOVE;
            const sf = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
            // Limpa tamanho fixo anterior antes de medir para evitar crescimento cumulativo e permitir encolher
            this._wrap.set_size(-1, -1);
            const [, natW] = this._wrap.get_preferred_width(-1);
            const [, natH] = this._wrap.get_preferred_height(-1);

            const panel = Main.panel;
            const cBox = panel?._centerBox;
            const rBox = panel?._rightBox;
            const [, py] = panel?.get_transformed_position?.() ?? [0, mon.y];
            const [, ph] = panel?.get_transformed_size?.() ?? [0, panel?.height ?? Math.round(34 * sf)];

            // Área dinâmica da topbar: vão dentro da própria barra entre _centerBox (Relógio/Clima) e _rightBox
            let gapLeft = null;
            let gapRight = null;
            if (panel?.get_stage() && cBox?.get_stage() && rBox?.get_stage()) {
                const [cx] = cBox.get_transformed_position();
                const [cw] = cBox.get_transformed_size();
                const [rx] = rBox.get_transformed_position();
                if (Number.isFinite(cx) && Number.isFinite(rx)) {
                    gapLeft = cx + cw + Math.round(10 * sf);
                    gapRight = rx - Math.round(10 * sf);
                    // Se o dock de applets dinâmicos também estiver visível nesse vão, evita sobreposição
                    const dynDock = this._getManager?.()?._dynDock;
                    if (dynDock?.visible && dynDock.width > 0) {
                        const pad = Math.round(8 * sf);
                        const minSide = Math.round(180 * sf);
                        const leftSpace = dynDock.x - gapLeft - pad;
                        const rightSpace = gapRight - (dynDock.x + dynDock.width) - pad;
                        if (rightSpace >= leftSpace && rightSpace >= minSide) {
                            gapLeft = dynDock.x + dynDock.width + pad;
                        } else if (leftSpace >= minSide) {
                            gapRight = dynDock.x - pad;
                        } else {
                            // Sem espaço lateral sem sobrepor _dynDock: desce limpo abaixo da barra
                            gapLeft = null;
                            gapRight = null;
                        }
                    }
                }
            }

            const gapW = (gapLeft !== null && gapRight !== null) ? (gapRight - gapLeft) : 0;
            const inTopbar = gapW >= Math.round(200 * sf);
            const maxW = inTopbar
                ? Math.min(Math.round(560 * sf), Math.max(Math.round(200 * sf), Math.floor(gapW - Math.round(12 * sf))))
                : Math.min(Math.round(480 * sf), Math.round(mon.width * 0.45));
            const w = Math.max(Math.round(160 * sf), Math.min(maxW, Math.ceil(natW) + Math.round(8 * sf)));
            const h = inTopbar
                ? Math.max(Math.round(26 * sf), Math.min(Math.round(ph - 4 * sf), Math.max(Math.round(28 * sf), Math.round(natH))))
                : Math.max(Math.round(32 * sf), Math.round(natH));

            this._wrap.set_size(w, h);
            const x = inTopbar
                ? Math.round(gapLeft + (gapW - w) / 2)
                : Math.round(mon.x + (mon.width - w) / 2);
            const y = inTopbar
                ? Math.round(py + (ph - h) / 2)
                : Math.round(mon.y + ph + Math.round(6 * sf));
            this._wrap.set_position(x, y);
            this._blur?.layout(x, y, w, h);
            return GLib.SOURCE_REMOVE;
        });
    }

    _drawBg(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = h / 2;
        cr.newSubPath();
        cr.arc(w - r, r, r, -Math.PI / 2, Math.PI / 2);
        cr.arc(r, r, r, Math.PI / 2, (3 * Math.PI) / 2);
        cr.closePath();
        cr.clip();

        if (this._progress > 0) {
            const hex = this._accent;
            const crR = parseInt(hex.slice(1, 3), 16) / 255;
            const crG = parseInt(hex.slice(3, 5), 16) / 255;
            const crB = parseInt(hex.slice(5, 7), 16) / 255;
            const isPulseBar = this._currentMode === 'download' ||
                (this._currentMode === 'task' && this._activeTask?.indeterminate);
            const fillW = isPulseBar
                ? w * (0.35 + 0.35 * (0.5 + 0.5 * Math.sin(this._phase)))
                : w * this._progress;
            cr.setSourceRGBA(crR, crG, crB, 0.24);
            cr.rectangle(0, 0, fillW, h);
            cr.fill();
        }
        cr.$dispose();
    }

    _drawEq(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const bars = 4;
        const bw = 2.4;
        const gap = (w - bars * bw) / (bars - 1);
        cr.setSourceRGBA(0.75, 0.45, 0.98, 0.95);
        for (let i = 0; i < bars; i++) {
            const amp = 0.25 + 0.72 * (0.5 + 0.5 * Math.sin(this._phase * 1.4 + i * 1.3));
            const bh = Math.max(3, h * amp);
            cr.rectangle(i * (bw + gap), (h - bh) / 2, bw, bh);
        }
        cr.fill();
        cr.$dispose();
    }

    destroy() {
        this._destroyed = true;
        this._tasks.clear();
        this._activeTask = null;
        this._unsubGalaxy?.();
        this._unsubGalaxy = null;
        for (const k of ['_pollId', '_animId', '_flashTimer', '_layoutId']) {
            if (this[k]) {
                GLib.source_remove(this[k]);
                this[k] = 0;
            }
        }
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.panel.disconnectObject(this); } catch (_e) {}
        try { Main.panel._centerBox?.disconnectObject(this); } catch (_e) {}
        try { Main.panel._rightBox?.disconnectObject(this); } catch (_e) {}
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        if (this._wrap) {
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }
}
