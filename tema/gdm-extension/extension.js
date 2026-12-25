// ShellDeck GDM Depth Clock — Extensão exclusiva do modo 'gdm' (tela de login).
// Renderiza o mesmo papel de parede nítido + relógio dinâmico com profundidade (PangoCairo + máscara)
// do Desktop, oculta a barra superior (revelando discretamente ao encostar no topo) e posiciona
// avatar circular + pílula de senha lado a lado abaixo do relógio para uma transição fluida.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';

const DATA_DIR = '/usr/share/shelldeck-gdm';
const CONFIG_PATH = `${DATA_DIR}/config.json`;
const WALLPAPER_PATH = `${DATA_DIR}/wallpaper.png`;
const STATUS_PATH = '/var/cache/shelldeck-gdm/status.json';
const DEC = new TextDecoder();

const DAYS_SHORT_PT = ['Dom.', 'Seg.', 'Ter.', 'Qua.', 'Qui.', 'Sex.', 'Sáb.'];
const MONTHS_SHORT_PT = ['jan.', 'fev.', 'mar.', 'abr.', 'mai.', 'jun.', 'jul.', 'ago.', 'set.', 'out.', 'nov.', 'dez.'];
const DEFAULT_PLACEMENT = {cx: 0.5, topY: 0.14, scale: 1.0, bgLum: 95};

function loadImageContentAsync(path, targetW, targetH, cover, cancellable) {
    return new Promise(resolve => {
        try {
            const f = Gio.File.new_for_path(path);
            f.read_async(GLib.PRIORITY_DEFAULT, cancellable, (file, res) => {
                let stream;
                try {
                    stream = file.read_finish(res);
                } catch (_e) {
                    resolve(null);
                    return;
                }
                GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_obj, r2) => {
                    try { stream.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    if (cancellable?.is_cancelled?.()) {
                        resolve(null);
                        return;
                    }
                    try {
                        let pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r2);
                        const sw = pb.get_width();
                        const sh = pb.get_height();
                        if (cover && targetW > 0 && targetH > 0 && (sw !== targetW || sh !== targetH)) {
                            const scale = Math.max(targetW / sw, targetH / sh);
                            const nw = Math.max(targetW, Math.round(sw * scale));
                            const nh = Math.max(targetH, Math.round(sh * scale));
                            const scaled = pb.scale_simple(nw, nh, GdkPixbuf.InterpType.BILINEAR);
                            if (scaled) {
                                const ox = Math.max(0, Math.floor((nw - targetW) / 2));
                                const oy = Math.max(0, Math.floor((nh - targetH) / 2));
                                pb = scaled.new_subpixbuf(ox, oy, Math.min(targetW, nw - ox), Math.min(targetH, nh - oy));
                            }
                        } else if (!cover && targetW > 0 && targetH > 0 && (sw !== targetW || sh !== targetH)) {
                            const scaled = pb.scale_simple(targetW, targetH, GdkPixbuf.InterpType.BILINEAR);
                            if (scaled) pb = scaled;
                        }
                        const img = new St.ImageContent({
                            preferred_width: pb.get_width(),
                            preferred_height: pb.get_height(),
                        });
                        img.set_bytes(
                            global.stage.context.get_backend().get_cogl_context(),
                            pb.read_pixel_bytes(),
                            pb.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
                            pb.get_width(),
                            pb.get_height(),
                            pb.get_rowstride()
                        );
                        resolve(img);
                    } catch (_e) {
                        resolve(null);
                    }
                });
            });
        } catch (_e) {
            resolve(null);
        }
    });
}

