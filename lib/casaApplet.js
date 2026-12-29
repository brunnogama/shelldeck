// Applet Casa: grade de botões táteis (estilo HomeKit / ShellDeck Glass) para o Home Assistant.
// Cada botão reflete o estado real do dispositivo:
// - Luzes: cor real (RGB / HS / Kelvin) + brilho visual proporcional + barra de intensidade e ajuste rápido de cor/brilho.
// - Ar-condicionado, Ventilador, Purificador, Aspirador e Mídia: ícones vetoriais Cairo animados quando ligados.
// - Clique no botão alterna liga/desliga; botão de ajuste (ou clique direito) abre controles de cor, brilho, temperatura e modos.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {HaClient, loadConfig, shortSubName} from './casa/ha.js';

const POLL_OPEN_SECONDS = 4;
const MENU_INNER_W = 396;
const ICON_FOR = {
    light: 'bulb', switch: 'plug', input_boolean: 'switch', fan: 'fan', climate: 'ac', vacuum: 'vacuum',
    camera: 'camera', image: 'camera', media_player: 'speaker', lock: 'lock', cover: 'blinds',
    scene: 'scene', script: 'scene', button: 'scene', sensor: 'thermo', binary_sensor: 'shield',
    humidifier: 'fan',
};
const COLORS = [
    [0, 95], [24, 100], [45, 100], [95, 78], [155, 82],
    [192, 90], [220, 92], [268, 82], [308, 85], [342, 88],
];
const PURIFIER_RE = /purif|air_purifier|air-purifier|mi_air|zhimi|umidif|humidif|desumidif|filtro/i;
const AC_RE = /ar[\s_-]*cond|air[\s_-]*cond|climatiz|\bsplit\b|\bhvac\b|(?:^|[\s_.-])ac(?:$|[\s_.-])/i;
const FAN_RE = /ventilad|\bfan\b/i;
const DETAIL_DOMAINS = new Set(['light', 'climate', 'fan', 'humidifier', 'vacuum', 'media_player', 'camera', 'image', 'cover']);

