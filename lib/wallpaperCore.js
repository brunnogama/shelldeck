// Núcleo compartilhado do Estúdio de Wallpapers (usado por extension.js e prefs.js)
// Sem dependências do GNOME Shell UI: apenas Gio, GLib, Cairo e Soup 3.
import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const DEC = new TextDecoder();
const MAX_HISTORY = 20;
const MAX_DOWNLOAD_BYTES = 18 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|bmp)$/i;

export const WALLPAPER_CACHE_ROOT = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'wallpapers']);
export const ONLINE_CACHE_DIR = GLib.build_filenamev([WALLPAPER_CACHE_ROOT, 'online']);
export const PROCEDURAL_CACHE_DIR = GLib.build_filenamev([WALLPAPER_CACHE_ROOT, 'procedural']);
export const SYNC_CACHE_DIR = GLib.build_filenamev([WALLPAPER_CACHE_ROOT, 'sync']);
const PREVIEW_LOCK_PATH = GLib.build_filenamev([WALLPAPER_CACHE_ROOT, '.preview-lock']);
const WEATHER_CACHE_PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'weather-last.json']);

let _soupSession = null;

function ensureDir(path) {
    try {
        GLib.mkdir_with_parents(path, 0o755);
    } catch (_e) {}
}

export function getCurrentWallpaperPath() {
    try {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const dark = iface.get_string('color-scheme') === 'prefer-dark';
        const raw = (dark ? bg.get_string('picture-uri-dark') : bg.get_string('picture-uri'))
            || bg.get_string('picture-uri-dark')
            || bg.get_string('picture-uri')
            || '';
        if (!raw)
            return '';
        const f = raw.startsWith('file://') ? Gio.File.new_for_uri(raw) : Gio.File.new_for_path(raw);
        return f.get_path() || '';
    } catch (_e) {
        return '';
    }
}

export function captureBackgroundState() {
    try {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        return {
            uri: bg.get_string('picture-uri') || '',
            uriDark: bg.get_string('picture-uri-dark') || '',
            path: getCurrentWallpaperPath(),
        };
    } catch (_e) {
        return {uri: '', uriDark: '', path: ''};
    }
}

export function restoreBackgroundState(state) {
    if (!state)
        return;
    try {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        bg.set_string('picture-uri', state.uri || '');
        bg.set_string('picture-uri-dark', state.uriDark || '');
    } catch (_e) {}
}

export function setPreviewLock(active) {
    try {
        if (active) {
            ensureDir(WALLPAPER_CACHE_ROOT);
            GLib.file_set_contents(PREVIEW_LOCK_PATH, String(Date.now()));
        } else if (GLib.file_test(PREVIEW_LOCK_PATH, GLib.FileTest.EXISTS)) {
            Gio.File.new_for_path(PREVIEW_LOCK_PATH).delete(null);
        }
    } catch (_e) {}
}

export function isPreviewLocked() {
    try {
        if (!GLib.file_test(PREVIEW_LOCK_PATH, GLib.FileTest.IS_REGULAR))
            return false;
        const info = Gio.File.new_for_path(PREVIEW_LOCK_PATH).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const ageSec = Math.floor(Date.now() / 1000) - Number(info.get_attribute_uint64('time::modified') || 0);
        // Trava expira automaticamente após 30s para nunca ficar presa se o processo prefs fechar abruptamente
        return ageSec >= 0 && ageSec < 30;
    } catch (_e) {
        return false;
    }
}

export function getProtectedWallpaperPaths(settings) {
    const protectedSet = new Set();
    const cur = getCurrentWallpaperPath();
    if (cur)
        protectedSet.add(cur);
    if (!settings)
        return protectedSet;
    for (const p of getFavorites(settings))
        protectedSet.add(p);
    for (const h of getWallpaperHistory(settings))
        protectedSet.add(h.path);
    for (const k of ['wallpaper-day-dawn', 'wallpaper-day-day', 'wallpaper-day-dusk', 'wallpaper-day-night']) {
        try {
            const p = (settings.get_string(k) || '').trim();
            if (p) protectedSet.add(p);
        } catch (_e) {}
    }
    return protectedSet;
}

export function getWallpaperHistory(settings) {
    try {
        const parsed = JSON.parse(settings.get_string('wallpaper-history') || '[]');
        if (!Array.isArray(parsed))
            return [];
        return parsed.filter(it => it && typeof it.path === 'string' && it.path.length > 0);
    } catch (_e) {
        return [];
    }
}

