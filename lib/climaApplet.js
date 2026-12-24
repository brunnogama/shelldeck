// Applet Clima: temperatura na barra e previsão no menu (Open-Meteo, sem chave).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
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
        this._card.connect('refresh-clicked', () => this.refresh(true));
        this.menu.box.add_style_class_name('meny-weather-menu');
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'meny-weather-box'});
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
    }

    _showSetup() {
        this._body.destroy_all_children();
        if (this._located)
            return;
        this._card.setDetail('Sem cidade');
        const l = new St.Label({text: 'Escolha a cidade em Configurações do ShellDeck → Clima.', style_class: 'casa-empty'});
        l.clutter_text.line_wrap = true;
        this._body.add_child(l);
        const b = new St.Button({label: 'Abrir configurações', style_class: 'button casa-pill', x_align: Clutter.ActorAlign.CENTER});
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
                '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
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
        const c = d.current;
        const day = c.is_day === 1;
        const [text, icon] = wmo(c.weather_code, day);
        const temp = Math.round(c.temperature_2m);
        this._icon.icon_name = icon;
        this._label.text = `${temp}°`;
        this._label.visible = true;
        for (const cls of ['sd-clima-warm', 'sd-clima-rain'])
            this._pill.remove_style_class_name(cls);
        if (c.weather_code >= 51)
            this._pill.add_style_class_name('sd-clima-rain');
        else if (day && temp >= 25)
            this._pill.add_style_class_name('sd-clima-warm');
        this._card.setIcon(icon);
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
                ts: Date.now(),
            });
            const f = Gio.File.new_for_path(GLib.build_filenamev([cacheDir, 'weather-last.json']));
            f.replace_contents_async(
                new TextEncoder().encode(payload), null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, res) => { try { file.replace_contents_finish(res); } catch (_e) {} }
            );
        } catch (_e) {}

        this._body.destroy_all_children();
        const facts = new St.BoxLayout({x_expand: true, style_class: 'meny-weather-facts'});
        for (const [k, v] of [['Sensação', `${Math.round(c.apparent_temperature)}°`],
            ['Umidade', `${Math.round(c.relative_humidity_2m)}%`], ['Vento', `${Math.round(c.wind_speed_10m)} km/h`]]) {
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            col.add_child(new St.Label({text: v, style_class: 'casa-name', x_align: Clutter.ActorAlign.CENTER}));
            col.add_child(new St.Label({text: k, style_class: 'casa-state', x_align: Clutter.ActorAlign.CENTER}));
            facts.add_child(col);
        }
        this._body.add_child(facts);

        // próximas horas
        const now = Date.now();
        const hours = d.hourly.time.map((t, i) => ({t: new Date(t), temp: d.hourly.temperature_2m[i],
            code: d.hourly.weather_code[i], rain: d.hourly.precipitation_probability?.[i]}))
            .filter(h => h.t.getTime() >= now - 30 * 60 * 1000).slice(0, 6);
        const hrow = new St.BoxLayout({x_expand: true, style_class: 'meny-weather-row'});
        for (const h of hours) {
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            col.add_child(new St.Label({text: `${`${h.t.getHours()}`.padStart(2, '0')}h`, style_class: 'casa-state', x_align: Clutter.ActorAlign.CENTER}));
            col.add_child(new St.Icon({icon_name: wmo(h.code, h.t.getHours() >= 6 && h.t.getHours() < 19)[1], icon_size: 18, x_align: Clutter.ActorAlign.CENTER}));
            col.add_child(new St.Label({text: `${Math.round(h.temp)}°`, style_class: 'casa-name', x_align: Clutter.ActorAlign.CENTER}));
            hrow.add_child(col);
        }
        this._body.add_child(hrow);

        // próximos dias
        d.daily.time.forEach((t, i) => {
            const dt = new Date(`${t}T12:00:00`);
            const row = new St.BoxLayout({x_expand: true, style_class: 'meny-weather-day'});
            row.add_child(new St.Label({text: i === 0 ? 'Hoje' : DOW[dt.getDay()], style_class: 'casa-name', width: 52}));
            row.add_child(new St.Icon({icon_name: wmo(d.daily.weather_code[i])[1], icon_size: 16}));
            const rain = d.daily.precipitation_probability_max?.[i];
            row.add_child(new St.Label({text: rain != null ? `${rain}%` : '', style_class: 'casa-state', x_expand: true, x_align: Clutter.ActorAlign.CENTER}));
            row.add_child(new St.Label({text: `${Math.round(d.daily.temperature_2m_min[i])}°  ${Math.round(d.daily.temperature_2m_max[i])}°`, style_class: 'casa-name'}));
            this._body.add_child(row);
        });
    }

    destroy() {
        this._destroyed = true;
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
