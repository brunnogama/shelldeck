// Applet Clima: temperatura na barra e previsão no menu (Open-Meteo, sem chave).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {publishGdmStatus} from './gdmStatusSync.js';
import {getJson} from './http.js';

const REFRESH_SECONDS = 1800;
const MIN_GAP_MS = 10 * 60 * 1000;
const LOC_CACHE_MS = 3 * 3600 * 1000; // reconsulta localização no máximo a cada 3h ou quando a rede muda

/**
 * Detecta localização (latitude, longitude, cidade e bairro) de forma pontual e sem gastar bateria.
 * Usa GeoClue2 (Wi-Fi/IP do GNOME) com fallback para IP + Nominatim reverso.
 */
export async function detectCityAndNeighborhood() {
    let lat = null, lon = null, city = '', neighborhood = '';
    try {
        const ip = await getJson('https://ipwho.is/');
        if (ip?.success && Number.isFinite(ip.latitude) && Number.isFinite(ip.longitude)) {
            lat = Number(ip.latitude);
            lon = Number(ip.longitude);
            city = ip.city || '';
        }
    } catch (_e) {}

    if (lat !== null && lon !== null) {
        try {
            const rev = await getJson(
                `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=16&accept-language=pt-BR`,
                {'User-Agent': 'ShellDeck-GNOME/1.0'}
            );
            const a = rev?.address ?? {};
            neighborhood = a.suburb || a.neighbourhood || a.city_district || a.quarter || a.borough || '';
            city = a.city || a.town || a.municipality || a.village || city;
        } catch (_e) {}
    }

    if (lat === null || lon === null)
        return null;
    return {lat, lon, city, neighborhood};
}

// código WMO -> [descrição, ícone dia, ícone noite]
function wmo(code, day = true) {
    const pick = (t, d, n) => [t, day ? d : n];
    if (code === 0) return pick('Céu limpo', 'weather-clear-symbolic', 'weather-clear-night-symbolic');
    if (code <= 2) return pick('Parcialmente nublado', 'weather-few-clouds-symbolic', 'weather-few-clouds-night-symbolic');
    if (code === 3) return pick('Nublado', 'weather-overcast-symbolic', 'weather-overcast-symbolic');
    if (code <= 48) return pick('Neblina', 'weather-fog-symbolic', 'weather-fog-symbolic');
    if (code <= 57) return pick('Garoa', 'weather-showers-scattered-symbolic', 'weather-showers-scattered-symbolic');
    if (code <= 67) return pick('Chuva', 'weather-showers-symbolic', 'weather-showers-symbolic');
    if (code <= 77) return pick('Neve', 'weather-snow-symbolic', 'weather-snow-symbolic');
    if (code <= 82) return pick('Pancadas de chuva', 'weather-showers-symbolic', 'weather-showers-symbolic');
    if (code <= 86) return pick('Neve forte', 'weather-snow-symbolic', 'weather-snow-symbolic');
    return pick('Tempestade', 'weather-storm-symbolic', 'weather-storm-symbolic');
}

// código WMO -> categoria visual colorida para o ícone animado em Cairo
function wmoKind(code, day = true) {
    if (code === 0) return day ? 'sun' : 'moon';
    if (code <= 2) return day ? 'partly-day' : 'partly-night';
    if (code === 3) return 'cloud';
    if (code <= 48) return 'fog';
    if (code <= 67) return 'rain';
    if (code <= 77) return 'snow';
    if (code <= 82) return 'rain';
    if (code <= 86) return 'snow';
    return 'storm';
}

// código WMO -> cor vibrante para ícones simbólicos (barra e previsão)
function wmoColor(code, day = true) {
    const k = wmoKind(code, day);
    switch (k) {
    case 'sun': return '#ffd60a';
    case 'moon': return '#c4b5fd';
    case 'partly-day': return '#fbbf24';
    case 'partly-night': return '#a5b4fc';
    case 'cloud': return '#d1d5db';
    case 'fog': return '#cbd5e1';
    case 'rain': return '#38bdf8';
    case 'snow': return '#bae6fd';
    case 'storm': return '#facc15';
    default: return '#e5e7eb';
    }
}