export function pushWallpaperHistory(settings, filePath, source = 'manual') {
    if (!settings || !filePath)
        return;
    const prev = getWallpaperHistory(settings);
    const filtered = prev.filter(it => it.path !== filePath);
    filtered.unshift({path: filePath, ts: Date.now(), source});
    const trimmed = filtered.slice(0, MAX_HISTORY);
    try {
        settings.set_string('wallpaper-history', JSON.stringify(trimmed));
    } catch (_e) {}
}

export function getFavorites(settings) {
    try {
        return (settings.get_strv('wallpaper-favorites') || []).filter(Boolean);
    } catch (_e) {
        return [];
    }
}

export function isFavorite(settings, filePath) {
    return getFavorites(settings).includes(filePath);
}

export function toggleFavorite(settings, filePath) {
    if (!settings || !filePath)
        return false;
    const cur = getFavorites(settings);
    const idx = cur.indexOf(filePath);
    if (idx >= 0) {
        cur.splice(idx, 1);
        settings.set_strv('wallpaper-favorites', cur);
        return false;
    }
    cur.unshift(filePath);
    settings.set_strv('wallpaper-favorites', cur);
    return true;
}

/**
 * Gera versão desfocada/escurecida assíncrona via ImageMagick (se disponível) para Tela de Bloqueio.
 * Se blur=0 e dim=0 ou se magick/convert não existir, retorna o arquivo original.
 */
export function buildBlurredVariantAsync(srcPath, blurRadius, dimPct) {
    return new Promise(resolve => {
        if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR)) {
            resolve(srcPath);
            return;
        }
        const blur = Math.max(0, Math.min(30, Number(blurRadius) || 0));
        const dim = Math.max(0, Math.min(60, Number(dimPct) || 0));
        if (blur === 0 && dim === 0) {
            resolve(srcPath);
            return;
        }

        const magick = GLib.find_program_in_path('magick') || GLib.find_program_in_path('convert');
        if (!magick) {
            resolve(srcPath);
            return;
        }

        ensureDir(SYNC_CACHE_DIR);
        let mtime = '0';
        try {
            const info = Gio.File.new_for_path(srcPath).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
            mtime = String(info.get_attribute_uint64('time::modified') || 0);
        } catch (_e) {}
        const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, `${srcPath}|m${mtime}|b${blur}|d${dim}`, -1);
        const outPath = GLib.build_filenamev([SYNC_CACHE_DIR, `lock-${hash}.jpg`]);
        if (GLib.file_test(outPath, GLib.FileTest.IS_REGULAR)) {
            resolve(outPath);
            return;
        }

        const tmpPath = GLib.build_filenamev([SYNC_CACHE_DIR, `lock-${hash}.tmp.${GLib.random_int_range(1000, 999999)}.jpg`]);
        const argv = [magick, srcPath];
        if (blur > 0)
            argv.push('-blur', `0x${blur}`);
        if (dim > 0) {
            const bright = Math.max(40, 100 - dim);
            argv.push('-modulate', `${bright},100,100`);
        }
        argv.push('-quality', '88', tmpPath);

        try {
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_SILENCE);
            proc.wait_check_async(null, (p, res) => {
                try {
                    p.wait_check_finish(res);
                    if (GLib.file_test(tmpPath, GLib.FileTest.IS_REGULAR)) {
                        Gio.File.new_for_path(tmpPath).move(
                            Gio.File.new_for_path(outPath),
                            Gio.FileCopyFlags.OVERWRITE,
                            null,
                            null
                        );
                        pruneDirByCount(SYNC_CACHE_DIR, 24);
                        resolve(outPath);
                        return;
                    }
                } catch (_e) {
                    try { Gio.File.new_for_path(tmpPath).delete(null); } catch (_e2) {}
                }
                resolve(srcPath);
            });
        } catch (_e) {
            try { Gio.File.new_for_path(tmpPath).delete(null); } catch (_e2) {}
            resolve(srcPath);
        }
    });
}

export async function syncWallpaperTargets(settings, filePath) {
    if (!settings || !filePath || !GLib.file_test(filePath, GLib.FileTest.IS_REGULAR))
        return;

    if (settings.get_boolean('wallpaper-sync-lock')) {
        try {
            const blur = settings.get_int('wallpaper-lock-blur');
            const dim = settings.get_int('wallpaper-lock-dim');
            const lockPath = await buildBlurredVariantAsync(filePath, blur, dim);
            const ss = new Gio.Settings({schema_id: 'org.gnome.desktop.screensaver'});
            const uri = Gio.File.new_for_path(lockPath).get_uri();
            if (ss.get_string('picture-uri') !== uri)
                ss.set_string('picture-uri', uri);
        } catch (_e) {}
    }

    if (settings.get_boolean('wallpaper-sync-gdm')) {
        try {
            if (settings.settings_schema?.has_key('gdm-wallpaper'))
                settings.set_string('gdm-wallpaper', filePath);
        } catch (_e) {}
    }
}

