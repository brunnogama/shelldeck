// Animação de carregamento "Névoa royal": ao conectar o cabo, uma bateria de vidro
// aparece no centro inferior do monitor principal, envolta por um halo azul royal
// que respira. Some sozinha e não consome CPU enquanto está escondida.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const UPOWER = 'org.freedesktop.UPower';
const DEVICE_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';

const PILL_W = 156;
const PILL_H = 68;
const DEVICE_W = 280; // cartão de aparelho Bluetooth
const NUB_W = 6;
const MIST_W = 420;
const MIST_H = 260;
const MARGIN_BOTTOM = 96; // acima da Dock
const RADIUS = 22;
const FRAME_MS = 33;
const FILL_MS = 900;

// [dx, dy (em relação ao centro da pílula), raio, alfa, fase]
const PUFFS = [
    [-72, 14, 84, 0.66, 0.0],
    [68, 6, 92, 0.66, 2.1],
    [0, -12, 106, 0.48, 4.0],
    [-26, 30, 76, 0.58, 1.2],
    [34, 30, 72, 0.58, 3.1],
];

// fones e relógios com desenho próprio em icons/, reconhecidos pelo nome Bluetooth
const OWN_ICONS = [
    [/pixel buds/i, 'pixel-buds'],
    [/buds\s*4\s*pro/i, 'galaxy-buds4-pro'],
    [/pixel\s*watch|galaxy\s*watch/i, 'watch'],
];

// O BlueZ chama fones intra-auriculares e headphones de "audio-headset";
// o nome é o que separa os Buds dos headphones de arco.
function deviceIcon({name, icon}) {
    const own = OWN_ICONS.find(([pattern]) => pattern.test(name))?.[1];
    if (own) {
        const file = Gio.File.new_for_uri(import.meta.url)
            .get_parent().get_parent().resolve_relative_path(`icons/${own}-symbolic.svg`);
        return new Gio.FileIcon({file});
    }
    const themed = /^audio-head/.test(icon) ? 'audio-headphones' : icon;
    return new Gio.ThemedIcon({names: [`${themed}-symbolic`, 'bluetooth-symbolic']});
}