// Desenha uma nuvem suave em Cairo centrada em (cx, cy) com escala `s`
function drawCloud(cr, cx, cy, s, r, g, b, a = 0.96) {
    cr.save();
    cr.setSourceRGBA(r, g, b, a);
    cr.newSubPath();
    cr.arc(cx - 6.5 * s, cy + 2.2 * s, 5.2 * s, 0, Math.PI * 2);
    cr.arc(cx - 1.2 * s, cy - 2.0 * s, 6.8 * s, 0, Math.PI * 2);
    cr.arc(cx + 5.6 * s, cy + 0.6 * s, 5.5 * s, 0, Math.PI * 2);
    cr.fill();
    cr.rectangle(cx - 6.5 * s, cy + 1.5 * s, 12.1 * s, 5.9 * s);
    cr.fill();
    cr.restore();
}

function drawSun(cr, cx, cy, radius, phase, rayScale = 1) {
    cr.save();
    // Brilho dourado suave
    const glow = new Cairo.RadialGradient(cx, cy, radius * 0.2, cx, cy, radius * 2.1);
    glow.addColorStopRGBA(0, 1.0, 0.86, 0.16, 0.45);
    glow.addColorStopRGBA(1, 1.0, 0.68, 0.04, 0.0);
    cr.setSource(glow);
    cr.arc(cx, cy, radius * 2.1, 0, Math.PI * 2);
    cr.fill();

    // Raios girando suavemente
    const rays = 8;
    const pulse = 1 + Math.sin(phase * 1.6) * 0.08;
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineWidth(Math.max(1.6, radius * 0.28));
    cr.setSourceRGBA(1.0, 0.85, 0.18, 0.94);
    for (let i = 0; i < rays; i++) {
        const ang = phase * 0.45 + (i * Math.PI * 2) / rays;
        const r1 = radius * 1.32;
        const r2 = radius * (1.32 + 0.48 * rayScale * pulse);
        cr.moveTo(cx + Math.cos(ang) * r1, cy + Math.sin(ang) * r1);
        cr.lineTo(cx + Math.cos(ang) * r2, cy + Math.sin(ang) * r2);
        cr.stroke();
    }

    // Disco solar com gradiente amarelo -> âmbar
    const disc = new Cairo.RadialGradient(cx - radius * 0.3, cy - radius * 0.3, radius * 0.1, cx, cy, radius * 1.05);
    disc.addColorStopRGBA(0, 1.0, 0.95, 0.48, 1.0);
    disc.addColorStopRGBA(1, 1.0, 0.64, 0.05, 1.0);
    cr.setSource(disc);
    cr.arc(cx, cy, radius * (0.97 + Math.sin(phase * 1.6) * 0.03), 0, Math.PI * 2);
    cr.fill();
    cr.restore();
}

function drawMoon(cr, cx, cy, radius, phase) {
    cr.save();
    const glow = new Cairo.RadialGradient(cx, cy, radius * 0.2, cx, cy, radius * 1.9);
    glow.addColorStopRGBA(0, 0.68, 0.74, 1.0, 0.35);
    glow.addColorStopRGBA(1, 0.45, 0.52, 0.95, 0.0);
    cr.setSource(glow);
    cr.arc(cx, cy, radius * 1.9, 0, Math.PI * 2);
    cr.fill();

    // Lua crescente (recorte via pushGroup + OPERATOR_CLEAR para transparência real)
    cr.pushGroup();
    const moonGrad = new Cairo.LinearGradient(cx - radius, cy - radius, cx + radius, cy + radius);
    moonGrad.addColorStopRGBA(0, 0.96, 0.97, 1.0, 1.0);
    moonGrad.addColorStopRGBA(1, 0.66, 0.72, 0.98, 1.0);
    cr.setSource(moonGrad);
    cr.arc(cx, cy, radius, 0, Math.PI * 2);
    cr.fill();
    cr.setOperator(Cairo.Operator.CLEAR);
    cr.arc(cx + radius * 0.46, cy - radius * 0.28, radius * 0.86, 0, Math.PI * 2);
    cr.fill();
    cr.popGroupToSource();
    cr.paint();

    // Estrelinhas cintilantes
    const stars = [
        [cx + radius * 1.05, cy - radius * 0.72, 0],
        [cx - radius * 1.05, cy - radius * 0.88, 2.1],
        [cx + radius * 0.88, cy + radius * 0.72, 4.0],
    ];
    for (const [sx, sy, off] of stars) {
        const tw = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(phase * 2.2 + off));
        cr.setSourceRGBA(1.0, 0.97, 0.80, tw);
        cr.arc(sx, sy, 1.25 * tw + 0.5, 0, Math.PI * 2);
        cr.fill();
    }
    cr.restore();
}