/**
 * Aplica um papel de parede no desktop GNOME (claro e escuro), opcionalmente
 * gravando no histórico e sincronizando com Tela de Bloqueio / GDM.
 */
export function applyWallpaperPath(settings, filePath, opts = {}) {
    const {
        recordHistory = true,
        syncTargets = true,
        source = 'manual',
        previousPath = null,
    } = opts;
    if (!filePath || !GLib.file_test(filePath, GLib.FileTest.IS_REGULAR))
        return false;

    const currentBefore = previousPath !== null ? previousPath : getCurrentWallpaperPath();
    const uri = Gio.File.new_for_path(filePath).get_uri();

    try {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        bg.set_string('picture-uri', uri);
        bg.set_string('picture-uri-dark', uri);
    } catch (_e) {
        return false;
    }

    if (recordHistory && settings) {
        // Garante que o papel anterior também esteja no histórico para o primeiro Desfazer funcionar
        if (currentBefore && currentBefore !== filePath && GLib.file_test(currentBefore, GLib.FileTest.IS_REGULAR)) {
            const hist = getWallpaperHistory(settings);
            if (!hist.some(h => h.path === currentBefore))
                pushWallpaperHistory(settings, currentBefore, 'previous');
        }
        pushWallpaperHistory(settings, filePath, source);
    }

    if (syncTargets && settings)
        syncWallpaperTargets(settings, filePath).catch(() => {});

    return true;
}

/**
 * Restaura o papel de parede imediatamente anterior no histórico (Desfazer).
 */
export function undoLastWallpaper(settings) {
    if (!settings)
        return {ok: false, reason: 'Sem configurações'};
    const cur = getCurrentWallpaperPath();
    const hist = getWallpaperHistory(settings);
    const target = hist.find(it => it.path !== cur && GLib.file_test(it.path, GLib.FileTest.IS_REGULAR));
    if (!target)
        return {ok: false, reason: 'Nenhum wallpaper anterior encontrado no histórico'};

    // Move o alvo para o topo sem perder o anterior
    const ok = applyWallpaperPath(settings, target.path, {
        recordHistory: true,
        syncTargets: true,
        source: 'undo',
    });
    return {ok, path: target.path};
}

/**
 * Lista imagens locais para a galeria (pasta escolhida + Imagens + backgrounds do sistema).
 */
export function listLocalWallpapers(customFolder = '', maxItems = 72) {
    const dirs = [];
    if (customFolder && GLib.file_test(customFolder, GLib.FileTest.IS_DIR))
        dirs.push(customFolder);

    const picDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES);
    if (picDir && GLib.file_test(picDir, GLib.FileTest.IS_DIR)) {
        const wpSub = GLib.build_filenamev([picDir, 'Wallpapers']);
        if (GLib.file_test(wpSub, GLib.FileTest.IS_DIR))
            dirs.push(wpSub);
        dirs.push(picDir);
    }
    for (const cacheDir of [ONLINE_CACHE_DIR, PROCEDURAL_CACHE_DIR]) {
        if (GLib.file_test(cacheDir, GLib.FileTest.IS_DIR))
            dirs.push(cacheDir);
    }
    if (GLib.file_test('/usr/share/backgrounds', GLib.FileTest.IS_DIR))
        dirs.push('/usr/share/backgrounds');

    const seen = new Set();
    const out = [];
    const perDirLimit = Math.max(12, Math.ceil(maxItems / Math.max(1, dirs.length)));

    const scanDir = (dirPath, depth = 0, dirCounter = {n: 0}) => {
        if (dirCounter.n >= perDirLimit || out.length >= maxItems * 2 || depth > 2)
            return;
        try {
            const dir = Gio.File.new_for_path(dirPath);
            const en = dir.enumerate_children('standard::name,standard::type,time::modified', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null && dirCounter.n < perDirLimit) {
                const name = info.get_name();
                if (name.startsWith('.'))
                    continue;
                const full = GLib.build_filenamev([dirPath, name]);
                const ftype = info.get_file_type();
                if (ftype === Gio.FileType.DIRECTORY) {
                    if (depth < 1)
                        scanDir(full, depth + 1, dirCounter);
                } else if (ftype === Gio.FileType.REGULAR && IMAGE_EXT_RE.test(name)) {
                    if (!seen.has(full)) {
                        seen.add(full);
                        dirCounter.n++;
                        out.push({
                            path: full,
                            name,
                            mtime: info.get_attribute_uint64('time::modified') || 0,
                        });
                    }
                }
            }
            en.close(null);
        } catch (_e) {}
    };

    for (const d of dirs)
        scanDir(d, 0, {n: 0});

    out.sort((a, b) => b.mtime - a.mtime);
    return out.slice(0, maxItems);
}