// Mesma fórmula PangoCairo de lib/depthClockCore.js (garante alinhamento 1:1 com o Desktop)
function drawDepthClock(cr, w, h, opts = {}) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const dateStr = `${DAYS_SHORT_PT[now.getDay()]} ${now.getDate()} de ${MONTHS_SHORT_PT[now.getMonth()]}`;

    const stretchPct = Math.max(100, Math.min(240, Number.isFinite(opts.stretchPct) ? opts.stretchPct : 175));
    const stretchY = stretchPct / 100.0;
    const place = opts.placement || DEFAULT_PLACEMENT;
    const rawScale = Number(place.scale);
    const rawTopY = Number(place.topY);
    const rawCx = Number(place.cx);
    const pScale = Math.max(0.68, Math.min(1.18, Number.isFinite(rawScale) ? rawScale : 1.0));
    const baseSize = Math.round(Math.max(88, Math.min(260, h * 0.215 * pScale)));
    const topMargin = Math.round(h * Math.max(0.04, Math.min(0.72, Number.isFinite(rawTopY) ? rawTopY : 0.14)));
    const cx = Math.round(w * Math.max(0.10, Math.min(0.90, Number.isFinite(rawCx) ? rawCx : 0.5)));

    const rawLum = Number(place.bgLum);
    const bgLum = Number.isFinite(rawLum) ? rawLum : 95;
    const brightBg = bgLum >= 162;

    // 1) Data acima das horas
    const dateLayout = PangoCairo.create_layout(cr);
    const dateFontSize = Math.max(15, Math.round(baseSize * 0.165));
    dateLayout.set_font_description(Pango.FontDescription.from_string(`Adwaita Sans SemiBold ${dateFontSize}px`));
    dateLayout.set_text(dateStr, -1);
    const [, dateLog] = dateLayout.get_pixel_extents();
    const dx = Math.round(cx - dateLog.width / 2);
    const dy = topMargin;

    cr.save();
    if (brightBg) {
        cr.setSourceRGBA(1, 1, 1, 0.26);
        cr.moveTo(dx, dy + 1);
        PangoCairo.show_layout(cr, dateLayout);
        cr.setSourceRGBA(0.08, 0.11, 0.16, 0.62);
    } else {
        cr.setSourceRGBA(0, 0, 0, 0.20);
        cr.moveTo(dx, dy + 2);
        PangoCairo.show_layout(cr, dateLayout);
        cr.setSourceRGBA(1, 1, 1, 0.48);
    }
    cr.moveTo(dx, dy);
    PangoCairo.show_layout(cr, dateLayout);
    cr.restore();

    // 2) Relógio gigante estirado verticalmente
    const timeLayout = PangoCairo.create_layout(cr);
    timeLayout.set_font_description(Pango.FontDescription.from_string(`Aptos Narrow, Adwaita Sans Bold ${baseSize}px`));
    timeLayout.set_text(`${hh}:${mm}`, -1);
    const [timeInk, timeLog] = timeLayout.get_pixel_extents();

    const tyBase = dy + dateLog.height + Math.round(baseSize * 0.04);

    cr.save();
    cr.translate(cx, tyBase);
    cr.scale(1.0, stretchY);
    cr.translate(-timeLog.width / 2, -timeInk.y);

    if (brightBg) {
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.moveTo(0, 2 / stretchY);
        PangoCairo.show_layout(cr, timeLayout);

        const grad = new Cairo.LinearGradient(0, timeInk.y, 0, timeInk.y + timeInk.height);
        grad.addColorStopRGBA(0.0, 0.07, 0.10, 0.16, 0.46);
        grad.addColorStopRGBA(0.65, 0.09, 0.13, 0.20, 0.38);
        grad.addColorStopRGBA(1.0, 0.10, 0.14, 0.22, 0.30);
        cr.setSource(grad);
    } else {
        cr.setSourceRGBA(0, 0, 0, 0.06);
        cr.moveTo(0, 3 / stretchY);
        PangoCairo.show_layout(cr, timeLayout);

        const grad = new Cairo.LinearGradient(0, timeInk.y, 0, timeInk.y + timeInk.height);
        grad.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.32);
        grad.addColorStopRGBA(0.65, 0.96, 0.98, 1.0, 0.27);
        grad.addColorStopRGBA(1.0, 0.90, 0.94, 1.0, 0.22);
        cr.setSource(grad);
    }
    cr.moveTo(0, 0);
    PangoCairo.layout_path(cr, timeLayout);
    cr.fill();
    cr.restore();
}