function hsToRgbTuple(h, sat) {
    const sl = sat / 100, l = 0.54;
    const a = sl * Math.min(l, 1 - l);
    const f = n => {
        const k = (n + h / 30) % 12;
        return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
}

function hsToRgb(h, sat) {
    const [r, g, b] = hsToRgbTuple(h, sat);
    return `rgb(${r}, ${g}, ${b})`;
}

function kelvinToRgbTuple(k) {
    const t = Math.max(1800, Math.min(8000, k || 3200));
    if (t <= 2900) return [255, 179, 92];
    if (t <= 3600) return [255, 206, 138];
    if (t <= 4600) return [255, 232, 198];
    if (t <= 5600) return [236, 244, 255];
    return [196, 224, 255];
}

export function lightRgbTuple(e) {
    if (e?.rgbColor?.length === 3)
        return e.rgbColor;
    if (e?.hsColor?.length === 2)
        return hsToRgbTuple(e.hsColor[0], e.hsColor[1]);
    if (e?.colorTempKelvin)
        return kelvinToRgbTuple(e.colorTempKelvin);
    return [255, 188, 76];
}

export function isPurifier(e) {
    if (!e)
        return false;
    if (e.domain === 'humidifier')
        return true;
    return PURIFIER_RE.test(`${e.id ?? ''} ${e.name ?? ''} ${e.icon ?? ''}`);
}

export function tileKind(e) {
    if (!e)
        return 'other';
    if (e.domain === 'light')
        return 'light';
    if (e.domain === 'climate')
        return 'climate';
    if (isPurifier(e))
        return 'purifier';
    const meta = `${e.id ?? ''} ${e.name ?? ''} ${e.icon ?? ''}`;
    const isSwitchLike = e.domain === 'switch' || e.domain === 'input_boolean' || e.domain === 'fan';
    if (isSwitchLike && AC_RE.test(meta))
        return 'climate';
    if (e.domain === 'fan' || (isSwitchLike && FAN_RE.test(meta)))
        return 'fan';
    if (e.domain === 'vacuum')
        return 'vacuum';
    if (e.domain === 'media_player')
        return 'media';
    return 'other';
}

export function isAnimatedKind(kind) {
    return kind === 'light' || kind === 'climate' || kind === 'fan' ||
        kind === 'purifier' || kind === 'vacuum' || kind === 'media';
}

const isSafety = e => e.domain === 'binary_sensor' &&
    (['smoke', 'gas', 'carbon_monoxide'].includes(e.deviceClass) ||
     /(?:^|[^a-z0-9])(fuma[cç]a|smoke|g[aá]s|gas|co2|carbon_monoxide)(?:$|[^a-z0-9])/i.test(`${e.name} ${e.id}`));

export function isOn(e) {
    if (!e || e.unavailable)
        return false;
    switch (e.domain) {
    case 'climate': return e.state !== 'off';
    case 'vacuum': return e.state === 'cleaning' || e.state === 'returning';
    case 'media_player': return e.state === 'playing';
    case 'lock': return e.state === 'unlocked';
    case 'cover': return e.state === 'open' || e.state === 'opening';
    case 'binary_sensor': return e.state === 'on';
    case 'light': case 'switch': case 'fan': case 'humidifier': case 'input_boolean': return e.state === 'on';
    default: return false;
    }
}

const fmt = d => (Number.isInteger(d) ? `${d}` : d.toFixed(1));
const VAC = {cleaning: 'Limpando', docked: 'Na base', paused: 'Pausado', idle: 'Parado',
    returning: 'Voltando à base', error: 'Erro'};
const HVAC = {cool: 'Frio', heat: 'Calor', dry: 'Seco', fan_only: 'Ventilar', auto: 'Auto',
    heat_cool: 'Auto', off: 'Desligado'};
const FAN = {auto: 'Automático', sleep: 'Dormir', favorite: 'Favorito', low: 'Baixo', medium: 'Médio',
    high: 'Alto', silent: 'Silencioso', turbo: 'Turbo'};

function binaryText(e) {
    const on = e.state === 'on';
    switch (e.deviceClass) {
    case 'door': case 'window': case 'garage_door': case 'opening': return on ? 'Aberto' : 'Fechado';
    case 'motion': case 'occupancy': case 'presence': return on ? 'Detectado' : 'Livre';
    case 'moisture': return on ? 'Molhado' : 'Seco';
    case 'smoke': case 'gas': case 'carbon_monoxide': return on ? 'ALERTA' : 'Normal';
    case 'connectivity': return on ? 'Conectado' : 'Desconectado';
    default: return on ? 'Ligado' : 'Desligado';
    }
}

export function stateText(e) {
    if (!e || e.unavailable)
        return 'Indisponível';
    switch (e.domain) {
    case 'light': return e.state === 'on' ? `${e.brightness != null ? `${e.brightness}%` : 'Ligada'}` : 'Desligada';
    case 'fan': case 'humidifier':
        if (e.state !== 'on') return 'Desligado';
        if (e.percentage != null) return `${e.percentage}%${e.preset ? ` · ${FAN[e.preset.toLowerCase()] ?? e.preset}` : ''}`;
        return e.preset ? (FAN[e.preset.toLowerCase()] ?? e.preset) : 'Ligado';
    case 'switch': case 'input_boolean': return e.state === 'on' ? 'Ligado' : 'Desligado';
    case 'climate': return e.state === 'off' ? 'Desligado' :
        `${HVAC[e.state] ?? e.state}${e.target != null ? ` · ${fmt(e.target)}°` : ''}`;
    case 'vacuum': return `${VAC[e.state] ?? e.state}${e.battery != null ? ` · ${e.battery}%` : ''}`;
    case 'media_player': return e.state === 'playing' ? (e.mediaTitle ?? 'Tocando') :
        (e.state === 'paused' ? 'Pausado' : 'Parado');
    case 'lock': return e.state === 'locked' ? 'Trancada' : 'Destrancada';
    case 'cover': return {open: 'Aberta', closed: 'Fechada', opening: 'Abrindo', closing: 'Fechando'}[e.state] ?? e.state;
    case 'camera': case 'image': return 'Ao vivo';
    case 'scene': case 'script': case 'button': return 'Acionar';
    case 'binary_sensor': return binaryText(e);
    default: return `${e.state}${e.unit ? ` ${e.unit}` : ''}`;
    }
}

export function climateAccentTuple(e) {
    if (e?.state === 'heat' || e?.hvacAction === 'heating')
        return [251, 146, 60]; // âmbar quente
    if (e?.state === 'dry' || e?.hvacAction === 'drying')
        return [45, 212, 191]; // turquesa seco
    if (e?.state === 'fan_only' || e?.hvacAction === 'fan')
        return [148, 163, 184]; // brisa suave
    return [56, 189, 248]; // azul-gelo (cool/auto)
}

function tileOrder(e) {
    const order = {
        light: 1, climate: 2, fan: 3, humidifier: 3, switch: 4, input_boolean: 4,
        vacuum: 5, media_player: 6, lock: 7, cover: 7, camera: 8, image: 8,
        scene: 9, script: 9, button: 9, binary_sensor: 10, sensor: 11,
    };
    return order[e.domain] ?? 20;
}

// Desenha ícones vetoriais Cairo animados por tipo de dispositivo
export function paintDeviceIcon(cr, w, h, kind, ent, on, phase) {
    const s = Math.min(w, h);
    const cx = w / 2;
    const cy = h / 2;
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    if (kind === 'light') {
        const [r, g, b] = on ? lightRgbTuple(ent) : [255, 255, 255];
        const bri = on ? Math.max(0.35, (ent?.brightness ?? 100) / 100) : 0.65;
        const pulse = on ? 0.88 + 0.12 * Math.sin(phase * 2.2) : 1;

        if (on) {
            // Halo suave ao redor da lâmpada
            cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.22 * bri * pulse);
            cr.arc(cx, cy - s * 0.06, s * 0.36, 0, Math.PI * 2);
            cr.fill();

            // Raios luminosos
            cr.setLineWidth(Math.max(1.2, s * 0.06));
            cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.9 * bri * pulse);
            for (let i = 0; i < 6; i++) {
                const ang = -Math.PI * 0.88 + (i * Math.PI * 0.76) / 5;
                const r1 = s * 0.28;
                const r2 = s * (0.37 + 0.03 * Math.sin(phase * 2.2 + i));
                cr.moveTo(cx + Math.cos(ang) * r1, cy - s * 0.06 + Math.sin(ang) * r1);
                cr.lineTo(cx + Math.cos(ang) * r2, cy - s * 0.06 + Math.sin(ang) * r2);
                cr.stroke();
            }
        }

        // Bulbo
        cr.setSourceRGBA(r / 255, g / 255, b / 255, on ? 0.96 : 0.78);
        cr.arc(cx, cy - s * 0.06, s * 0.19, 0, Math.PI * 2);
        if (on)
            cr.fill();
        else {
            cr.setLineWidth(Math.max(1.4, s * 0.07));
            cr.stroke();
        }
        // Base da lâmpada
        cr.setLineWidth(Math.max(1.5, s * 0.075));
        cr.setSourceRGBA(1, 1, 1, on ? 0.9 : 0.65);
        cr.moveTo(cx - s * 0.09, cy + s * 0.19);
        cr.lineTo(cx + s * 0.09, cy + s * 0.19);
        cr.moveTo(cx - s * 0.06, cy + s * 0.27);
        cr.lineTo(cx + s * 0.06, cy + s * 0.27);
        cr.stroke();
        return;
    }

    if (kind === 'climate') {
        const [r, g, b] = on ? climateAccentTuple(ent) : [255, 255, 255];
        const a = on ? 0.96 : 0.72;
        // Corpo da evaporadora (barra arredondada no topo)
        cr.setLineWidth(Math.max(1.4, s * 0.065));
        cr.setSourceRGBA(r / 255, g / 255, b / 255, a);
        const bw = s * 0.66, bh = s * 0.24, bx = cx - bw / 2, by = cy - s * 0.30;
        cr.rectangle(bx, by, bw, bh);
        cr.stroke();
        cr.moveTo(bx + s * 0.10, by + bh - s * 0.06);
        cr.lineTo(bx + bw - s * 0.10, by + bh - s * 0.06);
        cr.stroke();

        // 3 ondas de ar animadas quando ligado
        cr.setLineWidth(Math.max(1.3, s * 0.06));
        for (let i = -1; i <= 1; i++) {
            const x0 = cx + i * s * 0.18;
            const shift = on ? ((phase * 0.9 + (i + 1) * 0.33) % 1) : 0;
            const yTop = cy + s * 0.02 + (on ? shift * s * 0.06 : 0);
            const yBot = yTop + s * 0.26;
            const wave = on ? Math.sin(phase * 3.5 + i * 1.4) * s * 0.055 : 0;
            const alpha = on ? (0.45 + 0.55 * Math.sin(shift * Math.PI)) : 0.35;
            cr.setSourceRGBA(r / 255, g / 255, b / 255, alpha);
            cr.moveTo(x0, yTop);
            cr.curveTo(x0 + wave, yTop + s * 0.09, x0 - wave, yBot - s * 0.09, x0, yBot);
            cr.stroke();
        }
        return;
    }

    if (kind === 'fan') {
        const speed = on ? Math.max(0.45, (ent?.percentage ?? 65) / 50) : 0;
        const angle = on ? phase * 3.6 * speed : 0.35;
        const r = on ? 0.40 : 1, g = on ? 0.85 : 1, b = on ? 0.98 : 1;
        cr.save();
        cr.translate(cx, cy);
        cr.rotate(angle);
        cr.setSourceRGBA(r, g, b, on ? 0.94 : 0.72);
        for (let i = 0; i < 3; i++) {
            cr.save();
            cr.rotate((i * Math.PI * 2) / 3);
            cr.moveTo(0, 0);
            cr.curveTo(s * 0.14, -s * 0.10, s * 0.16, -s * 0.34, 0, -s * 0.36);
            cr.curveTo(-s * 0.11, -s * 0.32, -s * 0.08, -s * 0.10, 0, 0);
            cr.fill();
            cr.restore();
        }
        cr.setSourceRGBA(1, 1, 1, on ? 1 : 0.85);
        cr.arc(0, 0, s * 0.075, 0, Math.PI * 2);
        cr.fill();
        cr.restore();
        return;
    }

    if (kind === 'purifier') {
        const r = on ? 0.20 : 1, g = on ? 0.86 : 1, b = on ? 0.65 : 1;
        // 3 linhas de fluxo de ar ondulando + partículas purificadas subindo
        cr.setLineWidth(Math.max(1.3, s * 0.06));
        for (let i = -1; i <= 1; i++) {
            const x = cx + i * s * 0.18;
            const wave = on ? Math.sin(phase * 3.0 + i * 1.5) * s * 0.06 : 0;
            cr.setSourceRGBA(r, g, b, on ? 0.88 : 0.55);
            cr.moveTo(x, cy + s * 0.28);
            cr.curveTo(x - wave, cy + s * 0.08, x + wave, cy - s * 0.08, x, cy - s * 0.24);
            cr.stroke();
        }
        if (on) {
            for (let i = 0; i < 3; i++) {
                const p = (phase * 0.55 + i * 0.33) % 1;
                const px = cx + (i - 1) * s * 0.20 + Math.sin(phase * 2.5 + i * 2) * s * 0.05;
                const py = cy + s * 0.28 - p * s * 0.58;
                const pa = Math.sin(p * Math.PI);
                cr.setSourceRGBA(0.65, 1, 0.88, pa * 0.95);
                cr.arc(px, py, s * 0.055, 0, Math.PI * 2);
                cr.fill();
            }
        }
        return;
    }

    if (kind === 'vacuum') {
        const r = on ? 0.68 : 1, g = on ? 0.55 : 1, b = on ? 1.0 : 1;
        cr.setLineWidth(Math.max(1.5, s * 0.07));
        cr.setSourceRGBA(r, g, b, on ? 0.92 : 0.72);
        cr.arc(cx, cy, s * 0.28, 0, Math.PI * 2);
        cr.stroke();
        cr.arc(cx, cy, s * 0.08, 0, Math.PI * 2);
        cr.fill();
        if (on) {
            const a = phase * 3.2;
            cr.setSourceRGBA(r, g, b, 0.95);
            cr.arc(cx, cy, s * 0.37, a, a + Math.PI * 0.65);
            cr.stroke();
        }
        return;
    }

    if (kind === 'media') {
        const r = on ? 0.75 : 1, g = on ? 0.45 : 1, b = on ? 0.98 : 1;
        cr.setLineWidth(Math.max(2.2, s * 0.11));
        cr.setSourceRGBA(r, g, b, on ? 0.96 : 0.70);
        for (let i = -1; i <= 1; i++) {
            const x = cx + i * s * 0.20;
            const hBar = on
                ? s * (0.16 + 0.22 * (0.5 + 0.5 * Math.sin(phase * 5.0 + i * 1.9)))
                : s * (i === 0 ? 0.24 : 0.14);
            cr.moveTo(x, cy + hBar);
            cr.lineTo(x, cy - hBar);
            cr.stroke();
        }
    }
}