// ── Papel por horário e luz do dia (Item 1) ─────────────────────────────────
export function readSolarHours() {
    let sunrise = 6.0;
    let sunset = 18.2;
    try {
        if (GLib.file_test(WEATHER_CACHE_PATH, GLib.FileTest.IS_REGULAR)) {
            const [ok, bytes] = GLib.file_get_contents(WEATHER_CACHE_PATH);
            if (ok) {
                const data = JSON.parse(DEC.decode(bytes));
                const parseIsoHour = s => {
                    if (typeof s !== 'string') return NaN;
                    const m = s.match(/T(\d{2}):(\d{2})/);
                    return m ? Number(m[1]) + Number(m[2]) / 60 : NaN;
                };
                const sr = parseIsoHour(data?.sunrise);
                const ss = parseIsoHour(data?.sunset);
                if (Number.isFinite(sr) && sr >= 3 && sr <= 9)
                    sunrise = sr;
                if (Number.isFinite(ss) && ss >= 15 && ss <= 22)
                    sunset = ss;
            }
        }
    } catch (_e) {}
    return {sunrise, sunset};
}

export function getDaySlotForHour(hourFloat, solar = null) {
    const {sunrise, sunset} = solar || readSolarHours();
    const h = ((Number(hourFloat) % 24) + 24) % 24;
    if (h >= sunrise - 0.5 && h < sunrise + 2.5)
        return 'dawn';
    if (h >= sunrise + 2.5 && h < sunset - 1.5)
        return 'day';
    if (h >= sunset - 1.5 && h < sunset + 1.5)
        return 'dusk';
    return 'night';
}

export function getDaySlotLabel(slot) {
    switch (slot) {
    case 'dawn': return 'Amanhecer';
    case 'day': return 'Dia';
    case 'dusk': return 'Entardecer';
    case 'night': return 'Noite';
    default: return 'Dia';
    }
}

export function resolveDaySlotPath(settings, slot) {
    const keyMap = {
        dawn: 'wallpaper-day-dawn',
        day: 'wallpaper-day-day',
        dusk: 'wallpaper-day-dusk',
        night: 'wallpaper-day-night',
    };
    const key = keyMap[slot];
    if (!key || !settings)
        return '';
    const p = (settings.get_string(key) || '').trim();
    return p && GLib.file_test(p, GLib.FileTest.IS_REGULAR) ? p : '';
}

// ── Gerador de Papéis Procedurais em Cairo (Item 9) ─────────────────────────
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function getSystemAccentRgb() {
    try {
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const accent = iface.get_string('accent-color') || 'blue';
        const palette = {
            blue:   [0.21, 0.52, 0.89],
            teal:   [0.13, 0.56, 0.64],
            green:  [0.23, 0.58, 0.38],
            yellow: [0.78, 0.55, 0.12],
            orange: [0.90, 0.45, 0.15],
            red:    [0.82, 0.25, 0.28],
            pink:   [0.84, 0.32, 0.58],
            purple: [0.57, 0.32, 0.78],
            slate:  [0.44, 0.51, 0.58],
        };
        return palette[accent] || palette.blue;
    } catch (_e) {
        return [0.21, 0.52, 0.89];
    }
}

export function parseResolution(resStr) {
    const m = String(resStr || '2560x1440').match(/^(\d{3,4})x(\d{3,4})$/);
    if (!m)
        return [2560, 1440];
    return [
        Math.max(1280, Math.min(3840, Number(m[1]))),
        Math.max(720, Math.min(2160, Number(m[2]))),
    ];
}

