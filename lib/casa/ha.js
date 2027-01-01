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
        const refresh_token = `${c.refresh_token ?? ''}`.trim();
        const client_id = `${c.client_id ?? ''}`.trim();
        const expires_at = Number(c.expires_at ?? 0) || 0;
        const auth_type = `${c.auth_type ?? ''}`.trim() || (refresh_token ? 'oauth' : 'llat');
        _cachedCfg = url && (token || refresh_token)
            ? {url, token, refresh_token, client_id, expires_at, auth_type}
            : null;
        _cachedMtime = mt;
        return _cachedCfg;
    } catch (_e) {
        _cachedCfg = null;
        _cachedMtime = mt;
        return null;
    }
}

function normalizeHaUrl(raw) {
    let u = `${raw ?? ''}`.trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u))
        u = u.includes('.nabu.casa') ? `https://${u}` : `http://${u}`;
    const m = u.match(/^(https?:\/\/[^/?#]+)/i);
    return (m ? m[1] : u).replace(/\/+$/, '');
}

export function saveConfig(url, token, extra = {}) {
    GLib.mkdir_with_parents(CONFIG_DIR, 0o700);
    const cleanUrl = normalizeHaUrl(url);
    const cleanToken = token.trim();
    const payload = {url: cleanUrl, token: cleanToken, ...extra};
    const data = JSON.stringify(payload, null, 2);
    const file = Gio.File.new_for_path(CONFIG_FILE);
    file.replace_contents(ENC.encode(data), null, false,
        Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    GLib.chmod(CONFIG_FILE, 0o600);
    _cachedCfg = cleanUrl && (cleanToken || payload.refresh_token) ? payload : null;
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
        lastChanged: o.last_changed || null,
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

    _refreshOAuth(cfg) {
        if (!cfg?.refresh_token || !cfg?.client_id)
            return Promise.resolve(null);
        if (this._refreshPromise)
            return this._refreshPromise;
        this._refreshPromise = new Promise(resolve => {
            try {
                const msg = Soup.Message.new('POST', `${cfg.url}/auth/token`);
                if (!msg) {
                    resolve(null);
                    return;
                }
                const form = `grant_type=refresh_token&refresh_token=${encodeURIComponent(cfg.refresh_token)}&client_id=${encodeURIComponent(cfg.client_id)}`;
                msg.set_request_body_from_bytes('application/x-www-form-urlencoded',
                    new GLib.Bytes(ENC.encode(form)));
                this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, res) => {
                    try {
                        const bytes = s.send_and_read_finish(res);
                        if (msg.get_status() !== 200) {
                            resolve(null);
                            return;
                        }
                        const parsed = JSON.parse(DEC.decode(bytes.toArray()));
                        const newTok = `${parsed.access_token ?? ''}`.trim();
                        if (!newTok) {
                            resolve(null);
                            return;
                        }
                        const expiresIn = Number(parsed.expires_in) || 1800;
                        const updated = {
                            ...cfg,
                            token: newTok,
                            expires_at: Math.floor(Date.now() / 1000) + expiresIn,
                            auth_type: 'oauth',
                        };
                        saveConfig(updated.url, updated.token, {
                            refresh_token: updated.refresh_token,
                            client_id: updated.client_id,
                            expires_at: updated.expires_at,
                            auth_type: 'oauth',
                        });
                        resolve(updated);
                    } catch (_e) {
                        resolve(null);
                    }
                });
            } catch (_e) {
                resolve(null);
            }
        }).finally(() => {
            this._refreshPromise = null;
        });
        return this._refreshPromise;
    }

    async _ensureFreshCfg(cfg) {
        if (!cfg) return null;
        const now = Math.floor(Date.now() / 1000);
        if (cfg.refresh_token && (!cfg.token || (cfg.expires_at && now >= cfg.expires_at - 90))) {
            const refreshed = await this._refreshOAuth(cfg);
            if (refreshed)
                return refreshed;
        }
        return cfg;
    }

    async _send(cfg, method, path, body = null, retried = false) {
        const activeCfg = await this._ensureFreshCfg(cfg);
        if (!activeCfg)
            throw new Error('Home Assistant não configurado');
        const res = await new Promise((resolve, reject) => {
            let msg;
            try {
                msg = Soup.Message.new(method, `${activeCfg.url}${path}`);
            } catch (_e) {
                reject(new Error('Endereço inválido'));
                return;
            }
            if (!msg) {
                reject(new Error('Endereço inválido'));
                return;
            }
            msg.get_request_headers().append('Authorization', `Bearer ${activeCfg.token}`);
            if (body !== null) {
                msg.set_request_body_from_bytes('application/json',
                    new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
            }
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (s, r) => {
                try {
                    const bytes = s.send_and_read_finish(r);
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
        if (res.status === 401 && !retried && activeCfg.refresh_token) {
            const refreshed = await this._refreshOAuth(activeCfg);
            if (refreshed)
                return this._send(refreshed, method, path, body, true);
        }
        return res;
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
        const info = await this.deviceInfo(ids);
        const out = {};
        for (const [id, meta] of Object.entries(info)) {
            if (meta.area)
                out[id] = meta.area;
        }
        return out;
    }

    /**
     * Retorna { [entity_id]: { deviceId, deviceName, area } } em 1 única chamada /api/template.
     * Permite agrupar todas as configurações/sub-entidades do mesmo aparelho físico (ex.: aspirador).
     */
    async deviceInfo(ids) {
        const cfg = loadConfig();
        if (!cfg || !ids.length)
            return {};
        const safeIds = ids.filter(i => typeof i === 'string' && VALID_ENTITY.test(i));
        if (!safeIds.length)
            return {};
        const template =
            `{% for e in ${JSON.stringify(safeIds)} %}` +
            `{% set d = device_id(e) %}` +
            `{{ e }}|{{ d or '' }}|{{ (device_attr(d, 'name_by_user') or device_attr(d, 'name') or '') if d else '' }}|{{ area_name(e) or '' }}\n` +
            `{% endfor %}`;
        try {
            const {status, bytes} = await this._send(cfg, 'POST', '/api/template', {template});
            if (status !== 200)
                return {};
            const out = {};
            for (const line of DEC.decode(bytes.toArray()).split('\n')) {
                if (!line.includes('|'))
                    continue;
                const [id, deviceId, deviceName, area] = line.split('|');
                if (!id)
                    continue;
                out[id.trim()] = {
                    deviceId: (deviceId ?? '').trim(),
                    deviceName: (deviceName ?? '').trim(),
                    area: (area ?? '').trim(),
                };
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

export const PRIMARY_DOMAIN_PRIORITY = [
    'vacuum', 'climate', 'light', 'lock', 'cover', 'fan', 'media_player',
    'camera', 'switch', 'input_boolean', 'scene', 'script', 'button',
    'binary_sensor', 'sensor',
];

/** Remove prefixo redundante do nome do aparelho (ex.: "Aspirador Robot Cleaner Carpet Boost" -> "Carpet Boost"). */
export function shortSubName(entityName, deviceName) {
    let s = `${entityName ?? ''}`.trim();
    const dev = `${deviceName ?? ''}`.trim();
    if (dev && s.toLowerCase().startsWith(dev.toLowerCase())) {
        const rest = s.slice(dev.length).replace(/^[\s\-–—:]+/, '').trim();
        if (rest) s = rest;
    }
    // Também remove prefixo genérico "Robot Cleaner " comum em aspiradores Xiaomi/Dreame
    s = s.replace(/^Robot\s+Cleaner\s+/i, '').trim();
    return s || entityName;
}

/**
 * Agrupa entidades do Home Assistant por aparelho físico (`deviceId`), elegendo
 * 1 entidade principal por aparelho e colocando as demais em `extras`.
 */
export function groupEntitiesByDevice(entities, deviceMap = {}) {
    const byKey = new Map();
    for (const e of entities) {
        const meta = deviceMap[e.id] ?? {};
        const devId = meta.deviceId || `single:${e.id}`;
        if (!byKey.has(devId)) {
            byKey.set(devId, {
                deviceId: meta.deviceId || '',
                deviceName: meta.deviceName || '',
                area: meta.area || '',
                items: [],
            });
        }
        const g = byKey.get(devId);
        if (!g.deviceName && meta.deviceName) g.deviceName = meta.deviceName;
        if (!g.area && meta.area) g.area = meta.area;
        g.items.push(e);
    }

    const rank = d => {
        const idx = PRIMARY_DOMAIN_PRIORITY.indexOf(d);
        return idx === -1 ? 999 : idx;
    };

    const groups = [];
    for (const g of byKey.values()) {
        g.items.sort((a, b) => rank(a.domain) - rank(b.domain) || a.name.localeCompare(b.name));
        const primary = g.items[0];
        const extras = g.items.slice(1);
        groups.push({
            deviceId: g.deviceId,
            deviceName: g.deviceName || primary.name,
            area: g.area,
            primary,
            extras,
        });
    }
    groups.sort((a, b) => rank(a.primary.domain) - rank(b.primary.domain) ||
        a.deviceName.localeCompare(b.deviceName, 'pt-BR'));
    return groups;
}