// Barra de intensidade/velocidade em Cairo: sempre respeita 100% da largura real do tile sem nunca vazar
export function paintLevelBar(cr, w, h, pct, rgb) {
    const safePct = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    const rad = h / 2;
    const fillW = Math.max(h, (w * safePct) / 100);
    const drawPill = (x, y, bw, bh) => {
        const r = Math.min(rad, bw / 2);
        cr.newPath();
        cr.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
        cr.arc(x + bw - r, y + r, r, -Math.PI / 2, Math.PI / 2);
        cr.closePath();
    };
    cr.setSourceRGBA(1, 1, 1, 0.16);
    drawPill(0, 0, w, h);
    cr.fill();
    if (safePct > 0) {
        const [r, g, b] = rgb;
        cr.setSourceRGBA(r / 255, g / 255, b / 255, 0.95);
        drawPill(0, 0, Math.min(w, fillW), h);
        cr.fill();
    }
}

function pixbufToContent(bytes) {
    const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
    const pb = GdkPixbuf.Pixbuf.new_from_stream(stream, null);
    stream.close(null);
    const image = new St.ImageContent({preferred_width: pb.get_width(), preferred_height: pb.get_height()});
    image.set_bytes(global.stage.context.get_backend().get_cogl_context(), pb.read_pixel_bytes(),
        pb.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        pb.get_width(), pb.get_height(), pb.get_rowstride());
    return image;
}

