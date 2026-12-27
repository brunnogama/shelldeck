// Cliente do Home Assistant (API REST) para o applet Casa e para as preferências.
// O endereço e o token ficam em ~/.config/meny/casa.json (modo 600), fora do dconf.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'meny']);
const CONFIG_FILE = GLib.build_filenamev([CONFIG_DIR, 'casa.json']);
const VALID_ENTITY = /^[a-z0-9_]+\.[a-z0-9_]+$/i;
const DEC = new TextDecoder();
const ENC = new TextEncoder();

let _cachedCfg;
let _cachedMtime = -1;

function configMtime() {
    try {
        return Gio.File.new_for_path(CONFIG_FILE)
            .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null)
            .get_modification_date_time()?.to_unix() ?? 0;
    } catch (_e) {
        return 0;
    }
}

export function loadConfig() {
    const mt = configMtime();
    if (!mt) {
        _cachedCfg = null;
        _cachedMtime = 0;
        return null;
    }
    if (mt === _cachedMtime && _cachedCfg !== undefined)
        return _cachedCfg;
    try {
        const [ok, bytes] = GLib.file_get_contents(CONFIG_FILE);
        if (!ok) {
            _cachedCfg = null;
            _cachedMtime = mt;
            return null;
        }
        const c = JSON.parse(DEC.decode(bytes));
        const url = `${c.url ?? ''}`.trim().replace(/\/+$/, '');
        const token = `${c.token ?? ''}`.trim();
        _cachedCfg = url && token ? {url, token} : null;
        _cachedMtime = mt;
        return _cachedCfg;
    } catch (_e) {
        _cachedCfg = null;
        _cachedMtime = mt;
        return null;
    }
}

export function saveConfig(url, token) {
    GLib.mkdir_with_parents(CONFIG_DIR, 0o700);
    const cleanUrl = url.trim().replace(/\/+$/, '');
    const cleanToken = token.trim();
    const data = JSON.stringify({url: cleanUrl, token: cleanToken});
    const file = Gio.File.new_for_path(CONFIG_FILE);
    file.replace_contents(ENC.encode(data), null, false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    GLib.chmod(CONFIG_FILE, 0o600);
    _cachedCfg = cleanUrl && cleanToken ? {url: cleanUrl, token: cleanToken} : null;
    _cachedMtime = configMtime();
}

export function loadUrl() {
    try {
        const [ok, bytes] = GLib.file_get_contents(CONFIG_FILE);
        return ok ? `${JSON.parse(DEC.decode(bytes)).url ?? ''}` : '';
    } catch (_e) {
        return '';
    }
}

const arr = v => (Array.isArray(v) ? v : []);
const num = v => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v));

export function parseEntity(o) {
    const a = o.attributes ?? {};
    const id = o.entity_id;
    const rgb = Array.isArray(a.rgb_color) && a.rgb_color.length === 3
        ? a.rgb_color.map(v => Math.max(0, Math.min(255, Math.round(Number(v) || 0))))
        : null;
    const hs = Array.isArray(a.hs_color) && a.hs_color.length === 2
        ? [Number(a.hs_color[0]) || 0, Number(a.hs_color[1]) || 0]
        : null;
    const mireds = num(a.color_temp);
    const kelvin = num(a.color_temp_kelvin) ?? (mireds && mireds > 0 ? Math.round(1_000_000 / mireds) : null);
    return {
        id,
        domain: id.split('.')[0],
        state: `${o.state}`,
        name: a.friendly_name ?? id,
        icon: a.icon || null,
        unit: a.unit_of_measurement || null,
        deviceClass: a.device_class || null,
        brightness: a.brightness != null ? Math.round(a.brightness / 255 * 100) : null,
        rgbColor: rgb,
        hsColor: hs,
        colorTempKelvin: kelvin,
        percentage: num(a.percentage),
        hvacAction: a.hvac_action || null,
        target: num(a.temperature),
        current: num(a.current_temperature),
        step: num(a.target_temp_step) || 1,
        modes: arr(a.hvac_modes),
        colorModes: arr(a.supported_color_modes),
        mediaTitle: a.media_title || null,
        mediaArtist: a.media_artist || null,
        volume: num(a.volume_level),
        battery: num(a.battery_level),
        features: num(a.supported_features) ?? 0,
        presetModes: arr(a.preset_modes),
        preset: a.preset_mode && a.preset_mode !== 'null' ? a.preset_mode : null,
        unavailable: o.state === 'unavailable' || o.state === 'unknown',
    };
}

export class HaClient {
    constructor() {
        this._session = new Soup.Session({timeout: 10, idle_timeout: 30});
    }

    get configured() {
        return !!loadConfig();
    }

    _send(cfg, method, path, body = null) {
        return new Promise((resolve, reject) => {
            let msg;
            try {
                msg = Soup.Message.new(method, `${cfg.url}${path}`);
            } catch (_e) {
                reject(new Error('Endereço inválido'));
                return;
            }
            if (!msg) {
                reject(new Error('Endereço inválido'));
                return;
            }
            msg.get_request_headers().append('Authorization', `Bearer ${cfg.token}`);
            if (body !== null) {
                msg.set_request_body_from_bytes('application/json',
                    new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
            }
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    let status = 0;
                    try {
                        status = msg.get_status();
                    } catch (se) {
                        const m = String(se?.message ?? '').match(/(\d{3})/);
                        status = m ? Number(m[1]) : 0;
                    }
                    resolve({status, bytes});
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    /** Todas as entidades (lista de objetos simplificados). Lança erro se falhar. */
    async states(cfg = loadConfig()) {
        if (!cfg)
            throw new Error('Home Assistant não configurado');
        const {status, bytes} = await this._send(cfg, 'GET', '/api/states');
        if (status === 401)
            throw new Error('Token recusado pelo Home Assistant');
        if (status !== 200)
            throw new Error(`Home Assistant respondeu ${status}`);
        return JSON.parse(new TextDecoder().decode(bytes.toArray())).map(parseEntity);
    }

    async call(domain, service, entityId, extra = {}) {
        const cfg = loadConfig();
        if (!cfg)
            return false;
        const {status} = await this._send(cfg, 'POST', `/api/services/${domain}/${service}`,
            {entity_id: entityId, ...extra});
        return status >= 200 && status < 300;
    }

    /** Cômodo (área) de cada entidade, via API de template. */
    async areas(ids) {
        const cfg = loadConfig();
        if (!cfg || !ids.length)
            return {};
        const safeIds = ids.filter(i => typeof i === 'string' && VALID_ENTITY.test(i));
        if (!safeIds.length)
            return {};
        const template = `{% for e in ${JSON.stringify(safeIds)} %}{{ e }}|{{ area_name(e) or '' }}\n{% endfor %}`;
        try {
            const {status, bytes} = await this._send(cfg, 'POST', '/api/template', {template});
            if (status !== 200)
                return {};
            const out = {};
            for (const line of new TextDecoder().decode(bytes.toArray()).split('\n')) {
                const i = line.indexOf('|');
                if (i > 0 && line.length > i + 1)
                    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
            }
            return out;
        } catch (_e) {
            return {};
        }
    }

    /** Imagem de uma câmera (GBytes JPEG) ou null. */
    async cameraImage(entityId) {
        const cfg = loadConfig();
        if (!cfg)
            return null;
        const proxy = entityId.startsWith('image.') ? 'image_proxy' : 'camera_proxy';
        const {status, bytes} = await this._send(cfg, 'GET', `/api/${proxy}/${entityId}`);
        return status === 200 ? bytes : null;
    }

    destroy() {
        this._session?.abort();
        this._session = null;
    }
}
