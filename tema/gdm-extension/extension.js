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
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as UserWidget from 'resource:///org/gnome/shell/ui/userWidget.js';

const DATA_DIR = '/usr/share/shelldeck-gdm';
const CONFIG_PATH = `${DATA_DIR}/config.json`;
const WALLPAPER_PATH = `${DATA_DIR}/wallpaper.png`;
const STATUS_PATH = '/var/cache/shelldeck-gdm/status.json';
const DEC = new TextDecoder();
const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const FULLNAME_FORBIDDEN_RE = /[:,=\r\n\x00-\x1f]/;
const RESERVED_USERNAMES = new Set([
    'root', 'gdm', 'nobody', 'daemon', 'bin', 'sys', 'sync', 'games',
    'man', 'lp', 'mail', 'news', 'uucp', 'proxy', 'www-data', 'backup',
    'list', 'irc', 'gnats', 'systemd-network', 'systemd-resolve', 'dbus',
]);

function hashPasswordAsync(password, cancellable) {
    return new Promise((resolve, reject) => {
        try {
            const proc = new Gio.Subprocess({
                argv: ['/usr/bin/openssl', 'passwd', '-6', '-stdin'],
                flags: Gio.SubprocessFlags.STDIN_PIPE |
                    Gio.SubprocessFlags.STDOUT_PIPE |
                    Gio.SubprocessFlags.STDERR_PIPE,
            });
            proc.init(cancellable);
            proc.communicate_utf8_async(`${password}\n`, cancellable, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        reject(new Error((stderr || '').trim() || 'openssl failed'));
                        return;
                    }
                    const hash = (stdout || '').trim();
                    if (!hash.startsWith('$6$')) {
                        reject(new Error('invalid password hash'));
                        return;
                    }
                    resolve(hash);
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

function sanitizeUsername(name) {
    return String(name || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '')
        .replace(/^[^a-z_]+/, '')
        .slice(0, 32);
}

function dbusCallAsync(bus, dest, path, iface, method, params, replyType, flags, timeoutMs, cancellable) {
    return new Promise((resolve, reject) => {
        try {
            bus.call(
                dest, path, iface, method, params, replyType,
                flags, timeoutMs, cancellable,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        } catch (e) {
            reject(e);
        }
    });
}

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

function paintMiniWeatherIcon(cr, w, h, iconName, phase) {
    const s = Math.min(w, h);
    const cx = w / 2;
    const cy = h / 2;
    const ico = String(iconName || '');
    const isNight = /night/i.test(ico);
    const isRain = /rain|shower/i.test(ico);
    const isStorm = /storm|thunder/i.test(ico);
    const isCloud = /cloud|overcast|fog/i.test(ico);

    cr.save();
    if (!isCloud && !isRain && !isStorm) {
        if (isNight) {
            // Lua crescente + estrelinha piscando suavemente
            cr.setSourceRGBA(0.92, 0.95, 1.0, 0.95);
            cr.arc(cx - s * 0.06, cy, s * 0.34, 0.35 * Math.PI, 1.65 * Math.PI);
            cr.arcNegative(cx + s * 0.08, cy - s * 0.04, s * 0.28, 1.55 * Math.PI, 0.45 * Math.PI);
            cr.closePath();
            cr.fill();
            const tw = 0.55 + 0.45 * Math.sin(phase * 1.4);
            cr.setSourceRGBA(1.0, 0.84, 0.04, tw);
            cr.arc(cx + s * 0.28, cy - s * 0.24, s * 0.09, 0, Math.PI * 2);
            cr.fill();
        } else {
            // Sol dourado com raios girando suavemente
            cr.setSourceRGBA(1.0, 0.72, 0.05, 0.90);
            cr.setLineWidth(Math.max(1.2, s * 0.09));
            cr.setLineCap(Cairo.LineCap.ROUND);
            for (let i = 0; i < 8; i++) {
                const a = phase * 0.45 + (i * Math.PI) / 4;
                cr.moveTo(cx + Math.cos(a) * s * 0.30, cy + Math.sin(a) * s * 0.30);
                cr.lineTo(cx + Math.cos(a) * s * 0.44, cy + Math.sin(a) * s * 0.44);
            }
            cr.stroke();
            cr.setSourceRGBA(1.0, 0.84, 0.04, 1.0);
            cr.arc(cx, cy, s * 0.23, 0, Math.PI * 2);
            cr.fill();
        }
    } else {
        // Sol/Lua espiando atrás da nuvem (quando parcialmente nublado)
        if (/few|scattered/i.test(ico) && !isRain && !isStorm) {
            if (isNight)
                cr.setSourceRGBA(0.88, 0.93, 1.0, 0.88);
            else
                cr.setSourceRGBA(1.0, 0.84, 0.04, 0.96);
            cr.arc(cx + s * 0.16, cy - s * 0.16, s * 0.21, 0, Math.PI * 2);
            cr.fill();
        }
        // Nuvem flutuando suavemente
        const bob = Math.sin(phase * 1.1) * s * 0.04;
        const ny = cy + s * 0.06 + bob;
        if (isStorm)
            cr.setSourceRGBA(0.70, 0.78, 0.90, 0.96);
        else if (isRain)
            cr.setSourceRGBA(0.82, 0.90, 0.98, 0.96);
        else
            cr.setSourceRGBA(0.95, 0.97, 1.0, 0.96);
        cr.arc(cx - s * 0.16, ny, s * 0.18, 0, Math.PI * 2);
        cr.arc(cx + s * 0.04, ny - s * 0.09, s * 0.22, 0, Math.PI * 2);
        cr.arc(cx + s * 0.22, ny + s * 0.02, s * 0.15, 0, Math.PI * 2);
        cr.fill();
        cr.rectangle(cx - s * 0.18, ny, s * 0.40, s * 0.17);
        cr.fill();

        if (isRain || isStorm) {
            // Gotinhas caindo animadas
            cr.setSourceRGBA(0.39, 0.82, 1.0, 0.95);
            cr.setLineWidth(Math.max(1.1, s * 0.08));
            cr.setLineCap(Cairo.LineCap.ROUND);
            for (let i = 0; i < 3; i++) {
                const t = ((phase * 0.65) + i * 0.33) % 1.0;
                const dx = cx - s * 0.18 + i * s * 0.18;
                const dy = ny + s * 0.16 + t * s * 0.20;
                cr.moveTo(dx, dy);
                cr.lineTo(dx - s * 0.04, dy + s * 0.10);
            }
            cr.stroke();
        }
        if (isStorm && Math.sin(phase * 2.2) > 0.45) {
            cr.setSourceRGBA(1.0, 0.84, 0.04, 1.0);
            cr.setLineWidth(Math.max(1.2, s * 0.09));
            cr.moveTo(cx + s * 0.04, ny + s * 0.12);
            cr.lineTo(cx - s * 0.04, ny + s * 0.26);
            cr.lineTo(cx + s * 0.05, ny + s * 0.26);
            cr.lineTo(cx - s * 0.02, ny + s * 0.40);
            cr.stroke();
        }
    }
    cr.restore();
}

function greetingForNow(now) {
    const h = now.getHours();
    if (h >= 5 && h < 12) return 'Bom dia';
    if (h >= 12 && h < 18) return 'Boa tarde';
    return 'Boa noite';
}

// Mesma fórmula PangoCairo de lib/depthClockCore.js (garante alinhamento 1:1 com o Desktop)
function drawDepthClock(cr, w, h, opts = {}) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const rawDate = `${DAYS_SHORT_PT[now.getDay()]} ${now.getDate()} de ${MONTHS_SHORT_PT[now.getMonth()]}`;
    const dateStr = opts.showGreeting !== false ? `${greetingForNow(now)} · ${rawDate}` : rawDate;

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
        this._userPicker = null;
        this._powerBar = null;
        this._createUserMode = false;
        this._createBusy = false;
        this._lastUserName = null;
        this._pickerFirstFocus = null;
        this._gdmPrefs = {
            weather: true, mail: true, agenda: true, battery: true,
            galaxy: true, updates: true, network: true, greeting: true, idleClean: true,
        };
        this._idleHidden = false;
        this._idleTimerId = 0;
        this._powerConfirmId = 0;
        this._powerConfirmAction = null;
        this._avatarErrTimerId = 0;
        this._avatarActor = null;
        this._keymap = null;
        this._pillAnimId = 0;
        this._pillAnimPhase = 0;
        this._weatherAnimArea = null;
        this._tickId = 0;
        this._dialogPollId = 0;
        this._autoSelectId = 0;
        this._revealIdleId = 0;
        this._focusIdleId = 0;
        this._rebuildPickerIdleId = 0;
        this._beforeRedrawId = 0;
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

    // Oculta completamente a barra superior e seus ícones na tela de login do GDM
    _hideTopPanel() {
        const panelBox = Main.layoutManager.panelBox;
        if (!panelBox)
            return;
        this._panelReveal = false;
        panelBox.visible = false;
        panelBox.opacity = 0;
        panelBox.reactive = false;
        panelBox.connectObject('notify::visible', () => {
            if (!this._destroyed && !this._panelReveal && panelBox.visible)
                panelBox.visible = false;
        }, this);

        // Movimento do mouse apenas acorda o Modo Descanso (não revela mais a topbar)
        this._panelHoverId = global.stage.connect('motion-event', () => {
            if (!this._destroyed)
                this._noteUserActivity();
            return Clutter.EVENT_PROPAGATE;
        });

        // Teclado: Esc fecha o seletor Liquid Glass; qualquer tecla/clique acorda o Modo Descanso
        this._panelKeyId = global.stage.connect('captured-event', (_s, ev) => {
            if (this._destroyed)
                return Clutter.EVENT_PROPAGATE;
            const et = ev.type();
            if (et === Clutter.EventType.KEY_PRESS || et === Clutter.EventType.BUTTON_PRESS)
                this._noteUserActivity();
            if (et !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const sym = ev.get_key_symbol();
            if (sym === Clutter.KEY_Escape && this._userPicker?.visible) {
                if (this._createBusy)
                    return Clutter.EVENT_STOP;
                if (this._createUserMode) {
                    this._createUserMode = false;
                    this._rebuildUserPicker();
                    return Clutter.EVENT_STOP;
                }
                if (this._returnToLastUser())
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
            panelBox.opacity = 255;
            panelBox.reactive = true;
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
                        showGreeting: this._gdmPrefs.greeting !== false,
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
        this._stopPillAnim();
        this._weatherAnimArea = null;
        if (this._pillsRow) {
            try { this._pillsRow.destroy(); } catch (_e) {}
            this._pillsRow = null;
        }
        if (this._userPicker) {
            try { this._userPicker.destroy(); } catch (_e) {}
            this._userPicker = null;
        }
        if (this._powerBar) {
            try { this._powerBar.destroy(); } catch (_e) {}
            this._powerBar = null;
        }
        this._switchUserBtn = null;
        this._pickerFirstFocus = null;
        this._createUserMode = false;
        this._createBusy = false;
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
        this._pillsRow.connect('notify::height', () => this._positionOverlayWidgets());
        lockGroup.add_child(this._pillsRow);

        // 2) Seletor de usuários + criador de usuário no tema Liquid Glass atual
        this._userPicker = new St.BoxLayout({
            style_class: 'sd-gdm-user-picker',
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            reactive: true,
            visible: false,
        });
        this._userPicker.connect('notify::width', () => this._positionOverlayWidgets());
        this._userPicker.connect('notify::height', () => this._positionOverlayWidgets());
        this._userPicker.connect('key-press-event', (_actor, ev) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                if (this._createBusy)
                    return Clutter.EVENT_STOP;
                if (this._createUserMode) {
                    this._createUserMode = false;
                    this._rebuildUserPicker();
                    return Clutter.EVENT_STOP;
                }
                if (this._returnToLastUser())
                    return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        lockGroup.add_child(this._userPicker);

        // 3) Cápsula discreta no canto inferior direito (Trocar usuário + Energia)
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
            this._toggleUserPicker();
        });
        this._powerBar.add_child(this._switchUserBtn);
        const suspendBtn = mkPowerBtn('weather-clear-night-symbolic', 'Suspender', () => {
            this._resetPowerConfirm();
            try { sys?.activateSuspend(); } catch (_e) {}
        });

        // Confirmação em 2 cliques para Reiniciar e Desligar (evita clique acidental na tela de login)
        const mkConfirmPowerBtn = (actionKey, iconName, label, confirmText, execFn) => {
            const btn = new St.Button({
                style_class: 'sd-gdm-power-btn',
                reactive: true,
                can_focus: true,
                accessible_name: label,
            });
            const box = new St.BoxLayout({style_class: 'sd-gdm-power-btn-box', y_align: Clutter.ActorAlign.CENTER});
            const ico = new St.Icon({icon_name: iconName, icon_size: 15});
            const txt = new St.Label({text: confirmText, style_class: 'sd-gdm-power-confirm-lbl', y_align: Clutter.ActorAlign.CENTER, visible: false});
            box.add_child(ico);
            box.add_child(txt);
            btn.set_child(box);
            btn._confirmLabel = txt;
            btn._actionKey = actionKey;
            btn.connect('clicked', () => {
                if (this._powerConfirmAction === actionKey) {
                    this._resetPowerConfirm();
                    try { execFn(); } catch (_e) {}
                    return;
                }
                this._armPowerConfirm(actionKey, btn);
            });
            return btn;
        };

        const restartBtn = mkConfirmPowerBtn('restart', 'system-reboot-symbolic', 'Reiniciar', 'Confirmar?', () => sys?.activateRestart());
        const powerOffBtn = mkConfirmPowerBtn('poweroff', 'system-shutdown-symbolic', 'Desligar', 'Confirmar?', () => sys?.activatePowerOff());
        this._confirmPowerBtns = [restartBtn, powerOffBtn];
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

        // Escuta estado de Caps Lock em tempo real para exibir pílula discreta (API GNOME 51)
        try {
            const seat = global.stage?.get_context?.()?.get_backend?.()?.get_default_seat?.();
            this._keymap = seat?.get_keymap?.() ?? null;
            this._keymap?.connectObject('state-changed', () => {
                if (!this._destroyed)
                    this._refreshStatusPills();
            }, this);
        } catch (_e) {}

        // Entrada cinematográfica suave
        this._powerBar.opacity = 0;
        this._powerBar.ease({opacity: 255, duration: 280, mode: Clutter.AnimationMode.EASE_OUT_QUAD});

        this._positionOverlayWidgets();
        this._refreshStatusPills();
        this._resetIdleTimer();
    }

    _armPowerConfirm(actionKey, activeBtn) {
        this._resetPowerConfirm();
        this._powerConfirmAction = actionKey;
        if (activeBtn) {
            activeBtn.add_style_class_name('sd-gdm-power-btn-confirm');
            if (activeBtn._confirmLabel)
                activeBtn._confirmLabel.visible = true;
        }
        this._powerConfirmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._powerConfirmId = 0;
            this._resetPowerConfirm();
            return GLib.SOURCE_REMOVE;
        });
        this._positionOverlayWidgets();
    }

    _resetPowerConfirm() {
        if (this._powerConfirmId) {
            GLib.source_remove(this._powerConfirmId);
            this._powerConfirmId = 0;
        }
        this._powerConfirmAction = null;
        for (const b of this._confirmPowerBtns || []) {
            try {
                b.remove_style_class_name('sd-gdm-power-btn-confirm');
                if (b._confirmLabel)
                    b._confirmLabel.visible = false;
            } catch (_e) {}
        }
    }

    // Modo Descanso (Idle Clean): oculta suavemente pílulas e senha após 25 s sem atividade
    _noteUserActivity() {
        if (this._destroyed)
            return;
        if (this._idleHidden) {
            this._idleHidden = false;
            this._setIdleFade(false);
        }
        this._resetIdleTimer();
    }

    _resetIdleTimer() {
        if (this._idleTimerId) {
            GLib.source_remove(this._idleTimerId);
            this._idleTimerId = 0;
        }
        if (this._destroyed || this._gdmPrefs.idleClean === false)
            return;
        this._idleTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 25, () => {
            this._idleTimerId = 0;
            if (this._destroyed || this._gdmPrefs.idleClean === false)
                return GLib.SOURCE_REMOVE;
            const ap = this._styledDialog?._authPrompt;
            const hasTyped = Boolean(ap?._entry?.get_text?.()?.length);
            if (!this._userPicker?.visible && !this._createUserMode && !hasTyped && ap?.visible) {
                this._idleHidden = true;
                this._setIdleFade(true);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _startPillAnim() {
        if (this._destroyed || this._pillAnimId || !this._weatherAnimArea)
            return;
        this._pillAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 60, () => {
            if (this._destroyed || !this._weatherAnimArea || !this._weatherAnimArea.get_stage()) {
                this._pillAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (this._pillsRow?.visible && !this._idleHidden) {
                this._pillAnimPhase = (this._pillAnimPhase + 0.11) % (Math.PI * 200);
                this._weatherAnimArea.queue_repaint();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPillAnim() {
        if (this._pillAnimId) {
            GLib.source_remove(this._pillAnimId);
            this._pillAnimId = 0;
        }
    }

    _setIdleFade(hidden) {
        if (hidden)
            this._stopPillAnim();
        else
            this._startPillAnim();
        const targetOp = hidden ? 0 : 255;
        const dur = hidden ? 420 : 180;
        const ap = this._styledDialog?._authPrompt;
        if (this._powerBar)
            this._powerBar.reactive = !hidden;
        for (const actor of [this._pillsRow, this._powerBar, ap]) {
            if (!actor || (hidden && !actor.visible))
                continue;
            try {
                actor.remove_transition('opacity');
                actor.ease({opacity: targetOp, duration: dur, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            } catch (_e) {}
        }
    }

    _getPromptLayoutMetrics() {
        const mon = Main.layoutManager.primaryMonitor;
        const mx = mon ? mon.x : 0;
        const my = mon ? mon.y : 0;
        const mw = mon ? mon.width : global.stage.width;
        const mh = mon ? mon.height : global.stage.height;
        const bottomMargin = Math.max(36, Math.round(mh * 0.044));
        const avatarH = 58;
        const promptTopRel = mh - bottomMargin - avatarH;
        return {mx, my, mw, mh, bottomMargin, avatarH, promptTopRel};
    }

    _positionOverlayWidgets() {
        const {mx, my, mw, mh, bottomMargin, promptTopRel} = this._getPromptLayoutMetrics();
        let dockTop = my + promptTopRel;

        if (this._userPicker) {
            const uw = this._userPicker.width || this._userPicker.get_preferred_width(-1)[1] || 0;
            const uh = this._userPicker.height || this._userPicker.get_preferred_height(-1)[1] || 96;
            const pickerY = Math.max(my + 60, my + mh - bottomMargin - uh);
            this._userPicker.set_position(
                mx + Math.round((mw - uw) / 2),
                pickerY
            );
            if (this._userPicker.visible)
                dockTop = pickerY;
        }
        if (this._pillsRow) {
            const pw = this._pillsRow.width || this._pillsRow.get_preferred_width(-1)[1] || 0;
            const ph = this._pillsRow.height || this._pillsRow.get_preferred_height(-1)[1] || 30;
            const pillsY = Math.max(my + 40, dockTop - ph - 14);
            this._pillsRow.set_position(
                mx + Math.round((mw - pw) / 2),
                pillsY
            );
        }
        if (this._powerBar) {
            const bh = this._powerBar.height || this._powerBar.get_preferred_height(-1)[1] || 36;
            // Fica no canto inferior esquerdo para não sobrepor o _bottomButtonGroup nativo (sessão/a11y) no canto inferior direito
            this._powerBar.set_position(
                mx + 22,
                my + mh - bh - 20
            );
        }
    }

    _returnToLastUser() {
        const ul = this._styledDialog?._userList;
        if (!ul?._items)
            return false;
        let target = null;
        if (this._lastUserName) {
            for (const item of ul._items.values()) {
                if (item?.user?.get_user_name?.() === this._lastUserName) {
                    target = item;
                    break;
                }
            }
        }
        if (!target)
            target = ul._items.values().next().value || null;
        if (!target)
            return false;
        try {
            ul.emit('activate', target);
            return true;
        } catch (_e) {
            return false;
        }
    }

    _toggleUserPicker() {
        const dialog = this._styledDialog;
        if (!dialog)
            return;
        if (this._userPicker?.visible) {
            if (this._createUserMode) {
                this._createUserMode = false;
                this._rebuildUserPicker();
                return;
            }
            this._returnToLastUser();
            return;
        }
        if (dialog._userName)
            this._lastUserName = dialog._userName;
        this._createUserMode = false;
        try {
            const cancelBtn = dialog._authPrompt?.cancelButton;
            if (cancelBtn)
                cancelBtn.emit('clicked', 1);
            else if (typeof dialog._showUserList === 'function')
                dialog._showUserList();
        } catch (_e) {}
    }

    _focusPickerSoon() {
        if (this._focusIdleId) {
            GLib.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        if (this._rebuildPickerIdleId) {
            GLib.source_remove(this._rebuildPickerIdleId);
            this._rebuildPickerIdleId = 0;
        }
        if (this._beforeRedrawId) {
            try { global.compositor?.get_laters?.()?.remove(this._beforeRedrawId); } catch (_e) {}
            this._beforeRedrawId = 0;
        }
        this._clearPromptRevealTimers();
        this._promptPositioned = false;
        if (this._idleTimerId) {
            GLib.source_remove(this._idleTimerId);
            this._idleTimerId = 0;
        }
        if (this._avatarErrTimerId) {
            GLib.source_remove(this._avatarErrTimerId);
            this._avatarErrTimerId = 0;
        }
        this._resetPowerConfirm();
        try { this._keymap?.disconnectObject(this); } catch (_e) {}
        this._keymap = null;
        this._avatarActor = null;
        this._focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusIdleId = 0;
            const target = this._pickerFirstFocus;
            if (!this._destroyed && this._userPicker?.visible && target && target.get_stage()) {
                try { target.grab_key_focus(); } catch (_e) {}
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuildUserPicker() {
        if (this._destroyed || !this._userPicker)
            return;
        this._pickerFirstFocus = null;
        this._userPicker.destroy_all_children();

        if (this._createUserMode) {
            this._buildCreateUserForm();
            this._syncPillsVisibility();
            this._positionOverlayWidgets();
            return;
        }

        const dialog = this._styledDialog;
        const ul = dialog?._userList;
        const row = new St.BoxLayout({
            style_class: 'sd-gdm-user-cards-row',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._userPicker.add_child(row);

        let firstBtn = null;
        if (ul?._items) {
            for (const item of ul._items.values()) {
                const user = item?.user;
                if (!user)
                    continue;
                const uname = user.get_user_name?.() || '';
                const displayName = user.get_real_name?.() || uname || 'Usuário';
                const card = new St.Button({
                    style_class: 'sd-gdm-user-card',
                    reactive: true,
                    can_focus: true,
                    accessible_name: displayName,
                });
                if (user.is_logged_in?.())
                    card.add_style_pseudo_class('logged-in');
                const box = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    x_align: Clutter.ActorAlign.CENTER,
                    style_class: 'sd-gdm-user-card-inner',
                });
                const avatar = new UserWidget.Avatar(user, {
                    styleClass: 'user-icon sd-gdm-avatar',
                    iconSize: 58,
                });
                avatar.x_align = Clutter.ActorAlign.CENTER;
                avatar.update();
                box.add_child(avatar);
                box.add_child(new St.Label({
                    text: displayName,
                    style_class: 'sd-gdm-user-card-name',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                card.set_child(box);
                card.connect('clicked', () => {
                    this._lastUserName = uname;
                    try { ul.emit('activate', item); } catch (_e) {}
                });
                row.add_child(card);
                if (!firstBtn)
                    firstBtn = card;
            }
        }

        // Botão "+ Novo usuário" no mesmo estilo Liquid Glass
        const addCard = new St.Button({
            style_class: 'sd-gdm-user-card sd-gdm-user-card-action',
            reactive: true,
            can_focus: true,
            accessible_name: 'Novo usuário',
        });
        const addBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-gdm-user-card-inner',
        });
        const addCircle = new St.Bin({
            style_class: 'sd-gdm-action-avatar',
            x_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 22}),
        });
        addBox.add_child(addCircle);
        addBox.add_child(new St.Label({
            text: 'Novo usuário',
            style_class: 'sd-gdm-user-card-name',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        addCard.set_child(addBox);
        addCard.connect('clicked', () => {
            this._createUserMode = true;
            this._rebuildUserPicker();
        });
        row.add_child(addCard);

        // Botão "Outro usuário" (login manual de conta não listada / domínio)
        if (dialog?._notListedButton) {
            const otherCard = new St.Button({
                style_class: 'sd-gdm-user-card sd-gdm-user-card-action',
                reactive: true,
                can_focus: true,
                accessible_name: 'Outro usuário',
            });
            const otherBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-gdm-user-card-inner',
            });
            const otherCircle = new St.Bin({
                style_class: 'sd-gdm-action-avatar',
                x_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: 'avatar-default-symbolic', icon_size: 20}),
            });
            otherBox.add_child(otherCircle);
            otherBox.add_child(new St.Label({
                text: 'Outro',
                style_class: 'sd-gdm-user-card-name',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            otherCard.set_child(otherBox);
            otherCard.connect('clicked', () => {
                try {
                    if (typeof dialog._hideUserListAskForUsernameAndBeginVerification === 'function')
                        dialog._hideUserListAskForUsernameAndBeginVerification();
                    else
                        dialog._notListedButton.emit('clicked', 1);
                } catch (_e) {}
            });
            row.add_child(otherCard);
        }

        this._pickerFirstFocus = firstBtn || addCard;
        this._syncPillsVisibility();
        this._positionOverlayWidgets();
        if (this._userPicker.visible)
            this._focusPickerSoon();
    }

    _buildCreateUserForm() {
        const panel = new St.BoxLayout({
            style_class: 'sd-gdm-create-box',
            orientation: Clutter.Orientation.VERTICAL,
        });
        this._userPicker.add_child(panel);

        const header = new St.BoxLayout({
            style_class: 'sd-gdm-create-header',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(new St.Icon({
            icon_name: 'contact-new-symbolic',
            icon_size: 16,
            style_class: 'sd-gdm-pill-icon',
        }));
        header.add_child(new St.Label({
            text: 'Criar novo usuário',
            style_class: 'sd-gdm-create-title',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        panel.add_child(header);

        const fullNameEntry = new St.Entry({
            style_class: 'sd-gdm-create-entry',
            hint_text: 'Nome completo',
            can_focus: true,
        });
        const usernameEntry = new St.Entry({
            style_class: 'sd-gdm-create-entry',
            hint_text: 'Nome de usuário (ex.: maria)',
            can_focus: true,
        });
        const passwordEntry = new St.PasswordEntry({
            style_class: 'sd-gdm-create-entry',
            hint_text: 'Senha (mín. 4 caracteres)',
            can_focus: true,
        });
        const confirmEntry = new St.PasswordEntry({
            style_class: 'sd-gdm-create-entry',
            hint_text: 'Confirmar senha',
            can_focus: true,
        });

        let userEditedUsername = false;
        let syncingUsername = false;
        fullNameEntry.clutter_text.connect('text-changed', () => {
            if (userEditedUsername)
                return;
            syncingUsername = true;
            usernameEntry.set_text(sanitizeUsername(fullNameEntry.get_text()));
            syncingUsername = false;
        });
        usernameEntry.clutter_text.connect('text-changed', () => {
            if (!syncingUsername)
                userEditedUsername = usernameEntry.get_text().trim().length > 0;
        });

        panel.add_child(fullNameEntry);
        panel.add_child(usernameEntry);
        panel.add_child(passwordEntry);
        panel.add_child(confirmEntry);

        let isAdmin = false;
        const roleRow = new St.BoxLayout({
            style_class: 'sd-gdm-role-row',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const stdBtn = new St.Button({
            label: 'Padrão',
            style_class: 'sd-gdm-role-btn sd-gdm-role-btn-active',
            reactive: true,
            can_focus: true,
        });
        const admBtn = new St.Button({
            label: 'Administrador',
            style_class: 'sd-gdm-role-btn',
            reactive: true,
            can_focus: true,
        });
        const syncRoleBtns = () => {
            if (isAdmin) {
                stdBtn.remove_style_class_name('sd-gdm-role-btn-active');
                admBtn.add_style_class_name('sd-gdm-role-btn-active');
            } else {
                admBtn.remove_style_class_name('sd-gdm-role-btn-active');
                stdBtn.add_style_class_name('sd-gdm-role-btn-active');
            }
        };
        stdBtn.connect('clicked', () => { isAdmin = false; syncRoleBtns(); });
        admBtn.connect('clicked', () => { isAdmin = true; syncRoleBtns(); });
        roleRow.add_child(stdBtn);
        roleRow.add_child(admBtn);
        panel.add_child(roleRow);

        const hintLabel = new St.Label({
            text: 'Requer autorização de administrador para criar a conta',
            style_class: 'sd-gdm-create-hint',
            x_align: Clutter.ActorAlign.CENTER,
        });
        hintLabel.clutter_text.line_wrap = true;
        panel.add_child(hintLabel);

        const statusLabel = new St.Label({
            text: '',
            style_class: 'sd-gdm-create-status sd-gdm-create-error',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        statusLabel.clutter_text.line_wrap = true;
        panel.add_child(statusLabel);

        const actions = new St.BoxLayout({
            style_class: 'sd-gdm-create-actions',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const cancelBtn = new St.Button({
            label: 'Cancelar',
            style_class: 'sd-gdm-create-btn',
            reactive: true,
            can_focus: true,
        });
        const createBtn = new St.Button({
            label: 'Criar usuário',
            style_class: 'sd-gdm-create-btn sd-gdm-create-btn-primary',
            reactive: true,
            can_focus: true,
        });
        actions.add_child(cancelBtn);
        actions.add_child(createBtn);
        panel.add_child(actions);

        const setStatus = (msg, isError = true) => {
            if (this._destroyed || !statusLabel.get_stage())
                return;
            statusLabel.text = msg;
            statusLabel.visible = Boolean(msg);
            if (isError)
                statusLabel.add_style_class_name('sd-gdm-create-error');
            else
                statusLabel.remove_style_class_name('sd-gdm-create-error');
            this._positionOverlayWidgets();
        };

        const submit = async () => {
            if (this._createBusy || this._destroyed)
                return;
            const fullName = fullNameEntry.get_text().trim();
            const username = usernameEntry.get_text().trim().toLowerCase();
            const password = passwordEntry.get_text();
            const confirm = confirmEntry.get_text();

            if (fullName.length > 64 || FULLNAME_FORBIDDEN_RE.test(fullName)) {
                setStatus('Nome completo inválido (evite :, =, vírgula e quebras de linha).');
                return;
            }
            if (!USERNAME_RE.test(username)) {
                setStatus('Use letras minúsculas, números, _ ou - (começando por letra).');
                return;
            }
            if (RESERVED_USERNAMES.has(username)) {
                setStatus('Este nome de usuário é reservado pelo sistema.');
                return;
            }
            if (!password || password.length < 4 || /[\r\n]/.test(password)) {
                setStatus('Informe uma senha com pelo menos 4 caracteres.');
                return;
            }
            if (password !== confirm) {
                setStatus('As senhas não coincidem.');
                return;
            }
            const ul = this._styledDialog?._userList;
            if (ul?._items) {
                for (const item of ul._items.values()) {
                    if (item?.user?.get_user_name?.() === username) {
                        setStatus('Este nome de usuário já existe.');
                        return;
                    }
                }
            }
            this._createBusy = true;
            createBtn.reactive = false;
            cancelBtn.reactive = false;
            setStatus('Gerando hash seguro da senha...', false);
            try {
                const pwHash = await hashPasswordAsync(password, this._cancellable);
                if (this._destroyed)
                    return;
                setStatus('Solicitando autorização de administrador...', false);
                const res = await dbusCallAsync(
                    Gio.DBus.system,
                    'org.freedesktop.Accounts',
                    '/org/freedesktop/Accounts',
                    'org.freedesktop.Accounts',
                    'CreateUser',
                    new GLib.Variant('(ssi)', [username, fullName || username, isAdmin ? 1 : 0]),
                    new GLib.VariantType('(o)'),
                    Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION,
                    60000,
                    this._cancellable
                );
                if (this._destroyed)
                    return;
                const [userPath] = res.deep_unpack();
                if (!userPath)
                    throw new Error('empty userPath');

                setStatus('Definindo senha da nova conta...', false);
                await dbusCallAsync(
                    Gio.DBus.system,
                    'org.freedesktop.Accounts',
                    userPath,
                    'org.freedesktop.Accounts.User',
                    'SetPassword',
                    new GLib.Variant('(ss)', [pwHash, '']),
                    null,
                    Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION,
                    15000,
                    this._cancellable
                );
                if (this._destroyed)
                    return;
                await dbusCallAsync(
                    Gio.DBus.system,
                    'org.freedesktop.Accounts',
                    userPath,
                    'org.freedesktop.Accounts.User',
                    'SetLocked',
                    new GLib.Variant('(b)', [false]),
                    null,
                    Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION,
                    15000,
                    this._cancellable
                );
                if (this._destroyed)
                    return;
                passwordEntry.set_text('');
                confirmEntry.set_text('');
                this._createBusy = false;
                this._createUserMode = false;
                this._lastUserName = username;
                this._rebuildUserPicker();
            } catch (e) {
                this._createBusy = false;
                if (this._destroyed || !createBtn.get_stage())
                    return;
                createBtn.reactive = true;
                cancelBtn.reactive = true;
                const msg = String(e?.message || '');
                if (/NotAuthorized|dismiss|cancel/i.test(msg))
                    setStatus('Autorização cancelada ou negada.');
                else if (/already exists|UserExists/i.test(msg))
                    setStatus('Este nome de usuário já existe.');
                else if (/InvalidName|reserved/i.test(msg))
                    setStatus('Nome de usuário reservado ou inválido.');
                else
                    setStatus('Não foi possível concluir a criação ou definir a senha.');
            }
        };

        cancelBtn.connect('clicked', () => {
            if (this._createBusy)
                return;
            passwordEntry.set_text('');
            confirmEntry.set_text('');
            this._createUserMode = false;
            this._rebuildUserPicker();
        });
        createBtn.connect('clicked', () => { submit().catch(() => {}); });
        fullNameEntry.clutter_text.connect('activate', () => {
            try { usernameEntry.grab_key_focus(); } catch (_e) {}
        });
        usernameEntry.clutter_text.connect('activate', () => {
            try { passwordEntry.grab_key_focus(); } catch (_e) {}
        });
        passwordEntry.clutter_text.connect('activate', () => {
            try { confirmEntry.grab_key_focus(); } catch (_e) {}
        });
        confirmEntry.clutter_text.connect('activate', () => { submit().catch(() => {}); });

        this._pickerFirstFocus = fullNameEntry;
        this._focusPickerSoon();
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

        if (status?.prefs && typeof status.prefs === 'object') {
            const prevGreet = this._gdmPrefs.greeting;
            this._gdmPrefs = {...this._gdmPrefs, ...status.prefs};
            if (this._gdmPrefs.greeting !== prevGreet)
                this._clockCanvas?.queue_repaint();
            if (this._gdmPrefs.idleClean === false && this._idleHidden) {
                this._idleHidden = false;
                this._setIdleFade(false);
            }
        }
        const prefs = this._gdmPrefs;

        this._stopPillAnim();
        this._weatherAnimArea = null;
        this._pillsRow.destroy_all_children();
        const now = Date.now();
        const addPill = (iconName, text, {pillClass = '', iconClass = '', customIcon = null} = {}) => {
            const pill = new St.BoxLayout({
                style_class: pillClass ? `sd-gdm-pill ${pillClass}` : 'sd-gdm-pill',
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (customIcon) {
                pill.add_child(customIcon);
            } else if (iconName) {
                pill.add_child(new St.Icon({
                    icon_name: iconName,
                    icon_size: 14,
                    style_class: iconClass ? `sd-gdm-pill-icon ${iconClass}` : 'sd-gdm-pill-icon',
                }));
            }
            if (text)
                pill.add_child(new St.Label({text, style_class: 'sd-gdm-pill-label', y_align: Clutter.ActorAlign.CENTER}));
            this._pillsRow.add_child(pill);
        };

        // 1) Clima (cache < 12h) com ícone Cairo colorido e animado (16×16)
        const w = status?.weather;
        if (prefs.weather !== false && w && Number.isFinite(w.temp) && (now - (w.ts || 0)) < 12 * 3600_000) {
            const desc = w.desc ? ` · ${String(w.desc).slice(0, 22)}` : '';
            const icoName = String(w.icon || 'weather-few-clouds-symbolic');
            const wArea = new St.DrawingArea({width: 16, height: 16, y_align: Clutter.ActorAlign.CENTER});
            wArea.connect('repaint', area => {
                const cr = area.get_context();
                try {
                    const [aw, ah] = area.get_surface_size();
                    paintMiniWeatherIcon(cr, aw, ah, icoName, this._pillAnimPhase);
                } finally {
                    cr.$dispose();
                }
            });
            this._weatherAnimArea = wArea;
            addPill(null, `${Math.round(w.temp)}°C${desc}`, {customIcon: wArea});
            this._startPillAnim();
        }

        // 2) E-mails não lidos (somente contagem privada, cache < 24h)
        const m = status?.unreadMail;
        if (prefs.mail !== false && m && Number.isFinite(m.count) && m.count > 0 && (now - (m.ts || 0)) < 24 * 3600_000) {
            addPill('mail-unread-symbolic', `${m.count} ${m.count === 1 ? 'e-mail' : 'e-mails'}`, {iconClass: 'sd-gdm-ico-mail'});
        }

        // 3) Próximo compromisso da agenda (somente horário por privacidade na tela de login)
        const ev = status?.nextEvent;
        if (prefs.agenda !== false && ev && ev.time && (!ev.endTs || ev.endTs > now) && (now - (ev.ts || 0)) < 24 * 3600_000) {
            addPill('x-office-calendar-symbolic', String(ev.time).slice(0, 8), {iconClass: 'sd-gdm-ico-cal'});
        }

        // 4) Bateria do notebook ao vivo via UPower (cor dinâmica por nível)
        if (prefs.battery !== false && bat) {
            const batCls = bat.pct <= 20 ? 'sd-gdm-ico-bat-low' : (bat.pct <= 40 ? 'sd-gdm-ico-bat-mid' : 'sd-gdm-ico-bat-ok');
            addPill(bat.icon, `${bat.pct}%`, {iconClass: batCls});
        }

        // 5) Baterias Galaxy (celular / Buds, cache < 12h)
        const gal = status?.galaxy;
        if (prefs.galaxy !== false && gal && (now - (gal.ts || 0)) < 12 * 3600_000) {
            const parts = [];
            if (Number.isFinite(gal.phone)) parts.push(`${gal.phone}%`);
            if (Number.isFinite(gal.buds)) parts.push(`Buds ${gal.buds}%`);
            if (parts.length > 0)
                addPill('phone-symbolic', parts.join(' · '), {iconClass: 'sd-gdm-ico-galaxy'});
        }

        // 6) Atualizações pendentes do Fedora (cache < 24h)
        const upd = status?.updates;
        if (prefs.updates !== false && upd && Number.isFinite(upd.count) && upd.count > 0 && (now - (upd.ts || 0)) < 24 * 3600_000) {
            addPill('software-update-available-symbolic', `${upd.count} ${upd.count === 1 ? 'update' : 'updates'}`, {iconClass: 'sd-gdm-ico-upd'});
        }

        // 7) Status de rede (ícone discreto sem expor SSID/IP)
        if (prefs.network !== false) {
            try {
                const nm = Gio.NetworkMonitor.get_default();
                const online = Boolean(nm?.get_network_available?.());
                addPill(
                    online ? 'network-wireless-symbolic' : 'network-offline-symbolic',
                    '',
                    {iconClass: online ? 'sd-gdm-ico-net-on' : 'sd-gdm-ico-net-off'}
                );
            } catch (_e) {}
        }

        // 8) Biometria (fprintd) quando ativa na mensagem do AuthPrompt
        const msgTxt = String(this._styledDialog?._authPrompt?._message?.text || '');
        if (/fingerprint|digital|impressão/i.test(msgTxt)) {
            addPill('fingerprint-symbolic', 'Digital', {pillClass: 'sd-gdm-pill-bio', iconClass: 'sd-gdm-ico-bio'});
        }

        // 9) Caps Lock ativo (badge âmbar compacto)
        try {
            if (this._keymap?.get_caps_lock_state?.())
                addPill('caps-lock-symbolic', 'CAPS', {pillClass: 'sd-gdm-pill-warn', iconClass: 'sd-gdm-ico-warn'});
        } catch (_e) {}

        this._syncPillsVisibility();
        this._positionOverlayWidgets();
    }

    _syncPillsVisibility() {
        const dialog = this._styledDialog;
        const promptActive = Boolean(
            dialog?._authPrompt?.visible &&
            (dialog?._authPrompt?.opacity ?? 255) > 0
        );
        const selVisible = Boolean(
            dialog?._userSelectionBox?.visible &&
            !promptActive
        );
        if (this._userPicker) {
            const shouldShowPicker = selVisible && this._autoSelectedOnce;
            const wasVisible = this._userPicker.visible;
            this._userPicker.visible = shouldShowPicker;
            if (!shouldShowPicker)
                this._createUserMode = false;
            else if (!wasVisible)
                this._rebuildUserPicker();
        }
        if (this._pillsRow) {
            const hideForCreate = Boolean(this._userPicker?.visible && this._createUserMode);
            this._pillsRow.visible = !hideForCreate && this._pillsRow.get_n_children() > 0;
        }
        if (this._switchUserBtn) {
            this._switchUserBtn.visible = true;
            if (this._userPicker?.visible)
                this._switchUserBtn.add_style_class_name('sd-gdm-power-btn-active');
            else
                this._switchUserBtn.remove_style_class_name('sd-gdm-power-btn-active');
        }
        this._positionOverlayWidgets();
    }

    _watchDialog() {
        const tryHook = (candidate = null) => {
            if (this._destroyed) return false;
            const dlg = (candidate && (candidate._authPrompt || candidate._userSelectionBox))
                ? candidate
                : Main.screenShield?._dialog;
            if (dlg) {
                this._hookDialog(dlg);
                return true;
            }
            return false;
        };
        if (tryHook())
            return;

        // Reage sincronamente no mesmo instante em que o LoginDialog entra no lockDialogGroup (antes do 1º frame)
        const lockGroup = Main.screenShield?._lockDialogGroup;
        if (lockGroup) {
            for (const child of lockGroup.get_children()) {
                if (tryHook(child))
                    return;
            }
            lockGroup.connectObject('child-added', (_grp, child) => {
                if (this._destroyed) return;
                // Evita flash da lista nativa no centro antes do _hookDialog rodar
                try {
                    if (child?._userSelectionBox) {
                        child._userSelectionBox.remove_transition('opacity');
                        child._userSelectionBox.opacity = 0;
                        child._userSelectionBox.reactive = false;
                    }
                } catch (_e) {}
                if (tryHook(child)) return;
                // LoginDialog chama add_child(this) antes de criar _authPrompt/_userSelectionBox:
                // BEFORE_REDRAW dispara logo após o construtor terminar, ainda antes do 1º frame pintado.
                try {
                    const laters = global.compositor?.get_laters?.();
                    if (laters) {
                        if (this._beforeRedrawId) {
                            laters.remove(this._beforeRedrawId);
                            this._beforeRedrawId = 0;
                        }
                        this._beforeRedrawId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                            this._beforeRedrawId = 0;
                            if (!this._destroyed)
                                tryHook(child);
                            return false;
                        });
                    }
                } catch (_e) {}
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
            if (dialog._bottomButtonGroup)
                dialog._bottomButtonGroup.add_style_class_name('sd-gdm-native-bottom');

            const ap = dialog._authPrompt;
            if (ap) {
                ap.add_style_class_name('sd-gdm-prompt-row');
                ap.orientation = Clutter.Orientation.HORIZONTAL;
                ap.y_align = Clutter.ActorAlign.START;
                // Pré-posiciona na parte inferior antes do 1º frame de show() (evita piscar no centro sobre o relógio)
                const {mh} = this._getPromptLayoutMetrics();
                ap.translation_y = Math.round(mh * 0.35);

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
                            this._avatarActor = uw._avatar;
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
                // Anel vivo no avatar (GNOME 51 AuthPromptStatus: 1=VERIFYING, 2=FAILED, 3=SUCCEEDED, 5=IN_PROGRESS)
                const flashAvatarError = () => {
                    const av = this._avatarActor;
                    if (!av) return;
                    av.add_style_class_name('sd-gdm-avatar-error');
                    if (this._avatarErrTimerId) {
                        GLib.source_remove(this._avatarErrTimerId);
                        this._avatarErrTimerId = 0;
                    }
                    this._avatarErrTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1800, () => {
                        this._avatarErrTimerId = 0;
                        try { this._avatarActor?.remove_style_class_name('sd-gdm-avatar-error'); } catch (_e) {}
                        return GLib.SOURCE_REMOVE;
                    });
                };
                const syncAvatarState = () => {
                    const av = this._avatarActor;
                    if (!av) return;
                    const st = ap.verificationStatus;
                    av.remove_style_class_name('sd-gdm-avatar-verifying');
                    av.remove_style_class_name('sd-gdm-avatar-ok');
                    if (st === 1 || st === 5) // VERIFYING / VERIFICATION_IN_PROGRESS
                        av.add_style_class_name('sd-gdm-avatar-verifying');
                    else if (st === 3) { // VERIFICATION_SUCCEEDED
                        av.add_style_class_name('sd-gdm-avatar-ok');
                        // Transição fluida para o desktop: apaga apenas os campos de login mantendo relógio e papel de parede estáveis
                        const fadeOut = actor => {
                            if (!actor || !actor.visible) return;
                            try {
                                actor.ease({
                                    opacity: 0,
                                    duration: 220,
                                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                                });
                            } catch (_e) {}
                        };
                        fadeOut(ap);
                        fadeOut(this._pillsRow);
                        fadeOut(this._mediaBox);
                        fadeOut(this._userPicker);
                        fadeOut(dialog._bottomButtonGroup);
                    }
                    else if (st === 2) // VERIFICATION_FAILED
                        flashAvatarError();
                };
                ap.connectObject('notify::verification-status', syncAvatarState, this);

                // Colapsa apenas _message quando vazio (o próprio Shell já anima _capsLockWarningLabel para altura 0)
                const msg = ap._message;
                if (msg) {
                    let prevBio = false;
                    const syncMsgVis = () => {
                        try {
                            const txt = msg.text || '';
                            const hasTxt = Boolean(txt.trim().length > 0 && msg.opacity > 0);
                            msg.visible = hasTxt;
                            if (hasTxt && msg.has_style_class_name?.('login-dialog-message-warning'))
                                flashAvatarError();
                            const isBio = /fingerprint|digital|impressão/i.test(txt);
                            if (isBio !== prevBio) {
                                prevBio = isBio;
                                this._refreshStatusPills();
                            }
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

            // Mantém a caixa antiga de seleção oculta (substituída pelo seletor Liquid Glass)
            // e, se houver EXATAMENTE 1 usuário após o carregamento, abre direto no Avatar + Senha.
            const ul = dialog._userList;
            if (ul) {
                const revealSelection = () => {
                    this._syncPillsVisibility();
                    if (this._userPicker?.visible)
                        this._rebuildUserPicker();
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
                            this._autoSelectedOnce = true;
                            revealSelection();
                            return GLib.SOURCE_REMOVE;
                        }
                        this._autoSelectId = 0;
                        const count = ul.numItems?.() ?? 0;
                        if (count !== 1) {
                            // 2+ usuários (ou lista vazia): mostra o seletor Liquid Glass
                            this._autoSelectedOnce = true;
                            revealSelection();
                        } else if (dialog._userSelectionBox?.visible && !dialog._authPrompt?.visible) {
                            const first = ul._items?.values?.().next?.().value;
                            if (first) {
                                this._autoSelectedOnce = true;
                                this._lastUserName = first.user?.get_user_name?.() || null;
                                try { ul.emit('activate', first); } catch (_e) {}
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
                                this._autoSelectedOnce = true;
                                revealSelection();
                            }
                        } else {
                            this._autoSelectedOnce = true;
                            revealSelection();
                        }
                        return GLib.SOURCE_REMOVE;
                    });
                };
                ul.connectObject(
                    'item-added', () => {
                        scheduleAutoSelect();
                        if (this._userPicker?.visible && !this._createUserMode)
                            this._rebuildUserPicker();
                    },
                    this
                );
                ul._box?.connectObject(
                    'child-removed', () => {
                        if (this._rebuildPickerIdleId) {
                            GLib.source_remove(this._rebuildPickerIdleId);
                            this._rebuildPickerIdleId = 0;
                        }
                        this._rebuildPickerIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            this._rebuildPickerIdleId = 0;
                            if (!this._destroyed && this._userPicker?.visible && !this._createUserMode)
                                this._rebuildUserPicker();
                            return GLib.SOURCE_REMOVE;
                        });
                    },
                    this
                );
                dialog._userSelectionBox?.connectObject(
                    'notify::visible', () => {
                        if (dialog._userSelectionBox) {
                            dialog._userSelectionBox.remove_transition('opacity');
                            dialog._userSelectionBox.opacity = 0;
                            dialog._userSelectionBox.reactive = false;
                        }
                        this._syncPillsVisibility();
                        scheduleAutoSelect();
                    },
                    'notify::opacity', () => {
                        if (!this._destroyed && dialog._userSelectionBox && dialog._userSelectionBox.opacity !== 0) {
                            dialog._userSelectionBox.remove_transition('opacity');
                            dialog._userSelectionBox.opacity = 0;
                        }
                    },
                    this
                );
                dialog._authPrompt?.connectObject(
                    'notify::visible', () => {
                        const apNow = dialog._authPrompt;
                        if (apNow?.visible && dialog._userName)
                            this._lastUserName = dialog._userName;
                        if (apNow?.visible && !this._promptPositioned) {
                            // Oculta por 1 frame até _positionDialog() aplicar a coordenada final (sem pulo do centro)
                            apNow.opacity = 0;
                            this._schedulePromptReveal(apNow);
                        }
                        this._syncPillsVisibility();
                        this._positionDialog();
                    },
                    'notify::opacity', () => {
                        const apNow = dialog._authPrompt;
                        if (!this._destroyed && apNow && !this._promptPositioned && apNow.opacity !== 0) {
                            apNow.remove_transition('opacity');
                            apNow.opacity = 0;
                            return;
                        }
                        this._syncPillsVisibility();
                    },
                    'notify::allocation', () => {
                        this._positionDialog();
                    },
                    this
                );
                if (dialog._userSelectionBox) {
                    dialog._userSelectionBox.remove_transition('opacity');
                    dialog._userSelectionBox.opacity = 0;
                    dialog._userSelectionBox.reactive = false;
                }
                // Evita que o foco de teclado fique preso na lista nativa oculta
                global.stage.connectObject('notify::key-focus', () => {
                    if (this._destroyed || !this._userPicker?.visible)
                        return;
                    const kf = global.stage.key_focus;
                    if (kf && dialog._userSelectionBox?.contains?.(kf))
                        this._focusPickerSoon();
                }, this);
                this._syncPillsVisibility();
                scheduleAutoSelect();
            }

            this._positionDialog();
        } catch (e) {
            console.error(`[shelldeck-gdm] hookDialog: ${e.message}`);
        }
    }

    _clearPromptRevealTimers() {
        if (this._promptRevealLaterId) {
            try { global.compositor?.get_laters?.()?.remove(this._promptRevealLaterId); } catch (_e) {}
            this._promptRevealLaterId = 0;
        }
        if (this._promptRevealFailId) {
            GLib.source_remove(this._promptRevealFailId);
            this._promptRevealFailId = 0;
        }
    }

    _schedulePromptReveal(ap) {
        this._clearPromptRevealTimers();
        const reveal = () => {
            this._clearPromptRevealTimers();
            if (this._destroyed || !ap)
                return;
            this._positionDialog();
            this._promptPositioned = true;
            if (!this._idleHidden)
                ap.opacity = 255;
            this._syncPillsVisibility();
        };
        try {
            const laters = global.compositor?.get_laters?.();
            if (laters) {
                this._promptRevealLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                    this._promptRevealLaterId = 0;
                    if (!this._destroyed && ap?.mapped && ap.get_height() > 0)
                        reveal();
                    return false;
                });
            }
        } catch (_e) {}
        this._promptRevealFailId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._promptRevealFailId = 0;
            reveal();
            return GLib.SOURCE_REMOVE;
        });
    }

    _positionDialog() {
        const dialog = this._styledDialog;
        if (!dialog)
            return;
        const {my, mh, promptTopRel} = this._getPromptLayoutMetrics();
        try {
            const ap = dialog._authPrompt;
            if (ap && ap.get_stage()) {
                const allocH = ap.get_height();
                if (!ap.mapped || allocH <= 0) {
                    // Antes da 1ª alocação real, mantém a estimativa inferior sem calcular sobre y=0
                    const estTy = Math.round(mh * 0.35);
                    if (ap.translation_y !== estTy)
                        ap.translation_y = estTy;
                } else {
                    const [, curScreenY] = ap.get_transformed_position();
                    const curTy = Number.isFinite(ap.translation_y) ? ap.translation_y : 0;
                    const baseScreenY = Number.isFinite(curScreenY) ? (curScreenY - curTy) : (my + Math.round(mh * 0.5));
                    const nextTy = Math.round(my + promptTopRel - baseScreenY);
                    if (ap.translation_y !== nextTy)
                        ap.translation_y = nextTy;
                    this._promptPositioned = true;
                    if (this._promptRevealLaterId || this._promptRevealFailId) {
                        this._clearPromptRevealTimers();
                        if (!this._idleHidden && ap.opacity === 0)
                            ap.opacity = 255;
                    }
                }
            }
            if (dialog._userSelectionBox)
                dialog._userSelectionBox.translation_y = Math.round(mh * 0.18);
        } catch (_e) {}
        this._positionOverlayWidgets();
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
        if (this._focusIdleId) {
            GLib.source_remove(this._focusIdleId);
            this._focusIdleId = 0;
        }
        if (this._rebuildPickerIdleId) {
            GLib.source_remove(this._rebuildPickerIdleId);
            this._rebuildPickerIdleId = 0;
        }
        if (this._beforeRedrawId) {
            try { global.compositor?.get_laters?.()?.remove(this._beforeRedrawId); } catch (_e) {}
            this._beforeRedrawId = 0;
        }
        this._clearPromptRevealTimers();
        this._promptPositioned = false;
        if (this._idleTimerId) {
            GLib.source_remove(this._idleTimerId);
            this._idleTimerId = 0;
        }
        if (this._avatarErrTimerId) {
            GLib.source_remove(this._avatarErrTimerId);
            this._avatarErrTimerId = 0;
        }
        this._resetPowerConfirm();
        try { this._keymap?.disconnectObject(this); } catch (_e) {}
        this._keymap = null;
        this._avatarActor = null;

        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.screenShield?._lockDialogGroup?.disconnectObject(this); } catch (_e) {}
        try { global.stage.disconnectObject(this); } catch (_e) {}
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
                if (dialog._bottomButtonGroup)
                    dialog._bottomButtonGroup.remove_style_class_name('sd-gdm-native-bottom');
                if (dialog._authPrompt) {
                    dialog._authPrompt.opacity = 255;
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
                    dialog._userSelectionBox.reactive = true;
                    dialog._userSelectionBox.translation_y = 0;
                    dialog._userSelectionBox.disconnectObject(this);
                }
                dialog._userList?._box?.disconnectObject(this);
                dialog._userList?.disconnectObject(this);
            } catch (_e) {}
        }
    }
}