function roundedRect(cr, x, y, w, h, r) {
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

export class ChargingMistController {
    constructor(settings) {
        this._settings = settings;
        this._locked = false;
        this._cancellable = null;
        this._upower = null;
        this._device = null;
        this._onBattery = null;

        this._mist = null;
        this._pill = null;
        this._canvas = null;
        this._label = null;
        this._blur = null;
        this._frameId = 0;
        this._hideId = 0;
        this._hiding = false;
        this._startUs = 0;
        this._pct = 0;
        this._card = null; // aparelho Bluetooth em exibição (null = carregamento)
        this._queue = [];
        this._width = PILL_W;
    }

    enable() {
        this._cancellable = new Gio.Cancellable();
        this._proxy('/org/freedesktop/UPower', UPOWER, proxy => {
            this._upower = proxy;
            this._onBattery = this._readOnBattery();
            proxy.connectObject('g-properties-changed', () => this._onPowerChanged(), this);
        });
        this._proxy(DEVICE_PATH, `${UPOWER}.Device`, proxy => {
            this._device = proxy;
            proxy.connectObject('g-properties-changed', () => this._syncPercentage(), this);
        });
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._queue = [];
            this._hide(false);
        }, this);
    }

    _proxy(path, iface, done) {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            UPOWER, path, iface, this._cancellable, (_source, result) => {
                try {
                    done(Gio.DBusProxy.new_for_bus_finish(result));
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.error(`[meny] chargingMist: ${e.message}`);
                }
            });
    }

    _readOnBattery() {
        return this._upower?.get_cached_property('OnBattery')?.unpack() ?? null;
    }

    _readPercentage() {
        const type = this._device?.get_cached_property('Type')?.unpack();
        // UPower DeviceType: 2 = Battery (ignora UPS/nobreak = 3 e outros tipos)
        if (type !== undefined && type !== 2)
            return null;
        const value = this._device?.get_cached_property('Percentage')?.unpack();
        const present = this._device?.get_cached_property('IsPresent')?.unpack();
        return present && Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : null;
    }

    _shouldAnimate() {
        try {
            const st = St.Settings.get();
            return st.enable_animations &&
                !(St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
        } catch (_e) {
            return true;
        }
    }

    _onPowerChanged() {
        const onBattery = this._readOnBattery();
        if (onBattery === null || onBattery === this._onBattery)
            return;
        const wasOnBattery = this._onBattery;
        this._onBattery = onBattery;

        if (onBattery) {
            if (this._card === null)
                this._hide(true);
        } else if (wasOnBattery === true && this._settings.get_boolean('charging-mist-enabled')) {
            this.show();
        }
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._queue = [];
            this._hide(false);
        }
    }

    /** Mostra a animação (também usada pela prévia da Paleta de Comandos). */
    show(preview = false) {
        const pct = this._readPercentage() ?? (preview ? 78 : null);
        if (pct !== null)
            this._present(null, pct);
    }

    /** Aviso de aparelho conectado: {path, name, icon, pct}. Vários seguidos entram em fila. */
    showDevice(card) {
        if (this._pill && this._card && this._card.path !== card.path) {
            this._queue = [...this._queue.filter(c => c.path !== card.path), card];
            return;
        }
        this._present(card, card.pct);
    }

    forgetDevice(path) {
        this._queue = this._queue.filter(c => c.path !== path);
        if (this._card?.path === path)
            this._hide(true);
    }

    _present(card, pct) {
        const monitor = Main.layoutManager.primaryMonitor;
        if (this._locked || Main.sessionMode.isLocked || !monitor)
            return;

        if (!card && this._pill && this._card && !this._hiding) {
            const current = this._card;
            this._queue = [current, ...this._queue.filter(c => c.path !== current.path)];
        }
        this._hide(false);
        this._card = card;
        this._width = card ? DEVICE_W : PILL_W;
        this._pct = pct;
        this._build(monitor);
        this._startUs = GLib.get_monotonic_time();

        const animate = this._shouldAnimate();
        if (animate) {
            this._frameId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_MS, () => {
                this._mist?.queue_repaint();
                this._canvas?.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            });
            for (const actor of [this._mist, this._pill]) {
                actor.opacity = 0;
                actor.ease({opacity: 255, duration: 320, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            }
        } else {
            for (const actor of [this._mist, this._pill])
                actor.opacity = 255;
        }

        const seconds = this._settings.get_int('charging-mist-seconds');
        this._hideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, seconds * 1000, () => {
            this._hideId = 0;
            this._hide(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _build(monitor) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const cx = monitor.x + Math.round(monitor.width / 2);
        const cy = monitor.y + monitor.height - (MARGIN_BOTTOM + PILL_H / 2) * scale;

        this._mist = new St.DrawingArea({reactive: false});
        this._mist.set_size(MIST_W * scale, MIST_H * scale);
        this._mist.set_position(cx - MIST_W * scale / 2, Math.round(cy - MIST_H * scale / 2));
        this._mist.connect('repaint', area => this._drawMist(area, scale));

        this._pill = new St.Widget({reactive: false, layout_manager: new Clutter.BinLayout()});
        const nub = this._card ? 0 : NUB_W + 3;
        this._pill.set_size((this._width + nub) * scale, PILL_H * scale);
        const x = cx - Math.round(this._width * scale / 2);
        const y = Math.round(cy - PILL_H * scale / 2);
        this._pill.set_position(x, y);

        this._canvas = new St.DrawingArea({x_expand: true, y_expand: true});
        this._canvas.connect('repaint', area => this._drawBattery(area, scale));
        this._pill.add_child(this._canvas);

        if (this._card)
            this._addDeviceContent();
        else
            this._addChargeLabel(scale);

        // addChrome não captura cliques em atores com reactive: false, mas
        // hidden_from_pick garante que também não interceptem DND (PickMode.ALL)
        const chrome = {affectsStruts: false, trackFullscreen: false};
        Main.layoutManager.addTopChrome(this._mist, chrome);
        Main.layoutManager.addTopChrome(this._pill, chrome);
        try { Shell.util_set_hidden_from_pick(this._mist, true); } catch (_e) {}
        try { Shell.util_set_hidden_from_pick(this._pill, true); } catch (_e) {}

        if (this._settings.get_string('visual-style') === 'gnome-blur') {
            try {
                this._blur = new RoundedBlur(this._pill, RADIUS * scale,
                    {blurRadius: 30, brightness: 0.9, sheen: false});
                this._blur.layout(x, y, this._width * scale, PILL_H * scale);
            } catch (e) {
                console.error(`[meny] chargingMist blur: ${e.message}`);
            }
        }
    }

    _addChargeLabel(scale) {
        this._label = new St.Label({
            text: `${this._pct}%`,
            style_class: 'sd-charge-label',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        // compensa o polo da bateria e o raio desenhado à esquerda do número
        this._label.translation_x = (10 - (NUB_W + 3) / 2) * scale;
        this._pill.add_child(this._label);
    }

    _addDeviceContent() {
        const {name, pct} = this._card;
        const row = new St.BoxLayout({style_class: 'sd-charge-device', x_expand: true, y_expand: true});
        row.add_child(new St.Icon({
            gicon: deviceIcon(this._card),
            style_class: 'sd-charge-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({text: name, style_class: 'sd-charge-name'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(title);
        text.add_child(new St.Label({
            text: pct === null ? 'Conectado' : `Conectado · ${pct}%`,
            style_class: 'sd-charge-sub',
        }));
        row.add_child(text);
        this._pill.add_child(row);
    }

    _syncPercentage() {
        const pct = this._readPercentage();
        if (pct === null || !this._label || this._card)
            return;
        this._pct = pct;
        this._label.text = `${pct}%`;
        this._canvas.queue_repaint();
    }

    _elapsedMs() {
        return (GLib.get_monotonic_time() - this._startUs) / 1000;
    }

    _drawMist(area, scale) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const t = this._frameId ? this._elapsedMs() / 1000 : 0;

        for (const [dx, dy, radius, alpha, phase] of PUFFS) {
            const breath = 0.5 + 0.5 * Math.sin(t * 2.1 + phase);
            const x = w / 2 + (dx * (this._card ? 1.4 : 1) + 7 * Math.sin(t * 1.3 + phase)) * scale;
            const y = h / 2 + (dy + 5 * Math.cos(t * 1.1 + phase)) * scale;
            const r = radius * (0.9 + 0.16 * breath) * scale;
            const a = alpha * (0.62 + 0.38 * breath);
            const glow = new Cairo.RadialGradient(x, y, 0, x, y, r);
            if (this._card) {
                glow.addColorStopRGBA(0, 0.25, 0.41, 0.95, a);
                glow.addColorStopRGBA(0.45, 0.17, 0.33, 0.94, a * 0.5);
                glow.addColorStopRGBA(1, 0.12, 0.24, 0.85, 0);
            } else {
                glow.addColorStopRGBA(0, 0.19, 0.82, 0.35, a);
                glow.addColorStopRGBA(0.45, 0.13, 0.65, 0.28, a * 0.5);
                glow.addColorStopRGBA(1, 0.07, 0.42, 0.19, 0);
            }
            cr.setSource(glow);
            cr.rectangle(x - r, y - r, 2 * r, 2 * r);
            cr.fill();
        }
        cr.$dispose();
    }

    _drawBattery(area, scale) {
        const cr = area.get_context();
        cr.scale(scale, scale);

        // vidro
        const width = this._width;
        roundedRect(cr, 0, 0, width, PILL_H, RADIUS);
        if (this._card)
            cr.setSourceRGBA(0.06, 0.08, 0.16, 0.50);
        else
            cr.setSourceRGBA(0.05, 0.14, 0.08, 0.52);
        cr.fill();

        // carga: sobe de zero até o nível atual na entrada
        const progress = this._frameId ? Math.min(1, this._elapsedMs() / FILL_MS) : 1;
        const level = ((this._pct ?? 0) / 100) * (1 - (1 - progress) ** 3);
        const inner = width - 12;
        cr.save();
        roundedRect(cr, 6, 6, inner, PILL_H - 12, RADIUS - 6);
        cr.clip();
        const fill = new Cairo.LinearGradient(0, 0, inner, 0);
        if (this._card) {
            fill.addColorStopRGBA(0, 0.15, 0.28, 0.80, 0.88);
            fill.addColorStopRGBA(1, 0.31, 0.48, 1.0, 0.92);
        } else {
            fill.addColorStopRGBA(0, 0.12, 0.62, 0.26, 0.88);
            fill.addColorStopRGBA(1, 0.19, 0.82, 0.35, 0.94);
        }
        cr.setSource(fill);
        cr.rectangle(6, 6, inner * level, PILL_H - 12);
        cr.fill();
        cr.restore();

        // raio, à esquerda do percentual
        if (!this._card) {
            const bx = width / 2 - 38;
            const by = PILL_H / 2 - 11;
            [[9, 0], [0, 13], [6, 13], [4, 22], [13, 9], [7, 9]].forEach(([px, py], i) =>
                i ? cr.lineTo(bx + px, by + py) : cr.moveTo(bx + px, by + py));
            cr.closePath();
            cr.setSourceRGBA(1, 1, 1, 1);
            cr.fill();
        }

        // borda e polo
        roundedRect(cr, 0.75, 0.75, width - 1.5, PILL_H - 1.5, RADIUS - 0.75);
        cr.setSourceRGBA(1, 1, 1, 0.24);
        cr.setLineWidth(1.5);
        cr.stroke();
        if (!this._card) {
            roundedRect(cr, width + 3, PILL_H / 2 - 14, NUB_W, 28, 3);
            cr.setSourceRGBA(1, 1, 1, 0.30);
            cr.fill();
        }
        cr.$dispose();
    }

    _hide(animated) {
        if (this._hideId) {
            GLib.source_remove(this._hideId);
            this._hideId = 0;
        }
        const mist = this._mist;
        const pill = this._pill;
        if (!pill)
            return;

        const doFade = animated && this._shouldAnimate();
        if (doFade && this._hiding)
            return;

        const finish = () => {
            // um novo show() pode ter trocado os atores durante o fade
            if (this._pill !== pill)
                return;
            this._clearActors();
            const next = this._queue.shift();
            if (next)
                this._present(next, next.pct);
        };
        if (doFade) {
            this._hiding = true;
            mist.ease({opacity: 0, duration: 420, mode: Clutter.AnimationMode.EASE_IN_QUAD});
            pill.ease({
                opacity: 0,
                duration: 420,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onStopped: finish,
            });
        } else {
            this._clearActors();
            if (animated) {
                const next = this._queue.shift();
                if (next)
                    this._present(next, next.pct);
            }
        }
    }

    _clearActors() {
        this._hiding = false;
        this._card = null;
        if (this._frameId) {
            GLib.source_remove(this._frameId);
            this._frameId = 0;
        }
        const {_mist: mist, _pill: pill, _blur: blur} = this;
        this._mist = this._pill = this._canvas = this._label = this._blur = null;
        blur?.destroy();
        mist?.destroy();
        pill?.destroy();
    }

    destroy() {
        this._queue = [];
        this._cancellable?.cancel();
        this._cancellable = null;
        Main.layoutManager.disconnectObject(this);
        this._upower?.disconnectObject(this);
        this._device?.disconnectObject(this);
        this._upower = this._device = null;
        if (this._hideId) {
            GLib.source_remove(this._hideId);
            this._hideId = 0;
        }
        this._clearActors();
    }
}
