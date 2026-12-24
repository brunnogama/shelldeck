// Núcleo compartilhado do Relógio com Efeito de Profundidade (iOS / Xiaomi HyperOS):
// - Renderiza tipografia alta/condensada nítida em PangoCairo (sem nunca cortar com "...").
// - Gerencia cache + geração assíncrona do recorte de primeiro plano (lib/depth_mask.py).
// - Compartilhado entre o Relógio do Desktop (lib/desktopClock.js) e a Tela de Bloqueio (lib/lockScreenClock.js).
import Cairo from 'cairo';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

const DEC = new TextDecoder();
const CACHE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'depth-masks']);
const MAX_CACHE_FILES = 16;

const DAYS_SHORT_PT = ['Dom.', 'Seg.', 'Ter.', 'Qua.', 'Qui.', 'Sex.', 'Sáb.'];
const MONTHS_SHORT_PT = [
    'jan.', 'fev.', 'mar.', 'abr.', 'mai.', 'jun.',
    'jul.', 'ago.', 'set.', 'out.', 'nov.', 'dez.',
];

// Deduplica execuções simultâneas + cache negativo de falhas (60s)
const _inFlight = new Map();
const _failCache = new Map(); // hash -> timestamp ms

export function resolveCurrentWallpaperPath() {
    try {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const dark = iface.get_string('color-scheme') === 'prefer-dark';
        const raw = (dark ? bg.get_string('picture-uri-dark') : bg.get_string('picture-uri'))
            || bg.get_string('picture-uri-dark')
            || bg.get_string('picture-uri')
            || '';
        if (!raw) return '';
        const f = raw.startsWith('file://') ? Gio.File.new_for_uri(raw) : Gio.File.new_for_path(raw);
        const p = f.get_path();
        return p && GLib.file_test(p, GLib.FileTest.IS_REGULAR) ? p : '';
    } catch (_e) {
        return '';
    }
}

// Decodificação 100% assíncrona do PNG para não bloquear o thread principal do GNOME Shell
export function loadPngAsContentAsync(path, cancellable = null) {
    return new Promise(resolve => {
        if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR)) {
            resolve(null);
            return;
        }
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
                try { stream.close_async(GLib.PRIORITY_DEFAULT, null, null); } catch (_e) {}
                try {
                    const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r2);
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
    });
}

function pruneDepthMaskCache() {
    try {
        const dir = Gio.File.new_for_path(CACHE_DIR);
        if (!dir.query_exists(null)) return;
        const en = dir.enumerate_children('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const pngs = [];
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (name.endsWith('.png') && !name.includes('.tmp.'))
                pngs.push({name, mtime: info.get_attribute_uint64('time::modified')});
        }
        en.close(null);
        if (pngs.length <= MAX_CACHE_FILES) return;
        pngs.sort((a, b) => b.mtime - a.mtime);
        for (const old of pngs.slice(MAX_CACHE_FILES)) {
            try { dir.get_child(old.name).delete(null); } catch (_e) {}
            try { dir.get_child(`${old.name}.json`).delete(null); } catch (_e) {}
        }
    } catch (_e) {}
}

function readMetaSync(metaPath) {
    try {
        if (!GLib.file_test(metaPath, GLib.FileTest.IS_REGULAR))
            return null;
        const [ok, bytes] = GLib.file_get_contents(metaPath);
        return ok ? JSON.parse(DEC.decode(bytes)) : null;
    } catch (_e) {
        return null;
    }
}

function cachePathsFor(wallPath, monW, monH, engine, stretchPct = 175) {
    let mtime = '0';
    try {
        const info = Gio.File.new_for_path(wallPath).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        mtime = String(info.get_attribute_uint64('time::modified'));
    } catch (_e) {}
    const key = `${wallPath}|${mtime}|${monW}x${monH}|${engine}|s${stretchPct}|v4`;
    const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1).slice(0, 24);
    const pngPath = GLib.build_filenamev([CACHE_DIR, `${hash}.png`]);
    return {hash, pngPath, metaPath: `${pngPath}.json`};
}

export function clearDepthMaskCache() {
    try {
        const dir = Gio.File.new_for_path(CACHE_DIR);
        if (!dir.query_exists(null)) return;
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            try {
                dir.get_child(info.get_name()).delete(null);
            } catch (_e) {}
        }
        en.close(null);
    } catch (_e) {}
}

const DEFAULT_PLACEMENT = {cx: 0.5, topY: 0.075, scale: 1.0};

/**
 * Obtém {content, placement} para o papel de parede atual.
 * - cacheOnly: quando true (ex.: Tela de Bloqueio), nunca dispara Python nem rede; lê apenas o cache pronto.
 * - cancellable: Gio.Cancellable opcional para encerrar o subprocesso/timer imediatamente se substituído ou destruído.
 */