export function generateProceduralWallpaper(preset = 'mesh', opts = {}) {
    const [w, h] = parseResolution(opts.resolution || '2560x1440');
    const seed = Number.isFinite(opts.seed) ? opts.seed : Math.floor(Math.random() * 999999);
    const rand = mulberry32(seed);
    ensureDir(PROCEDURAL_CACHE_DIR);

    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
    const cr = new Cairo.Context(surface);

    const accent = getSystemAccentRgb();

    if (preset === 'aurora') {
        // Fundo noturno profundo
        const bg = new Cairo.LinearGradient(0, 0, 0, h);
        bg.addColorStopRGB(0, 0.03, 0.05, 0.10);
        bg.addColorStopRGB(0.55, 0.05, 0.09, 0.16);
        bg.addColorStopRGB(1, 0.02, 0.04, 0.07);
        cr.setSource(bg);
        cr.paint();

        const bands = [
            [0.10, 0.85, 0.65, 0.34],
            [0.18, 0.62, 0.96, 0.30],
            [0.58, 0.32, 0.90, 0.26],
            [0.16, 0.92, 0.72, 0.20],
        ];
        for (let i = 0; i < bands.length; i++) {
            const [r, g, b, alpha] = bands[i];
            const yBase = h * (0.24 + i * 0.12 + (rand() - 0.5) * 0.08);
            const amp = h * (0.09 + rand() * 0.08);
            const phase = rand() * Math.PI * 2;
            const grad = new Cairo.LinearGradient(0, yBase - amp * 2, 0, yBase + amp * 2.4);
            grad.addColorStopRGBA(0, r, g, b, 0);
            grad.addColorStopRGBA(0.45, r, g, b, alpha);
            grad.addColorStopRGBA(0.7, r, g, b, alpha * 0.55);
            grad.addColorStopRGBA(1, r, g, b, 0);

            cr.newPath();
            cr.moveTo(0, h);
            for (let x = 0; x <= w; x += Math.max(16, Math.floor(w / 80))) {
                const t = x / w;
                const y = yBase
                    + Math.sin(t * Math.PI * 2.2 + phase) * amp
                    + Math.cos(t * Math.PI * 4.1 - phase * 0.7) * (amp * 0.35);
                cr.lineTo(x, y);
            }
            cr.lineTo(w, h);
            cr.closePath();
            cr.setSource(grad);
            cr.fill();
        }

        // Estrelas sutis
        for (let i = 0; i < 140; i++) {
            const sx = rand() * w;
            const sy = rand() * h * 0.65;
            const sr = 0.6 + rand() * 1.3;
            cr.setSourceRGBA(1, 1, 1, 0.15 + rand() * 0.45);
            cr.arc(sx, sy, sr, 0, Math.PI * 2);
            cr.fill();
        }
    } else if (preset === 'topo') {
        const bg = new Cairo.LinearGradient(0, 0, w, h);
        bg.addColorStopRGB(0, 0.06, 0.08, 0.12);
        bg.addColorStopRGB(0.5, 0.08, 0.12, 0.18);
        bg.addColorStopRGB(1, 0.05, 0.07, 0.10);
        cr.setSource(bg);
        cr.paint();

        const cx1 = w * (0.25 + rand() * 0.25);
        const cy1 = h * (0.30 + rand() * 0.35);
        const cx2 = w * (0.60 + rand() * 0.25);
        const cy2 = h * (0.35 + rand() * 0.35);

        cr.setLineWidth(Math.max(1.2, w / 1600));
        for (let k = 1; k <= 24; k++) {
            const rad = k * (Math.min(w, h) * 0.042);
            const alpha = Math.max(0.05, 0.26 - k * 0.008);
            cr.setSourceRGBA(accent[0] * 0.7 + 0.3, accent[1] * 0.7 + 0.3, accent[2] * 0.7 + 0.3, alpha);
            cr.newPath();
            for (let a = 0; a <= Math.PI * 2 + 0.05; a += 0.08) {
                const wobble = 1 + 0.14 * Math.sin(a * 3 + k * 0.35) + 0.08 * Math.cos(a * 5 - k * 0.2);
                const x = cx1 + Math.cos(a) * rad * 1.35 * wobble;
                const y = cy1 + Math.sin(a) * rad * 0.9 * wobble;
                if (a === 0) cr.moveTo(x, y);
                else cr.lineTo(x, y);
            }
            cr.closePath();
            cr.stroke();

            if (k <= 16) {
                cr.setSourceRGBA(accent[0], accent[1], accent[2], alpha * 0.75);
                cr.newPath();
                for (let a = 0; a <= Math.PI * 2 + 0.05; a += 0.09) {
                    const wobble = 1 + 0.12 * Math.cos(a * 4 + k * 0.4);
                    const x = cx2 + Math.cos(a) * rad * 1.1 * wobble;
                    const y = cy2 + Math.sin(a) * rad * 0.85 * wobble;
                    if (a === 0) cr.moveTo(x, y);
                    else cr.lineTo(x, y);
                }
                cr.closePath();
                cr.stroke();
            }
        }
    } else if (preset === 'grain') {
        const bg = new Cairo.LinearGradient(0, 0, w, h);
        bg.addColorStopRGB(0, 0.07 + accent[0] * 0.08, 0.08 + accent[1] * 0.08, 0.11 + accent[2] * 0.08);
        bg.addColorStopRGB(0.55, 0.09, 0.10, 0.13);
        bg.addColorStopRGB(1, 0.04, 0.05, 0.07);
        cr.setSource(bg);
        cr.paint();

        // Halo suave central
        const halo = new Cairo.RadialGradient(w * 0.5, h * 0.38, 20, w * 0.5, h * 0.38, Math.max(w, h) * 0.55);
        halo.addColorStopRGBA(0, accent[0], accent[1], accent[2], 0.24);
        halo.addColorStopRGBA(0.6, accent[0] * 0.6, accent[1] * 0.6, accent[2] * 0.8, 0.07);
        halo.addColorStopRGBA(1, 0, 0, 0, 0);
        cr.setSource(halo);
        cr.paint();

        // Textura sutil de grãos
        for (let i = 0; i < 4500; i++) {
            const gx = rand() * w;
            const gy = rand() * h;
            const bright = rand() > 0.5 ? 1 : 0;
            cr.setSourceRGBA(bright, bright, bright, 0.03 + rand() * 0.03);
            cr.rectangle(gx, gy, 2, 2);
            cr.fill();
        }
    } else {
        // 'mesh' ou 'accent': Mesh Liquid Glass com blobs radiais suaves
        const isAccent = preset === 'accent';
        const base = new Cairo.LinearGradient(0, 0, w, h);
        base.addColorStopRGB(0, 0.05, 0.07, 0.12);
        base.addColorStopRGB(1, 0.08, 0.09, 0.14);
        cr.setSource(base);
        cr.paint();

        const colors = isAccent
            ? [
                accent,
                [Math.min(1, accent[0] * 1.25), Math.min(1, accent[1] * 0.9), Math.min(1, accent[2] * 1.2)],
                [Math.max(0.1, accent[2]), Math.min(1, accent[1] * 1.1), Math.max(0.2, accent[0])],
                [0.95, 0.97, 1.0],
            ]
            : [
                [0.14, 0.56, 0.96],
                [0.54, 0.28, 0.92],
                [0.10, 0.78, 0.72],
                [0.94, 0.36, 0.58],
                [0.98, 0.66, 0.24],
            ];

        for (let i = 0; i < 5; i++) {
            const [r, g, b] = colors[i % colors.length];
            const bx = w * (0.12 + rand() * 0.76);
            const by = h * (0.12 + rand() * 0.76);
            const br = Math.max(w, h) * (0.34 + rand() * 0.24);
            const rg = new Cairo.RadialGradient(bx, by, 10, bx, by, br);
            rg.addColorStopRGBA(0, r, g, b, isAccent && i === 3 ? 0.14 : 0.42);
            rg.addColorStopRGBA(0.55, r, g, b, 0.14);
            rg.addColorStopRGBA(1, r, g, b, 0);
            cr.setSource(rg);
            cr.paint();
        }
    }

    const outPath = GLib.build_filenamev([PROCEDURAL_CACHE_DIR, `shelldeck-${preset}-${w}x${h}-${seed}.png`]);
    try {
        surface.writeToPNG(outPath);
    } finally {
        try { cr.$dispose(); } catch (_e) {}
        try { surface.finish(); } catch (_e) {}
    }

    // Mantém no máximo 16 procedurais recentes em cache, poupando papéis em uso/favoritos/slots
    const protectedSet = getProtectedWallpaperPaths(opts.settings || null);
    protectedSet.add(outPath);
    pruneDirByCount(PROCEDURAL_CACHE_DIR, 16, protectedSet);
    return outPath;
}