export const CasaApplet = GObject.registerClass(
class CasaApplet extends Applet {
    _init(ctx) {
        super._init('casa', 'Casa');
        this._ctx = ctx;
        this._settings = ctx.settings;
        this._client = new HaClient();
        this._states = new Map();
        this._areas = {};
        this._tiles = new Map();
        this._animatedTiles = [];
        this._cameraImgs = new Map();
        this._detail = null;
        this._destroyed = false;
        this._pollId = 0;
        this._animId = 0;
        this._animPhase = 0;
        this._busy = false;
        this._failed = null;

        const files = ctx.extensionDir.get_child('assets').get_child('casa');
        this._iconCache = new Map();
        this._iconDir = files;

        this._icon = new St.Icon({style_class: 'system-status-icon', gicon: this._gicon('home')});
        this._iconBox.add_child(this._icon);

        this.menu.box.add_style_class_name('casa-menu');
        this._settings.connectObject(
            'changed::casa-cards', () => this._rebuild(),
            'changed::casa-names', () => this._rebuild(),
            'changed::casa-columns', () => this._rebuild(),
            this);

        this._card = this.addWidget(new MenuCard({
            iconName: 'dialog-information-symbolic', title: 'Casa', detail: 'Carregando…', withRefresh: true}));
        this._card.setIcon(this._gicon('home'));
        this._card.connect('refresh-clicked', () => this.refresh());
        this._lightsOffAction = this._card.addAction('weather-clear-night-symbolic', 'Apagar todas as luzes', () => this._allLightsOff());
        this._lightsOffAction.visible = false;
        if (this._ctx.openPrefs) {
            this._card.addAction('emblem-system-symbolic', 'Configurações da Casa', () => {
                this.menu.close(false);
                this._ctx.openPrefs?.();
            });
        }

        // Filtro rápido elegante: Todos · Ligados · Luzes · Clima
        this._casaFilter = 'all';
        this._casaFilterRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true, visible: false});
        this._casaFilterRow.layout_manager.homogeneous = true;
        this._casaFilterBtns = new Map();
        for (const [id, lbl] of [['all', 'Todos'], ['on', 'Ligados'], ['lights', 'Luzes'], ['air', 'Clima']]) {
            const b = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === 'all' ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._casaFilter = id;
                for (const [k, btn] of this._casaFilterBtns) {
                    if (k === id) btn.add_style_class_name('sd-cc-pill-on');
                    else btn.remove_style_class_name('sd-cc-pill-on');
                }
                this._sync(true);
            });
            this._casaFilterRow.add_child(b);
            this._casaFilterBtns.set(id, b);
        }
        this.addWidget(this._casaFilterRow);

        this._main = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._content.add_child(this._main);
        this._detailBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, visible: false});
        this._content.add_child(this._detailBox);

        this._rebuild();
        this._bgId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            if (!this.menu.isOpen)
                this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._bgFirst = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            this._bgFirst = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _gicon(name) {
        if (!this._iconCache.has(name)) {
            const f = this._iconDir.get_child(`casa-${name}-symbolic.svg`);
            this._iconCache.set(name, new Gio.FileIcon({file: f}));
        }
        return this._iconCache.get(name);
    }

    get _cards() {
        return this._settings.get_strv('casa-cards');
    }

    _name(e) {
        try {
            const custom = JSON.parse(this._settings.get_string('casa-names'));
            if (custom[e.id])
                return custom[e.id];
        } catch (_e) { /* sem nomes próprios */ }
        return e.name;
    }

    onOpen() {
        this.refresh();
        this._startPoll();
        this._syncAnimationLoop();
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen) {
            this._stopPoll();
            this._stopAnimationLoop();
            this._closeDetail();
        } else {
            this._syncAnimationLoop();
        }
    }

    _startPoll() {
        this._stopPoll();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_OPEN_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPoll() {
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._pollId = 0;
    }

    _syncAnimationLoop() {
        const hasActive = this.menu.isOpen && !this._destroyed &&
            this._animatedTiles.some(t => t.isActive());
        if (!hasActive) {
            this._stopAnimationLoop();
            return;
        }
        if (this._animId)
            return;
        this._animId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            if (this._destroyed || !this.menu.isOpen) {
                this._animId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._animPhase += 0.09;
            let any = false;
            for (const t of this._animatedTiles) {
                if (t.isActive()) {
                    any = true;
                    t.queueRepaint();
                }
            }
            if (!any) {
                this._animId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopAnimationLoop() {
        if (this._animId) {
            GLib.source_remove(this._animId);
            this._animId = 0;
        }
    }

    async refresh() {
        if (this._busy || this._destroyed)
            return;
        if (!loadConfig()) {
            this._showSetup();
            return;
        }
        this._busy = true;
        try {
            const all = await this._client.states();
            if (this._destroyed)
                return;
            this._failed = null;
            this._states = new Map(all.map(e => [e.id, e]));
            if (!this._deviceMap || !Object.keys(this._deviceMap).length) {
                const subIds = all
                    .filter(e => ['vacuum', 'climate', 'light', 'lock', 'cover', 'fan', 'media_player',
                        'camera', 'switch', 'input_boolean', 'scene', 'script', 'button', 'binary_sensor', 'sensor'].includes(e.domain))
                    .map(e => e.id);
                this._client.deviceInfo(subIds).then(info => {
                    if (this._destroyed) return;
                    this._deviceMap = info;
                    const areas = {};
                    for (const [id, m] of Object.entries(info)) {
                        if (m.area) areas[id] = m.area;
                    }
                    this._areas = areas;
                });
            }
            this._sync();
        } catch (e) {
            if (this._destroyed)
                return;
            this._failed = e.message;
            this._card.setDetail(`Sem conexão: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    _showSetup() {
        this._stopAnimationLoop();
        this._main.destroy_all_children();
        this._body = null;
        this._scroll = null;
        this._signature = null;
        this._tiles.clear();
        this._animatedTiles = [];
        this._card.setDetail('Não configurado');
        const label = new St.Label({
            text: 'Informe o endereço e o token do Home Assistant em Configurações do ShellDeck → Casa.',
            style_class: 'casa-empty', x_expand: true});
        label.clutter_text.line_wrap = true;
        this._main.add_child(label);
        const btn = new St.Button({label: 'Abrir configurações', style_class: 'button casa-pill', x_align: Clutter.ActorAlign.CENTER});
        btn.connect('clicked', () => { this.menu.close(false); this._ctx.openPrefs?.(); });
        this._main.add_child(btn);
    }

    // ---------------- grade de botões ----------------
    _rebuild() {
        if (this._destroyed)
            return;
        this._closeDetail();
        this._stopAnimationLoop();
        this._main.destroy_all_children();
        this._body = null;
        this._scroll = null;
        this._signature = null;
        this._tiles.clear();
        this._animatedTiles = [];
        this._cameraImgs.clear();
        const cards = this._cards;
        if (!loadConfig()) {
            this._showSetup();
            return;
        }
        if (!cards.length) {
            this._card.setDetail('Nenhum cartão');
            const label = new St.Label({
                text: 'Escolha os dispositivos em Configurações do ShellDeck → Casa.',
                style_class: 'casa-empty', x_expand: true});
            this._main.add_child(label);
            return;
        }
        const scroll = new St.ScrollView({
            style_class: 'casa-scroll meny-thin-scroll', x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true});
        const scenes = cards.filter(id => id.startsWith('scene.') || id.startsWith('script.'));
        if (scenes.length) {
            const srow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
            for (const id of scenes.slice(0, 5)) {
                const b = new St.Button({style_class: 'button sd-cc-pill', can_focus: true, label: this._sceneName(id)});
                b.connect('clicked', () => this._act(id.split('.')[0], 'turn_on', id));
                srow.add_child(b);
            }
            this._main.add_child(srow);
        }
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-body'});
        scroll.set_child(this._body);
        this._scroll = scroll;
        this._main.add_child(scroll);
        this._sync(true);
    }

    _filterEntities(known) {
        // Cenas já ficam na barra rápida no topo
        const base = known.filter(e => e.domain !== 'scene' && e.domain !== 'script');
        switch (this._casaFilter) {
        case 'on': return base.filter(isOn);
        case 'lights': return base.filter(e => e.domain === 'light');
        case 'air': return base.filter(e => {
            const k = tileKind(e);
            return k === 'climate' || k === 'fan' || k === 'purifier';
        });
        default: return base;
        }
    }

    _sync(force = false) {
        const cards = this._cards;
        const known = cards.map(id => this._states.get(id)).filter(Boolean);
        const on = known.filter(isOn).length;
        this._card.setActive(!this._failed && on > 0);
        this._card.setDetail(this._failed ? `Sem conexão: ${this._failed}` :
            (on ? `${on} ${on === 1 ? 'ligado' : 'ligados'}` : 'Tudo desligado'));
        if (this._casaFilterRow)
            this._casaFilterRow.visible = known.length > 0;
        const onBtn = this._casaFilterBtns?.get('on');
        if (onBtn)
            onBtn.label = on > 0 ? `Ligados (${on})` : 'Ligados';
        this._icon.opacity = on ? 255 : 190;

        // Alarme de fumaça/gás
        const alarms = known.filter(e => isSafety(e) && e.state === 'on' && e.deviceClass !== 'connectivity');
        if (alarms.length)
            this._icon.add_style_class_name('casa-bar-alert');
        else
            this._icon.remove_style_class_name('casa-bar-alert');
        this._alarmed ??= new Set();
        for (const e of alarms) {
            if (!this._alarmed.has(e.id)) {
                this._alarmed.add(e.id);
                this._alert(this._name(e), 'Alerta no detector!');
            }
        }
        for (const id of [...this._alarmed]) {
            if (!alarms.some(e => e.id === id))
                this._alarmed.delete(id);
        }

        if (!this._body) {
            if (loadConfig() && cards.length)
                this._rebuild();
            return;
        }
        const shown = this._filterEntities(known).sort((a, b) => tileOrder(a) - tileOrder(b));
        const signature = `${this._casaFilter}|` + shown.map(e => e.id).join(',') + `|${known.length}`;
        if (force || signature !== this._signature || (shown.length && !this._body.get_n_children())) {
            this._signature = signature;
            this._buildGrid(shown);
        }
        for (const [id, t] of this._tiles)
            t.update(this._states.get(id));
        this._updateLightsOff();
        this._detail?.update?.(this._states.get(this._detail.id));
        this._refreshCameras();
        this._syncAnimationLoop();
    }

    _buildGrid(entities) {
        if (!this._body)
            return;
        const cols = Math.max(2, Math.min(3, this._settings.get_int('casa-columns') || 2));
        this._body.destroy_all_children();
        this._tiles.clear();
        this._animatedTiles = [];
        this._cameraImgs.clear();
        if (!entities.length) {
            const msg = this._casaFilter === 'on' ? 'Nenhum dispositivo ligado no momento.'
                : this._casaFilter === 'lights' ? 'Nenhuma luz configurada.'
                : this._casaFilter === 'air' ? 'Nenhum aparelho de clima ou ar configurado.'
                : 'Nenhum dispositivo disponível.';
            this._body.add_child(new St.Label({text: msg, style_class: 'sd-devports-empty'}));
            return;
        }
        const gap = 8;
        const tileW = Math.floor((MENU_INNER_W - (cols - 1) * gap) / cols);
        const layout = new Clutter.GridLayout({column_spacing: gap, row_spacing: gap});
        const grid = new St.Widget({layout_manager: layout, x_expand: true, style_class: 'casa-grid'});
        let col = 0, row = 0;
        for (const e of entities) {
            const wide = e.domain === 'camera' || e.domain === 'image';
            const span = wide ? Math.min(2, cols) : 1;
            if (col + span > cols) {
                col = 0;
                row++;
            }
            const tile = this._makeTile(e);
            tile.actor.set_width(tileW * span + gap * (span - 1));
            layout.attach(tile.actor, col, row, span, 1);
            this._tiles.set(e.id, tile);
            if (tile.isAnimated)
                this._animatedTiles.push(tile);
            col += span;
            if (col >= cols) {
                col = 0;
                row++;
            }
        }
        this._body.add_child(grid);
        const rows = Math.max(1, row + (col > 0 ? 1 : 0));
        this._scroll.style = `max-height: ${Math.min(500, rows * 116 + 24)}px;`;
    }

    _alert(title, body) {
        try {
            if (!this._alertSource) {
                this._alertSource = new MessageTray.Source({title: 'Casa', iconName: 'dialog-warning-symbolic'});
                this._alertSource.connect('destroy', () => (this._alertSource = null));
                Main.messageTray.add(this._alertSource);
            }
            const n = new MessageTray.Notification({source: this._alertSource, title, body,
                iconName: 'dialog-warning-symbolic', urgency: MessageTray.Urgency.CRITICAL});
            this._alertSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] alerta da casa: ${e.message}`);
        }
    }

    _sceneName(id) {
        const e = this._states.get(id);
        return e ? this._name(e) : id.split('.')[1].replace(/_/g, ' ');
    }

    _updateLightsOff() {
        if (!this._lightsOffAction)
            return;
        const any = this._cards.some(id => id.startsWith('light.') && this._states.get(id)?.state === 'on');
        this._lightsOffAction.visible = any;
    }

    async _allLightsOff() {
        const ids = this._cards.filter(id => id.startsWith('light.') && this._states.get(id)?.state === 'on');
        if (ids.length)
            await this._act('light', 'turn_off', ids.join(','));
    }

    _deviceSubEntities(entityId, includeHidden = false) {
        const meta = this._deviceMap?.[entityId];
        if (!meta?.deviceId)
            return [];
        const hidden = new Set(this._settings.get_strv('casa-hidden-subentities') ?? []);
        const SUB_DOMAINS = new Set(['switch', 'input_boolean', 'button', 'fan', 'light', 'sensor', 'binary_sensor']);
        const out = [];
        for (const [id, ent] of this._states) {
            if (id === entityId || !SUB_DOMAINS.has(ent.domain))
                continue;
            if (this._deviceMap?.[id]?.deviceId !== meta.deviceId)
                continue;
            if (!includeHidden && hidden.has(id))
                continue;
            out.push(ent);
        }
        const rank = d => (d === 'switch' || d === 'input_boolean' ? 0 : (d === 'button' ? 1 : 2));
        out.sort((a, b) => rank(a.domain) - rank(b.domain) || a.name.localeCompare(b.name, 'pt-BR'));
        return out;
    }

    // ---------------- botão / tile elegante ----------------
    _makeTile(e) {
        const wide = e.domain === 'camera' || e.domain === 'image';
        const kind = tileKind(e);
        const animated = isAnimatedKind(kind);
        const hasTune = DETAIL_DOMAINS.has(e.domain) || this._deviceSubEntities(e.id, true).length > 0;
        let curEnt = e;
        let curOn = isOn(e);

        const actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'casa-tile',
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        let image = null;
        if (wide) {
            image = new St.Widget({style_class: 'casa-camera', x_expand: true, height: 92,
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT});
            actor.add_child(image);
            this._cameraImgs.set(e.id, image);
        }

        // Linha superior: ícone (Cairo animado ou simbólico) + botão discreto de ajustes (cor/brilho/temp/modos)
        const topRow = new St.BoxLayout({x_expand: true, style_class: 'casa-tile-top'});
        const iconWrap = new St.Bin({style_class: 'casa-icon', y_align: Clutter.ActorAlign.CENTER});
        let animArea = null;
        let staticIcon = null;
        if (animated) {
            animArea = new St.DrawingArea({width: 32, height: 32});
            animArea.connect('repaint', area => {
                const cr = area.get_context();
                try {
                    const [w, h] = area.get_surface_size();
                    paintDeviceIcon(cr, w, h, kind, curEnt, curOn, this._animPhase);
                } finally {
                    cr.$dispose();
                }
            });
            iconWrap.set_child(animArea);
        } else {
            staticIcon = new St.Icon({gicon: this._gicon(ICON_FOR[e.domain] ?? 'switch'), icon_size: 16});
            iconWrap.set_child(staticIcon);
        }
        topRow.add_child(iconWrap);

        // Espaçador + micro-controles (ou botão de ajuste)
        const rightTop = new St.BoxLayout({
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'casa-tile-actions',
        });

        // Para ar-condicionado: mini botões − / + direto no tile quando ligado!
        let tempMinus = null;
        let tempPlus = null;
        if (e.domain === 'climate') {
            tempMinus = new St.Button({
                label: '−',
                style_class: 'casa-mini-btn',
                can_focus: true,
                visible: false,
            });
            tempMinus.connect('clicked', () => {
                const cur = this._states.get(e.id) ?? curEnt;
                const step = cur.step || 1;
                this._act('climate', 'set_temperature', e.id, {temperature: (cur.target ?? 24) - step});
            });
            tempPlus = new St.Button({
                label: '+',
                style_class: 'casa-mini-btn',
                can_focus: true,
                visible: false,
            });
            tempPlus.connect('clicked', () => {
                const cur = this._states.get(e.id) ?? curEnt;
                const step = cur.step || 1;
                this._act('climate', 'set_temperature', e.id, {temperature: (cur.target ?? 24) + step});
            });
            rightTop.add_child(tempMinus);
            rightTop.add_child(tempPlus);
        }

        let tuneBtn = null;
        if (hasTune) {
            tuneBtn = new St.Button({
                style_class: 'casa-tune-btn',
                can_focus: true,
                accessible_name: 'Ajustar dispositivo',
                child: new St.Icon({icon_name: 'view-more-horizontal-symbolic', icon_size: 13}),
            });
            tuneBtn.connect('clicked', () => this._openDetail(this._states.get(e.id) ?? curEnt));
            rightTop.add_child(tuneBtn);
        }
        topRow.add_child(rightTop);
        actor.add_child(topRow);

        // Área clicável principal (nome + estado + cômodo)
        const infoBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'casa-tile-info',
        });
        const nameLbl = new St.Label({style_class: 'casa-name'});
        nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const metaRow = new St.BoxLayout({x_expand: true, style_class: 'casa-tile-meta'});
        const stateLbl = new St.Label({style_class: 'casa-state', x_expand: true});
        stateLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const roomLbl = new St.Label({style_class: 'casa-room'});
        roomLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        metaRow.add_child(stateLbl);
        metaRow.add_child(roomLbl);
        infoBox.add_child(nameLbl);
        infoBox.add_child(metaRow);
        actor.add_child(infoBox);

        // Barra luminosa de intensidade em Cairo (nunca vaza da largura do tile)
        let barArea = null;
        let barPct = 0;
        let barRgb = [255, 255, 255];
        if (e.domain === 'light' || e.domain === 'fan' || e.domain === 'humidifier') {
            barArea = new St.DrawingArea({
                height: 4,
                x_expand: true,
                style_class: 'casa-level-bar',
                visible: false,
            });
            barArea.connect('repaint', area => {
                const cr = area.get_context();
                try {
                    const [w, h] = area.get_surface_size();
                    if (w > 2 && h > 0)
                        paintLevelBar(cr, w, h, barPct, barRgb);
                } finally {
                    cr.$dispose();
                }
            });
            actor.add_child(barArea);
        }

        // Clique esquerdo no tile alterna liga/desliga; clique direito abre ajustes
        actor.connect('button-release-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if ((tuneBtn && tuneBtn.contains(target)) ||
                (tempMinus && tempMinus.contains(target)) ||
                (tempPlus && tempPlus.contains(target)))
                return Clutter.EVENT_PROPAGATE;
            const cur = this._states.get(e.id) ?? curEnt;
            const btn = ev.get_button();
            if (btn === 3) {
                this._openDetail(cur);
                return Clutter.EVENT_STOP;
            }
            if (btn === 1) {
                this._toggle(cur);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const tile = {
            actor,
            isAnimated: animated,
            isActive: () => curOn && !curEnt?.unavailable,
            queueRepaint: () => animArea?.queue_repaint(),
            update: ent => {
                curEnt = ent ?? e;
                curOn = ent ? isOn(ent) : false;
                nameLbl.text = this._name(curEnt);
                stateLbl.text = stateText(ent);
                roomLbl.text = this._areas[curEnt.id] ?? '';

                for (const [cls, v] of [
                    ['casa-on', curOn],
                    ['casa-off', !curOn],
                    ['casa-unavailable', !ent || ent.unavailable],
                    ['casa-light', curEnt.domain === 'light'],
                    ['casa-alert', ent && isSafety(ent) && ent.state === 'on'],
                ]) {
                    if (v) actor.add_style_class_name(cls);
                    else actor.remove_style_class_name(cls);
                }

                // Estilização dinâmica por estado real
                if (curOn && kind === 'light') {
                    const [r, g, b] = lightRgbTuple(curEnt);
                    const rawBri = Number.isFinite(curEnt.brightness) ? curEnt.brightness : 100;
                    const pct = Math.max(8, Math.min(100, rawBri));
                    const bgA = (0.14 + (pct / 100) * 0.20).toFixed(2);
                    const bdA = (0.34 + (pct / 100) * 0.30).toFixed(2);
                    actor.set_style(`background-color: rgba(${r}, ${g}, ${b}, ${bgA}); border-color: rgba(${r}, ${g}, ${b}, ${bdA});`);
                    iconWrap.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.22);`);
                    if (barArea) {
                        barPct = rawBri;
                        barRgb = [r, g, b];
                        barArea.visible = true;
                        barArea.queue_repaint();
                    }
                } else if (curOn && kind === 'climate') {
                    const [r, g, b] = climateAccentTuple(curEnt);
                    actor.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.20); border-color: rgba(${r}, ${g}, ${b}, 0.46);`);
                    iconWrap.set_style(`background-color: rgba(${r}, ${g}, ${b}, 0.22);`);
                    if (barArea)
                        barArea.visible = false;
                } else if (curOn && kind === 'purifier') {
                    actor.set_style('background-color: rgba(52, 211, 153, 0.18); border-color: rgba(52, 211, 153, 0.44);');
                    iconWrap.set_style('background-color: rgba(52, 211, 153, 0.22);');
                    if (barArea) {
                        barArea.visible = Number.isFinite(curEnt.percentage);
                        barPct = Number.isFinite(curEnt.percentage) ? curEnt.percentage : 0;
                        barRgb = [52, 211, 153];
                        if (barArea.visible)
                            barArea.queue_repaint();
                    }
                } else if (curOn && kind === 'fan') {
                    actor.set_style('background-color: rgba(100, 210, 255, 0.18); border-color: rgba(100, 210, 255, 0.44);');
                    iconWrap.set_style('background-color: rgba(100, 210, 255, 0.22);');
                    if (barArea) {
                        barArea.visible = Number.isFinite(curEnt.percentage);
                        barPct = Number.isFinite(curEnt.percentage) ? curEnt.percentage : 0;
                        barRgb = [100, 210, 255];
                        if (barArea.visible)
                            barArea.queue_repaint();
                    }
                } else if (curOn && (kind === 'vacuum' || kind === 'media')) {
                    actor.set_style('background-color: rgba(191, 90, 242, 0.18); border-color: rgba(191, 90, 242, 0.44);');
                    iconWrap.set_style('background-color: rgba(191, 90, 242, 0.22);');
                    if (barArea)
                        barArea.visible = false;
                } else {
                    actor.set_style(null);
                    iconWrap.set_style(null);
                    if (barArea)
                        barArea.visible = false;
                }

                if (tempMinus && tempPlus) {
                    const showTemp = curOn && curEnt.target != null;
                    tempMinus.visible = showTemp;
                    tempPlus.visible = showTemp;
                }
                animArea?.queue_repaint();
            },
        };
        tile.update(e);
        return tile;
    }

    async _toggle(e) {
        const svc = {
            light: 'toggle', switch: 'toggle', fan: 'toggle', humidifier: 'toggle',
            input_boolean: 'toggle', cover: 'toggle',
            climate: e.state === 'off' ? 'turn_on' : 'turn_off',
            vacuum: e.state === 'cleaning' || e.state === 'returning' ? 'pause' : 'start',
            lock: e.state === 'locked' ? 'unlock' : 'lock',
            media_player: 'media_play_pause', scene: 'turn_on', script: 'turn_on', button: 'press',
        }[e.domain];
        if (!svc) {
            if (e.domain === 'camera' || e.domain === 'image')
                this._openDetail(e);
            return;
        }
        await this._act(e.domain, svc, e.id);
    }

    async _act(domain, service, entityId, extra = {}) {
        let ok = false;
        try {
            ok = await this._client.call(domain, service, entityId, extra);
        } catch (_e) { /* trata abaixo */ }
        if (this._destroyed)
            return false;
        if (!ok)
            this._card.setDetail('O Home Assistant não respondeu');
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 650, () => {
            if (!this._destroyed)
                this.refresh();
            return GLib.SOURCE_REMOVE;
        });
        return ok;
    }

    // ---------------- câmeras ----------------
    async _refreshCameras() {
        for (const [id, actor] of this._cameraImgs) {
            if (this._cameraBusy?.has(id))
                continue;
            (this._cameraBusy ??= new Set()).add(id);
            try {
                const bytes = await this._client.cameraImage(id);
                if (bytes && !this._destroyed && actor.get_stage())
                    actor.content = pixbufToContent(bytes);
            } catch (e) { console.error(`[meny] câmera ${id}: ${e.message}`); } finally {
                this._cameraBusy.delete(id);
            }
        }
    }

    // ---------------- ajustes de um dispositivo (cor, brilho, temp, velocidade) ----------------
    _openDetail(e) {
        this._closeDetail();
        const d = this._buildDetail(e);
        this._detail = d;
        this._detailBox.add_child(d.actor);
        this._main.visible = false;
        this._detailBox.visible = true;
    }

    _closeDetail() {
        if (!this._detail)
            return;
        this._detail.destroy?.();
        this._detailBox.destroy_all_children();
        this._detail = null;
        this._detailBox.visible = false;
        this._main.visible = true;
    }

    _pill(label, cb, active = false) {
        const b = new St.Button({label, style_class: 'button casa-pill', can_focus: true});
        if (active)
            b.add_style_class_name('casa-pill-on');
        b.connect('clicked', cb);
        return b;
    }

    _slider(value, onCommit) {
        const s = new Slider(value);
        s.x_expand = true;
        s.add_style_class_name('casa-slider');
        s.connect('drag-begin', () => (s._dragging = true));
        s.connect('drag-end', () => {
            s._dragging = false;
            onCommit(s.value);
        });
        return s;
    }

    _buildDetail(e) {
        const root = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-detail'});
        const head = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-head'});
        const back = new St.Button({style_class: 'icon-button casa-back', can_focus: true,
            child: new St.Icon({icon_name: 'go-previous-symbolic', icon_size: 16})});
        back.connect('clicked', () => this._closeDetail());
        head.add_child(back);
        const titles = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const title = new St.Label({text: this._name(e), style_class: 'casa-detail-title'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const sub = new St.Label({text: stateText(e), style_class: 'casa-state'});
        titles.add_child(title);
        titles.add_child(sub);
        head.add_child(titles);
        root.add_child(head);

        const body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-detail-body'});
        root.add_child(body);
        const row = () => {
            const r = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
            body.add_child(r);
            return r;
        };
        const sliders = [];
        const id = e.id;
        const power = (label, on) => {
            const r = row();
            r.add_child(this._pill(label, () => this._toggle(this._states.get(id) ?? e), on));
            return r;
        };
        let camera = null;
        let tempLbl = null;

        switch (e.domain) {
        case 'light': {
            power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e));
            body.add_child(new St.Label({text: 'Intensidade', style_class: 'casa-detail-label'}));
            const s = this._slider((e.brightness ?? 100) / 100, v =>
                this._act('light', 'turn_on', id, {brightness_pct: Math.max(1, Math.round(v * 100))}));
            body.add_child(s);
            sliders.push([s, ent => (ent.brightness ?? 100) / 100]);

            const supportsTemp = !e.colorModes.length || e.colorModes.some(m => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'color_temp'].includes(m));
            if (supportsTemp) {
                body.add_child(new St.Label({text: 'Temperatura & Cor', style_class: 'casa-detail-label'}));
                const r = row();
                for (const [label, k] of [['Quente', 2700], ['Neutra', 4000], ['Fria', 6500]])
                    r.add_child(this._pill(label, () => this._act('light', 'turn_on', id, {color_temp_kelvin: k})));
                if (e.colorModes.some(m => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m))) {
                    const sw1 = row();
                    const sw2 = row();
                    COLORS.forEach((hs, idx) => {
                        const b = new St.Button({style_class: 'casa-swatch', can_focus: true,
                            style: `background-color: ${hsToRgb(hs[0], hs[1])};`});
                        b.connect('clicked', () => this._act('light', 'turn_on', id, {hs_color: hs}));
                        (idx < 5 ? sw1 : sw2).add_child(b);
                    });
                }
            }
            break;
        }
        case 'climate': {
            const r = row();
            r.add_child(this._pill('−', () => this._act('climate', 'set_temperature', id,
                {temperature: (this._states.get(id)?.target ?? e.target ?? 24) - e.step})));
            tempLbl = new St.Label({text: e.target != null ? `${fmt(e.target)}°` : '—', style_class: 'casa-temp',
                x_expand: true, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            r.add_child(tempLbl);
            r.add_child(this._pill('+', () => this._act('climate', 'set_temperature', id,
                {temperature: (this._states.get(id)?.target ?? e.target ?? 24) + e.step})));
            if (e.current != null)
                body.add_child(new St.Label({text: `Ambiente: ${fmt(e.current)}°`, style_class: 'casa-state'}));
            const modes = row();
            for (const m of e.modes) {
                modes.add_child(this._pill(HVAC[m] ?? m, () => this._act('climate', 'set_hvac_mode', id, {hvac_mode: m}),
                    e.state === m));
            }
            break;
        }
        case 'fan': case 'humidifier': {
            power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e));
            if (e.domain === 'fan' && e.percentage !== null) {
                body.add_child(new St.Label({text: 'Velocidade', style_class: 'casa-detail-label'}));
                const s = this._slider((e.percentage ?? 50) / 100, v =>
                    this._act('fan', 'set_percentage', id, {percentage: Math.max(0, Math.round(v * 100))}));
                body.add_child(s);
                sliders.push([s, ent => (ent.percentage ?? 0) / 100]);
            }
            if (e.presetModes.length) {
                body.add_child(new St.Label({text: 'Modo', style_class: 'casa-detail-label'}));
                const r = row();
                for (const m of e.presetModes)
                    r.add_child(this._pill(FAN[m.toLowerCase()] ?? m, () => this._act(e.domain, 'set_preset_mode', id, {preset_mode: m}), e.preset === m));
            }
            break;
        }
        case 'vacuum': {
            const r = row();
            r.add_child(this._pill('Iniciar', () => this._act('vacuum', 'start', id)));
            r.add_child(this._pill('Pausar', () => this._act('vacuum', 'pause', id)));
            const r2 = row();
            r2.add_child(this._pill('Voltar à base', () => this._act('vacuum', 'return_to_base', id)));
            r2.add_child(this._pill('Localizar', () => this._act('vacuum', 'locate', id)));
            break;
        }
        case 'media_player': {
            const info = new St.Label({text: e.mediaTitle ? `${e.mediaTitle}${e.mediaArtist ? ` — ${e.mediaArtist}` : ''}` : 'Nada tocando',
                style_class: 'casa-state'});
            info.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            body.add_child(info);
            const r = row();
            r.add_child(this._pill('⏮', () => this._act('media_player', 'media_previous_track', id)));
            r.add_child(this._pill(e.state === 'playing' ? 'Pausar' : 'Tocar', () => this._act('media_player', 'media_play_pause', id), e.state === 'playing'));
            r.add_child(this._pill('⏭', () => this._act('media_player', 'media_next_track', id)));
            if (e.volume !== null) {
                body.add_child(new St.Label({text: 'Volume', style_class: 'casa-detail-label'}));
                const s = this._slider(e.volume, v => this._act('media_player', 'volume_set', id, {volume_level: Math.round(v * 100) / 100}));
                body.add_child(s);
                sliders.push([s, ent => ent.volume ?? 0]);
            }
            break;
        }
        case 'camera': case 'image': {
            camera = new St.Widget({style_class: 'casa-camera casa-camera-big', x_expand: true, height: 220,
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT});
            body.add_child(camera);
            this._cameraImgs.set(id, camera);
            this._refreshCameras();
            this._liveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                this._refreshCameras();
                return GLib.SOURCE_CONTINUE;
            });
            break;
        }
        case 'lock': power(e.state === 'locked' ? 'Destrancar' : 'Trancar', e.state !== 'locked'); break;
        case 'cover': {
            const r = row();
            r.add_child(this._pill('Abrir', () => this._act('cover', 'open_cover', id)));
            r.add_child(this._pill('Parar', () => this._act('cover', 'stop_cover', id)));
            r.add_child(this._pill('Fechar', () => this._act('cover', 'close_cover', id)));
            break;
        }
        case 'switch': case 'input_boolean': power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e)); break;
        default:
            body.add_child(new St.Label({text: stateText(e), style_class: 'casa-detail-big'}));
        }

        // Configurações e sub-entidades vinculadas ao mesmo aparelho físico (com botão para ocultar cada uma)
        const devName = this._deviceMap?.[id]?.deviceName || this._name(e);
        const allDeviceSubs = this._deviceSubEntities(id, true);
        if (allDeviceSubs.length > 0) {
            let showHidden = false;
            const subHdr = new St.BoxLayout({x_expand: true, style: 'spacing: 6px; padding-top: 8px;'});
            subHdr.add_child(new St.Label({
                text: 'Configurações do aparelho',
                style_class: 'casa-detail-label',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const toggleHiddenBtn = new St.Button({
                label: '',
                style_class: 'button casa-pill',
                can_focus: true,
                visible: false,
            });
            subHdr.add_child(toggleHiddenBtn);
            body.add_child(subHdr);

            const subScroll = new St.ScrollView({
                x_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                style_class: 'meny-thin-scroll',
                style: 'max-height: 220px;',
            });
            const subList = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style: 'spacing: 5px;',
            });
            subScroll.set_child(subList);
            body.add_child(subScroll);

            const renderSubs = () => {
                subList.destroy_all_children();
                const hiddenSet = new Set(this._settings.get_strv('casa-hidden-subentities') ?? []);
                const hiddenCount = allDeviceSubs.filter(s => hiddenSet.has(s.id)).length;
                toggleHiddenBtn.visible = hiddenCount > 0;
                toggleHiddenBtn.label = showHidden ? 'Esconder ocultas' : `Ocultas (${hiddenCount})`;

                const visibleSubs = allDeviceSubs.filter(s => showHidden || !hiddenSet.has(s.id));
                if (!visibleSubs.length) {
                    subList.add_child(new St.Label({
                        text: 'Todas as configurações secundárias estão ocultas.',
                        style_class: 'casa-state',
                    }));
                    return;
                }

                for (const subEnt of visibleSubs) {
                    const live = this._states.get(subEnt.id) ?? subEnt;
                    const isHid = hiddenSet.has(subEnt.id);
                    const sRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
                    const lbl = new St.Label({
                        text: shortSubName(live.name, devName),
                        style_class: 'sd-cc-title',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    sRow.add_child(lbl);

                    if (live.domain === 'switch' || live.domain === 'input_boolean' || live.domain === 'light' || live.domain === 'fan') {
                        const on = isOn(live);
                        const actBtn = new St.Button({
                            label: on ? 'Ligado' : 'Desligado',
                            style_class: `button casa-pill${on ? ' casa-pill-on' : ''}`,
                            can_focus: true,
                            y_align: Clutter.ActorAlign.CENTER,
                        });
                        actBtn.connect('clicked', () => {
                            const cur = this._states.get(subEnt.id) ?? live;
                            this._toggle(cur);
                            const nextOn = !isOn(cur);
                            actBtn.label = nextOn ? 'Ligado' : 'Desligado';
                            if (nextOn) actBtn.add_style_class_name('casa-pill-on');
                            else actBtn.remove_style_class_name('casa-pill-on');
                        });
                        sRow.add_child(actBtn);
                    } else if (live.domain === 'button') {
                        const pressBtn = new St.Button({
                            label: 'Acionar',
                            style_class: 'button casa-pill',
                            can_focus: true,
                            y_align: Clutter.ActorAlign.CENTER,
                        });
                        pressBtn.connect('clicked', () => this._act('button', 'press', live.id));
                        sRow.add_child(pressBtn);
                    } else {
                        sRow.add_child(new St.Label({
                            text: stateText(live),
                            style_class: 'casa-state',
                            y_align: Clutter.ActorAlign.CENTER,
                        }));
                    }

                    const hideBtn = new St.Button({
                        style_class: 'button sd-ag-item-rm',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                        accessible_name: isHid ? 'Reexibir configuração' : 'Ocultar configuração',
                        child: new St.Icon({
                            icon_name: isHid ? 'view-reveal-symbolic' : 'view-conceal-symbolic',
                            icon_size: 13,
                        }),
                    });
                    hideBtn.connect('clicked', () => {
                        const cur = this._settings.get_strv('casa-hidden-subentities') ?? [];
                        const next = isHid
                            ? cur.filter(x => x !== subEnt.id)
                            : (cur.includes(subEnt.id) ? cur : [...cur, subEnt.id]);
                        this._settings.set_strv('casa-hidden-subentities', next);
                        renderSubs();
                    });
                    sRow.add_child(hideBtn);
                    subList.add_child(sRow);
                }
            };

            toggleHiddenBtn.connect('clicked', () => {
                showHidden = !showHidden;
                renderSubs();
            });
            renderSubs();
        }

        return {
            id, actor: root,
            update: ent => {
                if (!ent)
                    return;
                sub.text = stateText(ent);
                if (tempLbl && ent.target != null)
                    tempLbl.text = `${fmt(ent.target)}°`;
                for (const [s, get] of sliders) {
                    if (!s._dragging)
                        s.value = get(ent);
                }
            },
            destroy: () => {
                if (this._liveId)
                    GLib.source_remove(this._liveId);
                this._liveId = 0;
                if (camera)
                    this._cameraImgs.delete(id);
            },
        };
    }

    destroy() {
        this._destroyed = true;
        this._stopAnimationLoop();
        if (this._bgId)
            GLib.source_remove(this._bgId);
        if (this._bgFirst)
            GLib.source_remove(this._bgFirst);
        this._bgId = this._bgFirst = 0;
        this._alertSource?.destroy();
        this._stopPoll();
        this._settings?.disconnectObject(this);
        this._client?.destroy();
        this._client = null;
        super.destroy();
    }
});