export async function getDepthMaskInfo(extDir, settings, monW, monH, forceRefresh = false, opts = {}) {
    const {cacheOnly = false, cancellable = null} = opts ?? {};
    if (!settings?.get_boolean('desktop-clock-depth-enabled'))
        return {content: null, placement: DEFAULT_PLACEMENT};

    // 1) PNG manual escolhido pelo usuário nas preferências (se configurado)
    const custom = (settings.get_string('desktop-clock-depth-custom-mask') || '').trim();
    if (custom && GLib.file_test(custom, GLib.FileTest.IS_REGULAR))
        return {content: await loadPngAsContentAsync(custom, cancellable), placement: DEFAULT_PLACEMENT};

    const wallPath = resolveCurrentWallpaperPath();
    if (!wallPath || monW < 200 || monH < 200)
        return {content: null, placement: DEFAULT_PLACEMENT};

    const engine = settings.get_string('desktop-clock-depth-engine') || 'auto';
    const stretchPct = Math.max(100, Math.min(240, settings.get_int('desktop-clock-depth-stretch') || 175));
    const {hash, pngPath, metaPath} = cachePathsFor(wallPath, monW, monH, engine, stretchPct);

    if (!forceRefresh) {
        const cached = readMetaSync(metaPath);
        if (cached && cached.ok) {
            const placement = cached.placement || DEFAULT_PLACEMENT;
            if (!cached.hasSubject)
                return {content: null, placement};
            if (GLib.file_test(pngPath, GLib.FileTest.IS_REGULAR))
                return {content: await loadPngAsContentAsync(pngPath, cancellable), placement};
        }
        const failAt = _failCache.get(hash);
        if (failAt && Date.now() - failAt < 60_000)
            return {content: null, placement: DEFAULT_PLACEMENT};
    }

    if (cacheOnly)
        return {content: null, placement: DEFAULT_PLACEMENT};

    if (_inFlight.has(hash))
        return await _inFlight.get(hash);

    const scriptPath = extDir?.get_child('lib')?.get_child('depth_mask.py')?.get_path();
    if (!scriptPath || !GLib.file_test(scriptPath, GLib.FileTest.IS_REGULAR))
        return {content: null, placement: DEFAULT_PLACEMENT};

    const task = new Promise(resolve => {
        let tid = 0;
        let cancelId = 0;
        let proc = null;
        const cleanup = () => {
            if (tid) { GLib.source_remove(tid); tid = 0; }
            if (cancelId && cancellable) {
                try { cancellable.disconnect(cancelId); } catch (_e) {}
                cancelId = 0;
            }
        };
        try {
            GLib.mkdir_with_parents(CACHE_DIR, 0o700);
            proc = Gio.Subprocess.new(
                [
                    'python3', scriptPath,
                    '--input', wallPath,
                    '--output', pngPath,
                    '--width', String(Math.round(monW)),
                    '--height', String(Math.round(monH)),
                    '--engine', engine,
                    '--stretch', String(stretchPct),
                ],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            if (cancellable) {
                cancelId = cancellable.connect(() => {
                    cleanup();
                    try { proc?.force_exit(); } catch (_e) {}
                    resolve({content: null, placement: DEFAULT_PLACEMENT});
                });
            }
            tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 28_000, () => {
                tid = 0;
                cleanup();
                try { proc?.force_exit(); } catch (_e) {}
                _failCache.set(hash, Date.now());
                resolve({content: null, placement: DEFAULT_PLACEMENT});
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, cancellable, async (p, res) => {
                cleanup();
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        _failCache.set(hash, Date.now());
                        resolve({content: null, placement: DEFAULT_PLACEMENT});
                        return;
                    }
                    const meta = JSON.parse((out || '').trim().split('\n').pop() || '{}');
                    const placement = meta.placement || DEFAULT_PLACEMENT;
                    pruneDepthMaskCache();
                    if (meta.ok && meta.hasSubject && GLib.file_test(pngPath, GLib.FileTest.IS_REGULAR)) {
                        resolve({content: await loadPngAsContentAsync(pngPath, cancellable), placement});
                        return;
                    }
                    resolve({content: null, placement});
                    return;
                } catch (_e) {
                    _failCache.set(hash, Date.now());
                }
                resolve({content: null, placement: DEFAULT_PLACEMENT});
            });
        } catch (_e) {
            cleanup();
            _failCache.set(hash, Date.now());
            resolve({content: null, placement: DEFAULT_PLACEMENT});
        }
    }).finally(() => {
        _inFlight.delete(hash);
    });

    _inFlight.set(hash, task);
    return await task;
}

export async function getDepthMaskContent(extDir, settings, monW, monH, forceRefresh = false) {
    const info = await getDepthMaskInfo(extDir, settings, monW, monH, forceRefresh);
    return info.content;
}