function pruneDirByCount(dirPath, maxFiles, protectedSet = null) {
    try {
        const dir = Gio.File.new_for_path(dirPath);
        if (!dir.query_exists(null))
            return;
        const en = dir.enumerate_children('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const files = [];
        let info;
        while ((info = en.next_file(null)) !== null) {
            files.push({
                path: GLib.build_filenamev([dirPath, info.get_name()]),
                mtime: info.get_attribute_uint64('time::modified') || 0,
            });
        }
        en.close(null);
        if (files.length <= maxFiles)
            return;
        files.sort((a, b) => b.mtime - a.mtime);
        for (const f of files.slice(maxFiles)) {
            if (protectedSet?.has(f.path))
                continue;
            try { Gio.File.new_for_path(f.path).delete(null); } catch (_e) {}
        }
    } catch (_e) {}
}

// ── Fontes Online de Wallpaper (Item 6) ─────────────────────────────────────
function getSoupSession() {
    _soupSession ??= new Soup.Session({timeout: 25, idle_timeout: 30});
    return _soupSession;
}

function httpGetBytesAsync(url, cancellable = null) {
    return new Promise((resolve, reject) => {
        if (!/^https:\/\//i.test(url)) {
            reject(new Error('Apenas URLs HTTPS são permitidas'));
            return;
        }
        const sess = getSoupSession();
        const msg = Soup.Message.new('GET', url);
        msg.request_headers.append('User-Agent', 'ShellDeck-GNOME/2.34');
        sess.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
            let stream;
            try {
                stream = s.send_finish(res);
            } catch (e) {
                reject(e);
                return;
            }
            // Bloqueia downgrade para HTTP via redirect
            const finalScheme = msg.get_uri?.()?.get_scheme?.() || '';
            if (finalScheme && finalScheme.toLowerCase() !== 'https') {
                try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                reject(new Error('Redirect inseguro para HTTP bloqueado'));
                return;
            }
            let status = 0;
            try {
                status = Number(msg.get_status());
            } catch (e) {
                const m = /^(\d{3})\b/.exec(String(e?.message ?? ''));
                status = m ? Number(m[1]) : 0;
            }
            if (status < 200 || status >= 300) {
                try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                reject(new Error(`HTTP ${status}`));
                return;
            }
            const chunks = [];
            let total = 0;
            const pump = () => {
                stream.read_bytes_async(65536, GLib.PRIORITY_DEFAULT, cancellable, (st, r2) => {
                    let bytes;
                    try {
                        bytes = st.read_bytes_finish(r2);
                    } catch (e) {
                        try { st.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                        reject(e);
                        return;
                    }
                    const arr = bytes.toArray();
                    if (!arr.length) {
                        try { st.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                        const merged = new Uint8Array(total);
                        let off = 0;
                        for (const c of chunks) {
                            merged.set(c, off);
                            off += c.length;
                        }
                        resolve({bytes: merged, contentType: msg.response_headers.get_content_type()?.[0] || ''});
                        return;
                    }
                    total += arr.length;
                    if (total > MAX_DOWNLOAD_BYTES) {
                        try { st.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                        reject(new Error('Imagem excede limite seguro de 18 MB'));
                        return;
                    }
                    chunks.push(arr);
                    pump();
                });
            };
            pump();
        });
    });
}

export function pruneOnlineCache(maxMb = 150, protectedSet = null) {
    const maxBytes = Math.max(20, Number(maxMb) || 150) * 1024 * 1024;
    try {
        const dir = Gio.File.new_for_path(ONLINE_CACHE_DIR);
        if (!dir.query_exists(null))
            return {removed: 0, totalBytes: 0};
        const en = dir.enumerate_children('standard::name,standard::size,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const files = [];
        let total = 0;
        let info;
        while ((info = en.next_file(null)) !== null) {
            const size = info.get_size();
            total += size;
            files.push({
                path: GLib.build_filenamev([ONLINE_CACHE_DIR, info.get_name()]),
                size,
                mtime: info.get_attribute_uint64('time::modified') || 0,
            });
        }
        en.close(null);
        files.sort((a, b) => a.mtime - b.mtime); // mais antigos primeiro
        let removed = 0;
        for (const f of files) {
            if (total <= maxBytes)
                break;
            if (protectedSet?.has(f.path))
                continue;
            try {
                Gio.File.new_for_path(f.path).delete(null);
                total -= f.size;
                removed++;
            } catch (_e) {}
        }
        return {removed, totalBytes: total};
    } catch (_e) {
        return {removed: 0, totalBytes: 0};
    }
}

export function clearOnlineCache(settings = null) {
    const protectedSet = getProtectedWallpaperPaths(settings);
    try {
        const dir = Gio.File.new_for_path(ONLINE_CACHE_DIR);
        if (!dir.query_exists(null))
            return 0;
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let count = 0;
        let info;
        while ((info = en.next_file(null)) !== null) {
            const full = GLib.build_filenamev([ONLINE_CACHE_DIR, info.get_name()]);
            if (protectedSet.has(full))
                continue;
            try {
                Gio.File.new_for_path(full).delete(null);
                count++;
            } catch (_e) {}
        }
        en.close(null);
        return count;
    } catch (_e) {
        return 0;
    }
}

function looksLikeValidImage(bytes, contentType) {
    if (!bytes || bytes.length < 16)
        return false;
    const isJpeg = bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
    const isWebp = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (isJpeg || isPng || isWebp)
        return true;
    return /^image\/(jpeg|png|webp|bmp)/i.test(contentType || '');
}

export async function fetchOnlineWallpaper(source = 'bing', opts = {}) {
    const ultrawide = Boolean(opts.ultrawide);
    const maxCacheMb = Number(opts.maxCacheMb) || 150;
    const cancellable = opts.cancellable || null;

    ensureDir(ONLINE_CACHE_DIR);

    let imgUrl = '';
    let title = '';
    let ext = 'jpg';

    if (source === 'bing') {
        const metaRes = await httpGetBytesAsync(
            'https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=pt-BR',
            cancellable
        );
        const data = JSON.parse(DEC.decode(metaRes.bytes));
        const item = data?.images?.[0];
        if (!item?.urlbase || typeof item.urlbase !== 'string' || !item.urlbase.startsWith('/') || item.urlbase.includes('..') || item.urlbase.includes('@') || item.urlbase.includes('://'))
            throw new Error('Bing não retornou imagem do dia válida');
        imgUrl = `https://www.bing.com${item.urlbase}_UHD.jpg`;
        title = item.title || item.copyright || 'Bing do Dia';
    } else if (source === 'nasa') {
        const metaRes = await httpGetBytesAsync(
            'https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY',
            cancellable
        );
        const data = JSON.parse(DEC.decode(metaRes.bytes));
        if (data?.media_type !== 'image')
            throw new Error('A foto NASA APOD de hoje é um vídeo — tente outra fonte');
        imgUrl = data.hdurl || data.url || '';
        title = data.title || 'NASA APOD';
    } else if (source === 'wallhaven') {
        const ratioParam = ultrawide ? '&ratios=21x9' : '&ratios=16x9,16x10';
        const minRes = ultrawide ? '2560x1080' : '1920x1080';
        const metaRes = await httpGetBytesAsync(
            `https://wallhaven.cc/api/v1/search?sorting=toplist&topRange=1M&purity=100&atleast=${minRes}${ratioParam}`,
            cancellable
        );
        const data = JSON.parse(DEC.decode(metaRes.bytes));
        const arr = Array.isArray(data?.data) ? data.data : [];
        if (!arr.length)
            throw new Error('Wallhaven não retornou resultados para este filtro');
        const pick = arr[Math.floor(Math.random() * Math.min(arr.length, 16))];
        if (!pick?.path || typeof pick.path !== 'string' || !/^https:\/\/(w|th)\.wallhaven\.cc\//.test(pick.path))
            throw new Error('Wallhaven retornou item sem URL válida');
        imgUrl = pick.path;
        title = `Wallhaven #${pick.id}`;
        if (imgUrl.endsWith('.png'))
            ext = 'png';
    } else {
        // picsum
        const dims = ultrawide ? '3440/1440' : '2560/1440';
        imgUrl = `https://picsum.photos/${dims}`;
        title = 'Picsum Alta Resolução';
    }

    if (!imgUrl)
        throw new Error('URL de imagem vazia');

    const imgRes = await httpGetBytesAsync(imgUrl, cancellable);
    if (!looksLikeValidImage(imgRes.bytes, imgRes.contentType))
        throw new Error('A resposta recebida não é uma imagem válida');
    if (imgRes.contentType.includes('png'))
        ext = 'png';
    else if (imgRes.contentType.includes('webp'))
        ext = 'webp';

    const stamp = Date.now();
    const outPath = GLib.build_filenamev([ONLINE_CACHE_DIR, `${source}-${stamp}.${ext}`]);
    GLib.file_set_contents(outPath, imgRes.bytes);
    const protectedSet = getProtectedWallpaperPaths(opts.settings || null);
    protectedSet.add(outPath);
    pruneOnlineCache(maxCacheMb, protectedSet);

    return {path: outPath, title, source};
}