export default class ShellDeckGdmExtension extends Extension {
    enable() {
        // Segurança: nunca executa fora do modo 'gdm'
        if (Main.sessionMode.currentMode !== 'gdm')
            return;

        this._enabled = true;
        this._destroyed = false;
        this._cfg = {stretchPct: 175, placement: DEFAULT_PLACEMENT, masks: {}};
        this._backdrop = null;
        this._clockCanvas = null;
        this._pillsRow = null;
        this._powerBar = null;
        this._tickId = 0;
        this._dialogPollId = 0;
        this._autoSelectId = 0;
        this._revealIdleId = 0;
        this._panelHoverId = 0;
        this._panelKeyId = 0;
        this._panelReveal = false;
        this._autoSelectedOnce = false;
        this._styledDialog = null;
        this._cancellable = new Gio.Cancellable();
        this._bgCanc = null;

        this._hideTopPanel();
        this._loadConfigSync();
        this._rebuildBackdrop();
        this._buildOverlayWidgets();
        this._watchDialog();

        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            if (this._destroyed) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._clockCanvas?.queue_repaint();
            this._refreshStatusPills();
            return GLib.SOURCE_CONTINUE;
        });

        Main.layoutManager.connectObject('monitors-changed', () => {
            if (!this._destroyed) {
                this._rebuildBackdrop();
                this._positionOverlayWidgets();
                this._positionDialog();
            }
        }, this);
    }

    // Oculta a barra superior do GDM (revela ao encostar nos 2 px do topo ou pressionar F10)
    _hideTopPanel() {
        const panelBox = Main.layoutManager.panelBox;
        if (!panelBox)
            return;
        panelBox.visible = false;
        panelBox.connectObject('notify::visible', () => {
            if (!this._destroyed && !this._panelReveal && panelBox.visible)
                panelBox.visible = false;
        }, this);

        this._panelHoverId = global.stage.connect('motion-event', (_s, ev) => {
            if (this._destroyed)
                return Clutter.EVENT_PROPAGATE;
            const [, y] = ev.get_coords();
            const mon = Main.layoutManager.primaryMonitor;
            const topY = mon ? mon.y : 0;
            const ph = Math.max(28, Main.panel?.height || 32);
            if (!this._panelReveal && y <= topY + 2) {
                this._panelReveal = true;
                panelBox.visible = true;
            } else if (this._panelReveal && y > topY + ph + 16 && !Main.panel?.menuManager?.activeMenu) {
                this._panelReveal = false;
                panelBox.visible = false;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // Acessibilidade por teclado: F10 alterna visibilidade da barra superior (energia/acessibilidade/teclado)
        this._panelKeyId = global.stage.connect('captured-event', (_s, ev) => {
            if (this._destroyed || ev.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            if (ev.get_key_symbol() === Clutter.KEY_F10) {
                this._panelReveal = !this._panelReveal;
                panelBox.visible = this._panelReveal;
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _restoreTopPanel() {
        if (this._panelHoverId) {
            try { global.stage.disconnect(this._panelHoverId); } catch (_e) {}
            this._panelHoverId = 0;
        }
        if (this._panelKeyId) {
            try { global.stage.disconnect(this._panelKeyId); } catch (_e) {}
            this._panelKeyId = 0;
        }
        const panelBox = Main.layoutManager.panelBox;
        if (panelBox) {
            try { panelBox.disconnectObject(this); } catch (_e) {}
            this._panelReveal = true;
            panelBox.visible = true;
        }
    }

    // Lê o pequeno config.json (~200 bytes em /usr/share/shelldeck-gdm) no frame 0
    // para desenhar o relógio de profundidade imediatamente, sem piscar a UI antiga antes.
    _loadConfigSync() {
        try {
            const f = Gio.File.new_for_path(CONFIG_PATH);
            if (f.query_exists(null)) {
                const [ok, bytes] = f.load_contents(null);
                if (ok) {
                    const cfg = JSON.parse(DEC.decode(bytes));
                    if (cfg && typeof cfg === 'object') {
                        this._cfg = {
                            stretchPct: Number.isFinite(cfg.stretchPct) ? cfg.stretchPct : 175,
                            placement: cfg.placement && typeof cfg.placement === 'object' ? cfg.placement : DEFAULT_PLACEMENT,
                            masks: cfg.masks && typeof cfg.masks === 'object' ? cfg.masks : {},
                        };
                    }
                }
            }
        } catch (_e) {}
    }

    _destroyBackdrop() {
        try { this._bgCanc?.cancel(); } catch (_e) {}
        this._bgCanc = null;
        this._clockCanvas = null;
        if (this._backdrop) {
            try { this._backdrop.destroy(); } catch (_e) {}
            this._backdrop = null;
        }
    }

    _rebuildBackdrop() {
        this._destroyBackdrop();
        const lockGroup = Main.screenShield?._lockDialogGroup;
        if (!lockGroup)
            return;

        const root = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: global.stage.width,
            height: global.stage.height,
            reactive: false,
            style_class: 'sd-gdm-backdrop',
        });
        lockGroup.insert_child_at_index(root, 0);
        this._backdrop = root;

        const canc = new Gio.Cancellable();
        this._bgCanc = canc;
        const primary = Main.layoutManager.primaryMonitor;
        const hasWall = GLib.file_test(WALLPAPER_PATH, GLib.FileTest.IS_REGULAR);

        for (const mon of Main.layoutManager.monitors) {
            const isPrimary = primary && mon.index === primary.index;

            // Camada 1: Papel de parede nítido (1:1 com o Desktop)
            if (hasWall) {
                const bgActor = new St.Widget({
                    x: mon.x,
                    y: mon.y,
                    width: mon.width,
                    height: mon.height,
                    reactive: false,
                });
                root.add_child(bgActor);
                loadImageContentAsync(WALLPAPER_PATH, mon.width, mon.height, true, canc).then(content => {
                    if (!this._destroyed && !canc.is_cancelled() && content && bgActor.get_stage())
                        bgActor.content = content;
                }).catch(() => {});
            }

            if (!isPrimary)
                continue;

            // Camada 2: Relógio dinâmico em PangoCairo (atrás da máscara de profundidade)
            const clock = new St.DrawingArea({
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                reactive: false,
            });
            clock.connect('repaint', area => {
                const cr = area.get_context();
                try {
                    const [w, h] = area.get_surface_size();
                    drawDepthClock(cr, w, h, {
                        stretchPct: this._cfg.stretchPct,
                        placement: this._cfg.placement,
                    });
                } finally {
                    cr.$dispose();
                }
            });
            root.add_child(clock);
            this._clockCanvas = clock;
            clock.queue_repaint();

            // Camada 3: Máscara de primeiro plano (montanhas/sujeito sobre o relógio)
            const resKey = `${mon.width}x${mon.height}`;
            const maskName = this._cfg.masks[resKey] || this._cfg.masks.default || 'mask.png';
            const safeMask = GLib.path_get_basename(String(maskName || ''));
            const maskPath = safeMask ? `${DATA_DIR}/${safeMask}` : '';
            if (maskPath && GLib.file_test(maskPath, GLib.FileTest.IS_REGULAR)) {
                const maskActor = new St.Widget({
                    x: mon.x,
                    y: mon.y,
                    width: mon.width,
                    height: mon.height,
                    reactive: false,
                });
                root.add_child(maskActor);
                loadImageContentAsync(maskPath, mon.width, mon.height, false, canc).then(content => {
                    if (!this._destroyed && !canc.is_cancelled() && content && maskActor.get_stage())
                        maskActor.content = content;
                }).catch(() => {});
            }
        }
    }

    _destroyOverlayWidgets() {
        if (this._pillsRow) {
            try { this._pillsRow.destroy(); } catch (_e) {}
            this._pillsRow = null;
        }
        if (this._powerBar) {
            try { this._powerBar.destroy(); } catch (_e) {}
            this._powerBar = null;
        }
        this._switchUserBtn = null;
    }

    _buildOverlayWidgets() {
        this._destroyOverlayWidgets();
        const lockGroup = Main.screenShield?._lockDialogGroup;
        if (!lockGroup)
            return;

        // 1) Fila de pílulas Liquid Glass (Clima · E-mails · Agenda · Bateria) acima do dock
        this._pillsRow = new St.BoxLayout({
            style_class: 'sd-gdm-pills-row',
            reactive: false,
            visible: false,
        });
        this._pillsRow.connect('notify::width', () => this._positionOverlayWidgets());
        lockGroup.add_child(this._pillsRow);

        // 2) Cápsula discreta no canto inferior direito (Trocar usuário + Energia)
        const sys = SystemActions.getDefault();
        this._sysActions = sys;
        this._powerBar = new St.BoxLayout({
            style_class: 'sd-gdm-power-pill',
            reactive: true,
        });
        const mkPowerBtn = (iconName, label, cb) => {
            const btn = new St.Button({
                style_class: 'sd-gdm-power-btn',
                reactive: true,
                can_focus: true,
                accessible_name: label,
            });
            btn.set_child(new St.Icon({icon_name: iconName, icon_size: 15}));
            btn.connect('clicked', cb);
            return btn;
        };
        this._switchUserBtn = mkPowerBtn('system-users-symbolic', 'Trocar usuário', () => {
            try {
                const cancelBtn = this._styledDialog?._authPrompt?.cancelButton;
                if (cancelBtn)
                    cancelBtn.emit('clicked', 1);
            } catch (_e) {}
        });
        this._powerBar.add_child(this._switchUserBtn);
        const suspendBtn = mkPowerBtn('weather-clear-night-symbolic', 'Suspender', () => {
            try { sys?.activateSuspend(); } catch (_e) {}
        });
        const restartBtn = mkPowerBtn('system-reboot-symbolic', 'Reiniciar', () => {
            try { sys?.activateRestart(); } catch (_e) {}
        });
        const powerOffBtn = mkPowerBtn('system-shutdown-symbolic', 'Desligar', () => {
            try { sys?.activatePowerOff(); } catch (_e) {}
        });
        this._powerBar.add_child(suspendBtn);
        this._powerBar.add_child(restartBtn);
        this._powerBar.add_child(powerOffBtn);

        const syncPower = () => {
            if (this._destroyed) return;
            suspendBtn.visible = Boolean(sys?.can_suspend);
            restartBtn.visible = Boolean(sys?.can_restart);
            powerOffBtn.visible = Boolean(sys?.can_power_off);
            this._positionOverlayWidgets();
        };
        sys?.connectObject(
            'notify::can-suspend', syncPower,
            'notify::can-restart', syncPower,
            'notify::can-power-off', syncPower,
            this
        );
        syncPower();

        this._powerBar.connect('notify::width', () => this._positionOverlayWidgets());
        this._powerBar.connect('notify::height', () => this._positionOverlayWidgets());
        lockGroup.add_child(this._powerBar);

        this._positionOverlayWidgets();
        this._refreshStatusPills();
    }

    _positionOverlayWidgets() {
        const mon = Main.layoutManager.primaryMonitor;
        const mx = mon ? mon.x : 0;
        const my = mon ? mon.y : 0;
        const mw = mon ? mon.width : global.stage.width;
        const mh = mon ? mon.height : global.stage.height;

        if (this._pillsRow) {
            const pw = this._pillsRow.width || this._pillsRow.get_preferred_width(-1)[1] || 0;
            const ph = this._pillsRow.height || this._pillsRow.get_preferred_height(-1)[1] || 30;
            // Mantém folga fixa (~20 px) acima do topo do dock (~0.81·mh - 46) em qualquer resolução (768p–4K)
            const dockTop = my + Math.round(mh * 0.81) - 46;
            const pillsY = Math.max(my + 40, dockTop - ph - 20);
            this._pillsRow.set_position(
                mx + Math.round((mw - pw) / 2),
                pillsY
            );
        }
        if (this._powerBar) {
            const bw = this._powerBar.width || this._powerBar.get_preferred_width(-1)[1] || 140;
            const bh = this._powerBar.height || this._powerBar.get_preferred_height(-1)[1] || 36;
            this._powerBar.set_position(
                mx + mw - bw - 22,
                my + mh - bh - 20
            );
        }
    }

    _readBatteryAsync() {
        return new Promise(resolve => {
            try {
                Gio.DBus.system.call(
                    'org.freedesktop.UPower',
                    '/org/freedesktop/UPower/devices/DisplayDevice',
                    'org.freedesktop.DBus.Properties',
                    'GetAll',
                    new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']),
                    new GLib.VariantType('(a{sv})'),
                    Gio.DBusCallFlags.NONE,
                    1500,
                    this._cancellable,
                    (conn, res) => {
                        try {
                            const dict = conn.call_finish(res).deep_unpack()[0];
                            const present = Boolean(dict?.IsPresent?.deep_unpack?.());
                            const type = Number(dict?.Type?.deep_unpack?.() ?? 0);
                            const pct = Math.round(Number(dict?.Percentage?.deep_unpack?.() ?? -1));
                            const icon = String(dict?.IconName?.deep_unpack?.() ?? 'battery-good-symbolic');
                            if (present && type === 2 && pct >= 0 && pct <= 100) {
                                resolve({pct, icon});
                                return;
                            }
                        } catch (_e) {}
                        resolve(null);
                    }
                );
            } catch (_e) {
                resolve(null);
            }
        });
    }

    _readStatusJsonAsync() {
        return new Promise(resolve => {
            if (!GLib.file_test(STATUS_PATH, GLib.FileTest.IS_REGULAR)) {
                resolve(null);
                return;
            }
            try {
                const f = Gio.File.new_for_path(STATUS_PATH);
                const info = f.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
                if (info.get_size() > 16384) {
                    resolve(null);
                    return;
                }
                f.load_contents_async(this._cancellable, (file, res) => {
                    try {
                        const [ok, bytes] = file.load_contents_finish(res);
                        if (ok && bytes.length <= 16384) {
                            const parsed = JSON.parse(DEC.decode(bytes));
                            if (parsed && typeof parsed === 'object') {
                                resolve(parsed);
                                return;
                            }
                        }
                    } catch (_e) {}
                    resolve(null);
                });
            } catch (_e) {
                resolve(null);
            }
        });
    }

    async _refreshStatusPills() {
        if (this._destroyed || !this._pillsRow)
            return;
        const [status, bat] = await Promise.all([
            this._readStatusJsonAsync(),
            this._readBatteryAsync(),
        ]);
        if (this._destroyed || !this._pillsRow)
            return;

        this._pillsRow.destroy_all_children();
        const now = Date.now();
        const addPill = (iconName, text) => {
            const pill = new St.BoxLayout({style_class: 'sd-gdm-pill', y_align: Clutter.ActorAlign.CENTER});
            pill.add_child(new St.Icon({icon_name: iconName, icon_size: 14, style_class: 'sd-gdm-pill-icon'}));
            pill.add_child(new St.Label({text, style_class: 'sd-gdm-pill-label', y_align: Clutter.ActorAlign.CENTER}));
            this._pillsRow.add_child(pill);
        };

        // 1) Clima (cache < 12h)
        const w = status?.weather;
        if (w && Number.isFinite(w.temp) && (now - (w.ts || 0)) < 12 * 3600_000) {
            const desc = w.desc ? ` · ${String(w.desc).slice(0, 22)}` : '';
            addPill(String(w.icon || 'weather-few-clouds-symbolic'), `${Math.round(w.temp)}°C${desc}`);
        }

        // 2) E-mails não lidos (somente contagem privada, cache < 24h)
        const m = status?.unreadMail;
        if (m && Number.isFinite(m.count) && m.count > 0 && (now - (m.ts || 0)) < 24 * 3600_000) {
            addPill('mail-unread-symbolic', `${m.count} ${m.count === 1 ? 'e-mail' : 'e-mails'}`);
        }

        // 3) Próximo compromisso da agenda (somente horário por privacidade na tela de login)
        const ev = status?.nextEvent;
        if (ev && ev.time && (!ev.endTs || ev.endTs > now) && (now - (ev.ts || 0)) < 24 * 3600_000) {
            addPill('x-office-calendar-symbolic', String(ev.time).slice(0, 8));
        }

        // 4) Bateria ao vivo via UPower
        if (bat) {
            addPill(bat.icon, `${bat.pct}%`);
        }

        this._syncPillsVisibility();
        this._positionOverlayWidgets();
    }

    _syncPillsVisibility() {
        const selVisible = Boolean(
            this._styledDialog?._userSelectionBox?.visible &&
            !this._styledDialog?._authPrompt?.visible
        );
        if (this._pillsRow)
            this._pillsRow.visible = !selVisible && this._pillsRow.get_n_children() > 0;
        if (this._switchUserBtn)
            this._switchUserBtn.visible = !selVisible;
    }

    _watchDialog() {
        const tryHook = () => {
            if (this._destroyed) return false;
            const dlg = Main.screenShield?._dialog;
            if (dlg) {
                this._hookDialog(dlg);
                return true;
            }
            return false;
        };
        if (tryHook())
            return;

        // Reage imediatamente no mesmo frame em que o LoginDialog entra no lockDialogGroup
        const lockGroup = Main.screenShield?._lockDialogGroup;
        if (lockGroup) {
            lockGroup.connectObject('child-added', () => {
                if (!this._destroyed)
                    tryHook();
            }, this);
        }

        let tries = 0;
        this._dialogPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            tries++;
            if (this._destroyed || tryHook() || tries >= 250) {
                this._dialogPollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _hookDialog(dialog) {
        if (this._styledDialog === dialog)
            return;
        this._styledDialog = dialog;

        try {
            dialog.add_style_class_name('sd-gdm-seamless');
            Main.screenShield?._lockDialogGroup?.add_style_class_name('sd-gdm-seamless-group');
            if (this._backdrop && this._backdrop.get_parent() === Main.screenShield?._lockDialogGroup)
                Main.screenShield._lockDialogGroup.set_child_at_index(this._backdrop, 0);
            if (dialog._logoBin)
                dialog._logoBin.visible = false;

            const ap = dialog._authPrompt;
            if (ap) {
                ap.add_style_class_name('sd-gdm-prompt-row');
                ap.orientation = Clutter.Orientation.HORIZONTAL;
                ap.y_align = Clutter.ActorAlign.START;

                const tuneUserWell = () => {
                    try {
                        const uw = ap._userWell?.get_child?.();
                        if (!uw) return;
                        uw.y_align = Clutter.ActorAlign.START;
                        if (uw._label)
                            uw._label.visible = false;
                        if (uw._avatar) {
                            uw._avatar.y_align = Clutter.ActorAlign.START;
                            uw._avatar.add_style_class_name('sd-gdm-avatar');
                        }
                    } catch (_e) {}
                };
                if (ap._userWell) {
                    ap._userWell.x_expand = false;
                    ap._userWell.y_align = Clutter.ActorAlign.START;
                    ap._userWell.connectObject('notify::child', tuneUserWell, this);
                    tuneUserWell();
                }
                if (ap._inputWell) {
                    ap._inputWell.y_align = Clutter.ActorAlign.START;
                }
                if (ap.cancelButton) {
                    ap.cancelButton.opacity = 0;
                    ap.cancelButton.reactive = false;
                }
                // Colapsa apenas _message quando vazio (o próprio Shell já anima _capsLockWarningLabel para altura 0)
                const msg = ap._message;
                if (msg) {
                    const syncMsgVis = () => {
                        try {
                            msg.visible = Boolean(msg.text && msg.text.trim().length > 0 && msg.opacity > 0);
                        } catch (_e) {}
                    };
                    msg.connectObject(
                        'notify::text', syncMsgVis,
                        'notify::opacity', syncMsgVis,
                        this
                    );
                    syncMsgVis();
                }
            }

            // Se houver EXATAMENTE 1 usuário após o carregamento da lista, abre direto no Avatar + Senha
            // mantendo a caixa de seleção oculta (opacity = 0) durante a checagem para evitar piscar a UI antiga.
            const ul = dialog._userList;
            if (ul) {
                const revealSelection = () => {
                    if (dialog._userSelectionBox)
                        dialog._userSelectionBox.opacity = 255;
                };

                const scheduleAutoSelect = () => {
                    if (this._destroyed || this._autoSelectedOnce) {
                        revealSelection();
                        return;
                    }
                    if (this._autoSelectId) {
                        GLib.source_remove(this._autoSelectId);
                        this._autoSelectId = 0;
                    }
                    let tries = 0;
                    this._autoSelectId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
                        tries++;
                        if (this._destroyed || this._autoSelectedOnce) {
                            this._autoSelectId = 0;
                            revealSelection();
                            return GLib.SOURCE_REMOVE;
                        }
                        if (!dialog._userListLoaded) {
                            if (tries < 120)
                                return GLib.SOURCE_CONTINUE;
                            this._autoSelectId = 0;
                            revealSelection();
                            return GLib.SOURCE_REMOVE;
                        }
                        this._autoSelectId = 0;
                        const count = ul.numItems?.() ?? 0;
                        if (count !== 1) {
                            // 2+ usuários (ou lista vazia): nunca faz auto-seleção e mostra a lista normalmente
                            this._autoSelectedOnce = true;
                            revealSelection();
                        } else if (dialog._userSelectionBox?.visible && !dialog._authPrompt?.visible) {
                            const first = ul._items?.values?.().next?.().value;
                            if (first) {
                                this._autoSelectedOnce = true;
                                try { ul.emit('activate', first); } catch (_e) {}
                                // Restaura opacidade após trocar para o prompt de senha (caso o usuário clique em Voltar)
                                if (this._revealIdleId) {
                                    GLib.source_remove(this._revealIdleId);
                                    this._revealIdleId = 0;
                                }
                                this._revealIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                                    this._revealIdleId = 0;
                                    if (!this._destroyed)
                                        revealSelection();
                                    return GLib.SOURCE_REMOVE;
                                });
                            } else {
                                revealSelection();
                            }
                        } else {
                            revealSelection();
                        }
                        return GLib.SOURCE_REMOVE;
                    });
                };
                ul.connectObject('item-added', scheduleAutoSelect, this);
                dialog._userSelectionBox?.connectObject('notify::visible', () => {
                    this._syncPillsVisibility();
                    scheduleAutoSelect();
                }, this);
                dialog._authPrompt?.connectObject('notify::visible', () => {
                    this._syncPillsVisibility();
                }, this);
                if (!this._autoSelectedOnce && dialog._userSelectionBox)
                    dialog._userSelectionBox.opacity = 0;
                this._syncPillsVisibility();
                scheduleAutoSelect();
            }

            this._positionDialog();
        } catch (e) {
            console.error(`[shelldeck-gdm] hookDialog: ${e.message}`);
        }
    }

    _positionDialog() {
        const dialog = this._styledDialog;
        if (!dialog)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const h = mon ? mon.height : global.stage.height;
        // Posiciona avatar + campo de senha no quarto inferior (~80% da altura), logo abaixo das pílulas
        const offsetY = Math.round(h * 0.31);
        try {
            if (dialog._authPrompt)
                dialog._authPrompt.translation_y = offsetY;
            if (dialog._userSelectionBox)
                dialog._userSelectionBox.translation_y = Math.round(h * 0.18);
        } catch (_e) {}
    }

    disable() {
        if (!this._enabled)
            return;
        this._enabled = false;
        this._destroyed = true;
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;

        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._dialogPollId) {
            GLib.source_remove(this._dialogPollId);
            this._dialogPollId = 0;
        }
        if (this._autoSelectId) {
            GLib.source_remove(this._autoSelectId);
            this._autoSelectId = 0;
        }
        if (this._revealIdleId) {
            GLib.source_remove(this._revealIdleId);
            this._revealIdleId = 0;
        }

        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.screenShield?._lockDialogGroup?.disconnectObject(this); } catch (_e) {}
        try { this._sysActions?.disconnectObject(this); } catch (_e) {}
        this._sysActions = null;
        this._restoreTopPanel();
        this._destroyOverlayWidgets();
        this._destroyBackdrop();

        const dialog = this._styledDialog;
        this._styledDialog = null;
        if (dialog) {
            try {
                dialog.remove_style_class_name('sd-gdm-seamless');
                Main.screenShield?._lockDialogGroup?.remove_style_class_name('sd-gdm-seamless-group');
                if (dialog._logoBin)
                    dialog._logoBin.visible = true;
                if (dialog._authPrompt) {
                    dialog._authPrompt.disconnectObject(this);
                    dialog._authPrompt.remove_style_class_name('sd-gdm-prompt-row');
                    dialog._authPrompt.orientation = Clutter.Orientation.VERTICAL;
                    dialog._authPrompt.translation_y = 0;
                    dialog._authPrompt._userWell?.disconnectObject(this);
                    if (dialog._authPrompt._userWell)
                        dialog._authPrompt._userWell.x_expand = true;
                    if (dialog._authPrompt.cancelButton) {
                        dialog._authPrompt.cancelButton.opacity = 255;
                        dialog._authPrompt.cancelButton.reactive = true;
                    }
                    if (dialog._authPrompt._message) {
                        try { dialog._authPrompt._message.disconnectObject(this); } catch (_e) {}
                        dialog._authPrompt._message.visible = true;
                    }
                }
                if (dialog._userSelectionBox) {
                    dialog._userSelectionBox.opacity = 255;
                    dialog._userSelectionBox.translation_y = 0;
                    dialog._userSelectionBox.disconnectObject(this);
                }
                dialog._userList?.disconnectObject(this);
            } catch (_e) {}
        }
    }
}