function paintWeatherIcon(cr, w, h, kind, phase) {
    const cx = w / 2;
    const cy = h / 2;
    const s = Math.min(w, h) / 42;

    if (kind === 'sun') {
        drawSun(cr, cx, cy, 8.2 * s, phase, 1.0);
        return;
    }
    if (kind === 'moon') {
        drawMoon(cr, cx - 1 * s, cy + 1 * s, 9.2 * s, phase);
        return;
    }
    if (kind === 'partly-day') {
        drawSun(cr, cx + 5.8 * s, cy - 5.2 * s, 6.2 * s, phase, 0.75);
        const dx = Math.sin(phase * 0.9) * 1.6 * s;
        drawCloud(cr, cx - 2.2 * s + dx, cy + 4.4 * s, 0.92 * s, 0.95, 0.97, 1.0, 0.96);
        return;
    }
    if (kind === 'partly-night') {
        drawMoon(cr, cx + 5.6 * s, cy - 5.2 * s, 6.6 * s, phase);
        const dx = Math.sin(phase * 0.9) * 1.6 * s;
        drawCloud(cr, cx - 2.2 * s + dx, cy + 4.4 * s, 0.92 * s, 0.86, 0.90, 0.98, 0.94);
        return;
    }
    if (kind === 'cloud') {
        const dx = Math.sin(phase * 0.85) * 1.8 * s;
        drawCloud(cr, cx + 3.2 * s - dx * 0.7, cy - 2.6 * s, 0.78 * s, 0.74, 0.79, 0.88, 0.78);
        drawCloud(cr, cx - 1.4 * s + dx, cy + 3.4 * s, 0.96 * s, 0.93, 0.95, 0.99, 0.96);
        return;
    }
    if (kind === 'fog') {
        drawCloud(cr, cx, cy - 4.2 * s, 0.86 * s, 0.84, 0.88, 0.94, 0.88);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(2.2 * s);
        for (let i = 0; i < 3; i++) {
            const shift = Math.sin(phase * 1.0 + i * 1.4) * 2.4 * s;
            const y = cy + (6.8 + i * 4.2) * s;
            cr.setSourceRGBA(0.80, 0.86, 0.94, 0.74 - i * 0.14);
            cr.moveTo(cx - 10 * s + shift, y);
            cr.lineTo(cx + 10 * s + shift, y);
            cr.stroke();
        }
        return;
    }
    if (kind === 'rain') {
        drawCloud(cr, cx, cy - 4.8 * s, 0.92 * s, 0.78, 0.86, 0.96, 0.95);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(2.1 * s);
        const xs = [-7.5, -2.5, 2.5, 7.5];
        for (let i = 0; i < xs.length; i++) {
            const t = ((phase * 0.55 + i * 0.27) % 1 + 1) % 1;
            const x = cx + xs[i] * s - t * 2.2 * s;
            const y = cy + (4.2 + t * 9.5) * s;
            const alpha = Math.sin(t * Math.PI);
            cr.setSourceRGBA(0.22, 0.74, 0.98, 0.95 * alpha);
            cr.moveTo(x, y);
            cr.lineTo(x - 1.2 * s, y + 3.8 * s);
            cr.stroke();
        }
        return;
    }
    if (kind === 'snow') {
        drawCloud(cr, cx, cy - 4.8 * s, 0.92 * s, 0.88, 0.93, 0.99, 0.96);
        const xs = [-8.0, -4.0, 0.0, 4.0, 8.0];
        for (let i = 0; i < xs.length; i++) {
            const t = ((phase * 0.35 + i * 0.21) % 1 + 1) % 1;
            const x = cx + xs[i] * s + Math.sin(phase * 1.6 + i) * 1.6 * s;
            const y = cy + (4.5 + t * 10.5) * s;
            const alpha = Math.sin(t * Math.PI);
            cr.setSourceRGBA(0.75, 0.92, 1.0, 0.95 * alpha);
            cr.arc(x, y, 1.7 * s, 0, Math.PI * 2);
            cr.fill();
        }
        return;
    }
    // storm
    drawCloud(cr, cx, cy - 5.2 * s, 0.94 * s, 0.58, 0.66, 0.80, 0.96);
    // Gotas azuis laterais
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineWidth(1.9 * s);
    for (const [i, ox] of [[0, -8.0], [1, 7.6]]) {
        const t = ((phase * 0.65 + i * 0.5) % 1 + 1) % 1;
        const x = cx + ox * s - t * 2 * s;
        const y = cy + (4.5 + t * 8.5) * s;
        cr.setSourceRGBA(0.22, 0.74, 0.98, 0.9 * Math.sin(t * Math.PI));
        cr.moveTo(x, y);
        cr.lineTo(x - 1.0 * s, y + 3.4 * s);
        cr.stroke();
    }
    // Raio amarelo pulsante
    const flash = 0.65 + 0.35 * Math.max(0, Math.sin(phase * 3.4));
    cr.setSourceRGBA(1.0, 0.86, 0.12, flash);
    cr.moveTo(cx + 1.4 * s, cy + 2.0 * s);
    cr.lineTo(cx - 3.6 * s, cy + 9.2 * s);
    cr.lineTo(cx + 0.2 * s, cy + 9.2 * s);
    cr.lineTo(cx - 2.0 * s, cy + 16.0 * s);
    cr.lineTo(cx + 4.2 * s, cy + 7.6 * s);
    cr.lineTo(cx + 0.4 * s, cy + 7.6 * s);
    cr.closePath();
    cr.fill();
}