/**
 * Desenha o relógio gigante estilo iOS 26 / Xiaomi HyperOS em PangoCairo:
 * - Data limpa centralizada no topo ("Qui., 24 de dez.")
 * - Horas grandes, condensadas e estiradas verticalmente (ex.: "11:27") com gradiente suave
 *   e sombra discreta para profundidade atrás dos recortes de primeiro plano.
 */
export function drawDepthClock(cr, w, h, opts = {}) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const dateStr = `${DAYS_SHORT_PT[now.getDay()]} ${now.getDate()} de ${MONTHS_SHORT_PT[now.getMonth()]}`;

    const stretchPct = Math.max(100, Math.min(240, opts.stretchPct ?? 175));
    const stretchY = stretchPct / 100.0;
    const place = opts.placement || DEFAULT_PLACEMENT;
    const pScale = Math.max(0.72, Math.min(1.15, place.scale ?? 1.0));
    // Mesma fórmula exata de compute_smart_placement() em depth_mask.py!
    const baseSize = Math.round(Math.max(88, Math.min(260, h * 0.215 * pScale)));
    const topMargin = Math.round(h * Math.max(0.05, Math.min(0.50, place.topY ?? 0.08)));
    const cx = Math.round(w * Math.max(0.22, Math.min(0.78, place.cx ?? 0.5)));

    // 1) Data editorial nítida acima das horas
    const dateLayout = PangoCairo.create_layout(cr);
    const dateFontSize = Math.max(15, Math.round(baseSize * 0.165));
    dateLayout.set_font_description(Pango.FontDescription.from_string(`Adwaita Sans SemiBold ${dateFontSize}px`));
    dateLayout.set_text(dateStr, -1);
    const [, dateLog] = dateLayout.get_pixel_extents();
    const dx = Math.round(cx - dateLog.width / 2);
    const dy = topMargin;

    cr.save();
    cr.setSourceRGBA(0, 0, 0, 0.20);
    cr.moveTo(dx, dy + 2);
    PangoCairo.show_layout(cr, dateLayout);
    cr.setSourceRGBA(1, 1, 1, 0.48);
    cr.moveTo(dx, dy);
    PangoCairo.show_layout(cr, dateLayout);
    cr.restore();

    // 2) Relógio gigante estirado verticalmente estilo iOS / Xiaomi (vidro translúcido integrado ao papel de parede)
    const timeLayout = PangoCairo.create_layout(cr);
    // Usa fonte condensada ("Aptos Narrow") se disponível, com fallback limpo para Adwaita Sans
    timeLayout.set_font_description(Pango.FontDescription.from_string(`Aptos Narrow, Adwaita Sans Bold ${baseSize}px`));
    timeLayout.set_text(`${hh}:${mm}`, -1);
    const [timeInk, timeLog] = timeLayout.get_pixel_extents();

    const tyBase = dy + dateLog.height + Math.round(baseSize * 0.04);
    const scaledH = timeInk.height * stretchY;

    // Sombra ultraleve + preenchimento translúcido que absorve a cor do papel de parede
    cr.save();
    cr.translate(cx, tyBase);
    cr.scale(1.0, stretchY);
    cr.translate(-timeLog.width / 2, -timeInk.y);

    cr.setSourceRGBA(0, 0, 0, 0.06);
    cr.moveTo(0, 3 / stretchY);
    PangoCairo.show_layout(cr, timeLayout);

    const grad = new Cairo.LinearGradient(0, timeInk.y, 0, timeInk.y + timeInk.height);
    grad.addColorStopRGBA(0.0, 1.0, 1.0, 1.0, 0.32);
    grad.addColorStopRGBA(0.65, 0.96, 0.98, 1.0, 0.27);
    grad.addColorStopRGBA(1.0, 0.90, 0.94, 1.0, 0.22);
    cr.setSource(grad);
    cr.moveTo(0, 0);
    PangoCairo.layout_path(cr, timeLayout);
    cr.fill();
    cr.restore();

    // 3) Subtítulo opcional bem discreto (apenas no Desktop, se passado)
    if (opts.subtitle) {
        const subLayout = PangoCairo.create_layout(cr);
        const subSize = Math.max(12, Math.round(dateFontSize * 0.62));
        subLayout.set_font_description(Pango.FontDescription.from_string(`Adwaita Sans Medium ${subSize}px`));
        subLayout.set_text(opts.subtitle, -1);
        const [, subLog] = subLayout.get_pixel_extents();
        const sx = Math.round(cx - subLog.width / 2);
        const sy = Math.round(tyBase + scaledH + 14);
        cr.save();
        cr.setSourceRGBA(0, 0, 0, 0.30);
        cr.moveTo(sx, sy + 1);
        PangoCairo.show_layout(cr, subLayout);
        cr.setSourceRGBA(1, 1, 1, 0.68);
        cr.moveTo(sx, sy);
        PangoCairo.show_layout(cr, subLayout);
        cr.restore();
    }
}