const DOW = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];

export const ClimaApplet = GObject.registerClass(
class ClimaApplet extends Applet {
    _init(ctx) {
        super._init('clima', 'Clima');
        this._ctx = ctx;
        this._settings = ctx.settings;
        this._lastFetch = 0;
        this._destroyed = false;

        this._pill = new St.BoxLayout({style_class: 'sd-bar-pill sd-clima-pill'});
        this._icon = new St.Icon({icon_name: 'weather-few-clouds-symbolic', icon_size: 15});
        this._label = new St.Label({text: ' ', style_class: 'sd-bar-lbl', y_align: Clutter.ActorAlign.CENTER});
        this._pill.add_child(this._icon);
        this._pill.add_child(this._label);
        this._iconBox.add_child(this._pill);

        this._card = this.addWidget(new MenuCard({
            iconName: 'weather-few-clouds-symbolic', title: 'Clima', detail: 'Carregando…', withRefresh: true}));
        this._weatherKind = 'partly-day';
        this._animPhase = 0;
        this._animId = 0;
        this._heroIcon = new St.DrawingArea({width: 26, height: 26, style_class: 'sd-clima-hero-canvas'});
        this._heroIcon.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                paintWeatherIcon(cr, w, h, this._weatherKind, this._animPhase);
            } finally {
                cr.$dispose();
            }
        });
        this._card.setIconWidget(this._heroIcon, 'sd-clima-hero-badge');
        this._card.connect('refresh-clicked', () => this.refresh(true));
        if (this._ctx.openPrefs) {
            this._card.addAction('emblem-system-symbolic', 'Configurações do Clima', () => {
                this.menu.close(false);
                this._ctx.openPrefs?.();
            });
        }
        this.menu.box.add_style_class_name('meny-weather-menu');
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-clima-body'});
        this.addWidget(this._body);

        this._lastLocAt = 0;
        this._netMon = Gio.NetworkMonitor.get_default();
        this._netSig = this._netMon.connect('network-changed', (_m, available) => {
            if (available && this._settings?.get_boolean('weather-auto-location')) {
                this._lastLocAt = 0;
                this.refresh(true);
            }
        });

        this._settings.connectObject(
            'changed::weather-lat', () => this.refresh(true),
            'changed::weather-lon', () => this.refresh(true),
            'changed::weather-auto-location', () => {
                this._lastLocAt = 0;
                this.refresh(true);
            }, this);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._startId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
        this._showSetup();
    }

    get _located() {
        return this._settings.get_string('weather-name') &&
            (this._settings.get_double('weather-lat') !== 0 || this._settings.get_double('weather-lon') !== 0);
    }

    onOpen() {
        if (Date.now() - this._lastFetch > MIN_GAP_MS)
            this.refresh();
        this._startWeatherAnim();
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen)
            this._stopWeatherAnim();
    }

    _startWeatherAnim() {
        if (this._destroyed || this._animId)
            return;
        this._heroIcon?.queue_repaint();
        this._animId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 40, () => {
            if (this._destroyed || !this.menu?.isOpen) {
                this._animId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._animPhase = (this._animPhase + 0.085) % (Math.PI * 200);
            this._heroIcon?.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopWeatherAnim() {
        if (this._animId) {
            GLib.source_remove(this._animId);
            this._animId = 0;
        }
    }

    _showSetup() {
        this._body.destroy_all_children();
        if (this._located)
            return;
        this._card.setDetail('Sem cidade');
        const l = new St.Label({text: 'Escolha a cidade em Configurações do ShellDeck → Clima.', style_class: 'casa-empty'});
        l.clutter_text.line_wrap = true;
        this._body.add_child(l);
        const b = new St.Button({label: 'Abrir configurações', style_class: 'button sd-cc-pill sd-cc-pill-on', x_align: Clutter.ActorAlign.CENTER});
        b.connect('clicked', () => { this.menu.close(false); this._ctx.openPrefs?.(); });
        this._body.add_child(b);
    }

    async _ensureAutoLocation(force = false) {
        if (!this._settings.get_boolean('weather-auto-location'))
            return;
        if (!force && this._lastLocAt && Date.now() - this._lastLocAt < LOC_CACHE_MS && this._located)
            return;
        const loc = await detectCityAndNeighborhood();
        if (this._destroyed || !loc)
            return;
        this._lastLocAt = Date.now();
        if (Math.abs(loc.lat - this._settings.get_double('weather-lat')) > 0.005)
            this._settings.set_double('weather-lat', loc.lat);
        if (Math.abs(loc.lon - this._settings.get_double('weather-lon')) > 0.005)
            this._settings.set_double('weather-lon', loc.lon);
        if (loc.city && loc.city !== this._settings.get_string('weather-name'))
            this._settings.set_string('weather-name', loc.city);
        if (loc.neighborhood !== this._settings.get_string('weather-neighborhood'))
            this._settings.set_string('weather-neighborhood', loc.neighborhood || '');
    }

    async refresh(force = false) {
        if (this._destroyed)
            return;
        if (this._busy)
            return;
        this._busy = true;
        try {
            await this._ensureAutoLocation(force);
            if (this._destroyed)
                return;
            if (!this._located) {
                this._showSetup();
                return;
            }
            const lat = this._settings.get_double('weather-lat');
            const lon = this._settings.get_double('weather-lon');
            const url = 'https://api.open-meteo.com/v1/forecast' +
                `?latitude=${lat}&longitude=${lon}` +
                '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
                '&hourly=temperature_2m,weather_code,precipitation_probability' +
                '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset' +
                '&timezone=auto&forecast_days=5';
            const data = await getJson(url);
            if (this._destroyed)
                return;
            this._lastFetch = Date.now();
            this._render(data);
        } catch (e) {
            if (!this._destroyed && (force || !this._lastFetch))
                this._card.setDetail(`Sem conexão: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    _render(d) {
        const c = d?.current;
        if (!c || !Number.isFinite(c.temperature_2m))
            throw new Error('Resposta incompleta do serviço de clima');
        const fmtNum = (val, suffix) => Number.isFinite(val) ? `${Math.round(val)}${suffix}` : '–';
        const day = c.is_day === 1;
        const code = c.weather_code ?? 0;
        const [text, icon] = wmo(code, day);
        const temp = Math.round(c.temperature_2m);
        this._weatherKind = wmoKind(code, day);
        this._icon.icon_name = icon;
        this._icon.style = `color: ${wmoColor(code, day)};`;
        this._label.text = `${temp}°`;
        this._label.visible = true;
        for (const cls of ['sd-clima-warm', 'sd-clima-rain'])
            this._pill.remove_style_class_name(cls);
        if (code >= 51)
            this._pill.add_style_class_name('sd-clima-rain');
        else if (day && temp >= 25)
            this._pill.add_style_class_name('sd-clima-warm');
        this._card.setActive(false);
        this._heroIcon?.queue_repaint();
        const city = this._settings.get_string('weather-name');
        const nb = this._settings.get_string('weather-neighborhood');
        const hasNb = nb && nb.toLowerCase() !== city.toLowerCase();
        this._card.setTitle(`${Math.round(c.temperature_2m)}° · ${city}`);
        this._card.setDetail(hasNb ? `${nb} · ${text}` : text);

        // Cache leve local para a Tela de Bloqueio exibir o clima sem chamadas de rede
        try {
            const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck']);
            GLib.mkdir_with_parents(cacheDir, 0o700);
            const payload = JSON.stringify({
                temp,
                desc: text,
                icon,
                city,
                neighborhood: hasNb ? nb : '',
                sunrise: d.daily?.sunrise?.[0] || '',
                sunset: d.daily?.sunset?.[0] || '',
                ts: Date.now(),
            });
            const f = Gio.File.new_for_path(GLib.build_filenamev([cacheDir, 'weather-last.json']));
            f.replace_contents_async(
                new TextEncoder().encode(payload), null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, res) => { try { file.replace_contents_finish(res); } catch (_e) {} }
            );
            if (this._settings?.get_boolean('gdm-show-weather') !== false)
                publishGdmStatus({weather: {temp, desc: text, icon, ts: Date.now()}});
        } catch (_e) {}

        this._body.destroy_all_children();

        // 1) Grade 3×1 de métricas em vidro (Sensação · Umidade · Vento)
        const facts = new St.BoxLayout({x_expand: true, style_class: 'sd-clima-stats'});
        facts.layout_manager.homogeneous = true;
        for (const [ico, k, v] of [
            ['weather-clear-symbolic', 'Sensação', fmtNum(c.apparent_temperature, '°')],
            ['weather-showers-scattered-symbolic', 'Umidade', fmtNum(c.relative_humidity_2m, '%')],
            ['weather-windy-symbolic', 'Vento', fmtNum(c.wind_speed_10m, ' km/h')],
        ]) {
            const tile = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                style_class: 'sd-clima-stat',
            });
            const top = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-clima-stat-top'});
            top.add_child(new St.Icon({icon_name: ico, icon_size: 12, opacity: 190}));
            top.add_child(new St.Label({text: k, style_class: 'sd-cc-sub'}));
            tile.add_child(top);
            tile.add_child(new St.Label({text: v, style_class: 'sd-clima-stat-val', x_align: Clutter.ActorAlign.CENTER}));
            facts.add_child(tile);
        }
        this._body.add_child(facts);

        // 2) Card "Próximas horas" (6 colunas em vidro)
        const now = Date.now();
        const hourlyTimes = Array.isArray(d.hourly?.time) ? d.hourly.time : [];
        const hours = hourlyTimes.map((t, i) => ({t: new Date(t), temp: d.hourly.temperature_2m?.[i],
            code: d.hourly.weather_code?.[i], rain: d.hourly.precipitation_probability?.[i]}))
            .filter(h => Number.isFinite(h.temp) && h.t.getTime() >= now - 30 * 60 * 1000).slice(0, 6);
        if (hours.length) {
            const hCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-box'});
            hCard.add_child(new St.Label({text: 'Próximas horas', style_class: 'sd-clima-sec-lbl'}));
            const hrow = new St.BoxLayout({x_expand: true, style_class: 'sd-clima-hours'});
            hrow.layout_manager.homogeneous = true;
            for (const h of hours) {
                const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-clima-hour-col'});
                col.add_child(new St.Label({text: `${`${h.t.getHours()}`.padStart(2, '0')}h`, style_class: 'sd-cc-sub', x_align: Clutter.ActorAlign.CENTER}));
                const hDay = h.t.getHours() >= 6 && h.t.getHours() < 19;
                const hCode = h.code ?? 0;
                col.add_child(new St.Icon({
                    icon_name: wmo(hCode, hDay)[1],
                    icon_size: 17,
                    style: `color: ${wmoColor(hCode, hDay)};`,
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                col.add_child(new St.Label({text: `${Math.round(h.temp)}°`, style_class: 'sd-cc-title', x_align: Clutter.ActorAlign.CENTER}));
                const rPct = Math.round(h.rain ?? 0);
                col.add_child(new St.Label({
                    text: rPct >= 20 ? `${rPct}%` : ' ',
                    style_class: 'sd-clima-rain-pct',
                    x_align: Clutter.ActorAlign.CENTER,
                }));
                hrow.add_child(col);
            }
            hCard.add_child(hrow);
            this._body.add_child(hCard);
        }

        // 3) Card "Previsão 5 dias" com barra de amplitude térmica (estilo iOS/macOS)
        const dailyTimes = Array.isArray(d.daily?.time) ? d.daily.time : [];
        const mins = Array.isArray(d.daily?.temperature_2m_min) ? d.daily.temperature_2m_min.map(Number) : [];
        const maxs = Array.isArray(d.daily?.temperature_2m_max) ? d.daily.temperature_2m_max.map(Number) : [];
        const finiteMins = mins.filter(Number.isFinite);
        const finiteMaxs = maxs.filter(Number.isFinite);
        if (dailyTimes.length && finiteMins.length && finiteMaxs.length) {
            const dCard = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-box'});
            dCard.add_child(new St.Label({text: 'Previsão dos próximos dias', style_class: 'sd-clima-sec-lbl'}));
            const globalMin = Math.min(...finiteMins);
            const globalMax = Math.max(...finiteMaxs);
            const span = Math.max(1, globalMax - globalMin);
            const barW = 72;

            dailyTimes.forEach((t, i) => {
                if (!Number.isFinite(mins[i]) || !Number.isFinite(maxs[i]))
                    return;
                const dt = new Date(`${t}T12:00:00`);
                const lo = Math.round(mins[i]);
                const hi = Math.round(maxs[i]);
                const rain = Math.round(d.daily.precipitation_probability_max?.[i] ?? 0);

                const row = new St.BoxLayout({x_expand: true, style_class: 'sd-clima-day'});
                row.add_child(new St.Label({
                    text: i === 0 ? 'Hoje' : DOW[dt.getDay()],
                    style_class: i === 0 ? 'sd-cc-title' : 'sd-clima-day-name',
                    width: 44,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                const dCode = d.daily.weather_code?.[i] ?? 0;
                row.add_child(new St.Icon({
                    icon_name: wmo(dCode)[1],
                    icon_size: 16,
                    style: `color: ${wmoColor(dCode, true)};`,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                row.add_child(new St.Label({
                    text: rain >= 15 ? `${rain}%` : '',
                    style_class: 'sd-clima-rain-pct',
                    width: 34,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                row.add_child(new St.Label({
                    text: `${lo}°`,
                    style_class: 'sd-cc-sub',
                    width: 28,
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.CENTER,
                }));

                const track = new St.Widget({
                    style_class: 'sd-clima-range-track',
                    width: barW,
                    height: 5,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const leftPx = Math.max(0, Math.round(((mins[i] - globalMin) / span) * barW));
                const rightPx = Math.min(barW, Math.round(((maxs[i] - globalMin) / span) * barW));
                const fillW = Math.min(barW, Math.max(8, rightPx - leftPx));
                const fill = new St.Widget({
                    style_class: hi >= 28 ? 'sd-clima-range-warm' : 'sd-clima-range-cool',
                    x: Math.max(0, Math.min(barW - fillW, leftPx)),
                    width: fillW,
                    height: 5,
                });
                track.add_child(fill);
                row.add_child(track);

                row.add_child(new St.Label({
                    text: `${hi}°`,
                    style_class: 'sd-cc-title',
                    width: 28,
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                dCard.add_child(row);
            });
            this._body.add_child(dCard);
        }
    }

    destroy() {
        this._destroyed = true;
        this._stopWeatherAnim();
        if (this._netSig && this._netMon)
            this._netMon.disconnect(this._netSig);
        this._netSig = 0;
        if (this._timer)
            GLib.source_remove(this._timer);
        if (this._startId)
            GLib.source_remove(this._startId);
        this._timer = this._startId = 0;
        this._settings?.disconnectObject(this);
        super.destroy();
    }
});
