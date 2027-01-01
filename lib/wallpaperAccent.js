// Wallpaper Accent Sync — extrai de forma assíncrona a cor de acento dominante
// do papel de parede atual e sincroniza o brilho especular do Liquid Glass.
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {setLiquidGlassAccent} from './blur.js';

function rgbToHsl(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min)
        return [0, 0, l];
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r)
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g)
        h = ((b - r) / d + 2) / 6;
    else
        h = ((r - g) / d + 4) / 6;
    return [h, s, l];
}

function hslToRgb(h, s, l) {
    if (s === 0)
        return [l, l, l];
    const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)];
}

function extractDominantAccent(pixbuf) {
    if (!pixbuf)
        return null;
    const w = pixbuf.get_width();
    const h = pixbuf.get_height();
    const nChan = pixbuf.get_n_channels();
    const rowstride = pixbuf.get_rowstride();
    const pixels = pixbuf.get_pixels();
    if (!pixels || w < 1 || h < 1 || nChan < 3)
        return null;

    // 18 buckets de matiz (20° cada) ponderados por saturação e conforto de luminância
    const buckets = Array.from({length: 18}, () => ({w: 0, r: 0, g: 0, b: 0}));
    let fallbackR = 0, fallbackG = 0, fallbackB = 0, fallbackN = 0;

    for (let y = 0; y < h; y++) {
        const rowOff = y * rowstride;
        for (let x = 0; x < w; x++) {
            const off = rowOff + x * nChan;
            const r = pixels[off] / 255;
            const g = pixels[off + 1] / 255;
            const b = pixels[off + 2] / 255;
            const [, s, l] = rgbToHsl(r, g, b);
            fallbackR += r;
            fallbackG += g;
            fallbackB += b;
            fallbackN++;
            if (l < 0.14 || l > 0.88 || s < 0.18)
                continue;
            const [hue] = rgbToHsl(r, g, b);
            const idx = Math.min(17, Math.floor(hue * 18));
            const lumFactor = 1 - Math.abs(l - 0.52) * 1.4;
            const weight = s * s * Math.max(0.2, lumFactor);
            buckets[idx].w += weight;
            buckets[idx].r += r * weight;
            buckets[idx].g += g * weight;
            buckets[idx].b += b * weight;
        }
    }

    let best = null;
    for (const b of buckets) {
        if (b.w > 0 && (!best || b.w > best.w))
            best = b;
    }

    let r, g, b;
    if (best && best.w > 0.05) {
        r = best.r / best.w;
        g = best.g / best.w;
        b = best.b / best.w;
    } else if (fallbackN > 0) {
        r = fallbackR / fallbackN;
        g = fallbackG / fallbackN;
        b = fallbackB / fallbackN;
    } else {
        return null;
    }

    // Normaliza o acento para ficar sempre luminoso e elegante sobre vidro escuro
    const [hue, sat, lum] = rgbToHsl(r, g, b);
    const niceSat = Math.max(0.42, Math.min(0.88, sat * 1.15));
    const niceLum = Math.max(0.56, Math.min(0.74, lum < 0.45 ? 0.62 : lum));
    return hslToRgb(hue, niceSat, niceLum);
}

export class WallpaperAccentSync {
    constructor(settings, onAccentChanged = null) {
        this._settings = settings;
        this._onAccentChanged = onAccentChanged;
        this._bgSettings = null;
        this._ifSettings = null;
        this._cancellable = null;
        this._debounceId = 0;
        this._lastUri = null;
        this._currentHex = null;
        this._destroyed = false;
    }

    get currentHex() {
        return this._currentHex;
    }

    _rgbToHex(rgb) {
        if (!Array.isArray(rgb) || rgb.length < 3)
            return null;
        const ch = v => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
        return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
    }

    enable() {
        this._destroyed = false;
        try {
            this._bgSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            this._ifSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        } catch (_e) {
            return;
        }

        this._bgSettings.connectObject(
            'changed::picture-uri', () => this._scheduleSync(),
            'changed::picture-uri-dark', () => this._scheduleSync(),
            this
        );
        this._ifSettings.connectObject(
            'changed::color-scheme', () => this._scheduleSync(),
            this
        );
        this._settings.connectObject(
            'changed::liquid-glass-accent-sync', () => this._scheduleSync(true),
            'changed::liquid-glass-sheen', () => this._scheduleSync(true),
            this
        );

        this._scheduleSync(true);
    }

    _scheduleSync(immediate = false) {
        if (this._destroyed)
            return;
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        if (immediate) {
            this._syncNow();
            return;
        }
        this._debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._debounceId = 0;
            if (!this._destroyed)
                this._syncNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    _resolveWallpaperUri() {
        if (!this._bgSettings)
            return '';
        const scheme = this._ifSettings?.get_string('color-scheme') || '';
        const darkUri = this._bgSettings.get_string('picture-uri-dark') || '';
        const lightUri = this._bgSettings.get_string('picture-uri') || '';
        return scheme === 'prefer-dark' ? (darkUri || lightUri) : (lightUri || darkUri);
    }

    _syncNow() {
        if (this._destroyed)
            return;
        if (!this._settings?.get_boolean('liquid-glass-accent-sync') ||
            !this._settings?.get_boolean('liquid-glass-sheen')) {
            try { this._cancellable?.cancel(); } catch (_e) {}
            this._cancellable = null;
            this._lastUri = null;
            this._currentHex = null;
            setLiquidGlassAccent(null);
            this._onAccentChanged?.(null);
            return;
        }

        const uri = this._resolveWallpaperUri();
        if (!uri || uri === this._lastUri)
            return;

        let file;
        try {
            file = uri.startsWith('file://') ? Gio.File.new_for_uri(uri) : Gio.File.new_for_path(uri);
        } catch (_e) {
            return;
        }
        const path = file.get_path();
        if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
            return;

        this._lastUri = uri;
        try { this._cancellable?.cancel(); } catch (_e) {}
        const canc = new Gio.Cancellable();
        this._cancellable = canc;

        const clearAccent = () => {
            if (!this._destroyed && this._cancellable === canc) {
                this._currentHex = null;
                setLiquidGlassAccent(null);
                this._onAccentChanged?.(null);
            }
        };

        // Verifica tamanho (ignora arquivos > 30 MB) e decodifica em thread de I/O fora do loop principal
        file.query_info_async('standard::size', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, canc, (f, infoRes) => {
            if (this._destroyed || this._cancellable !== canc)
                return;
            try {
                const info = f.query_info_finish(infoRes);
                const size = info.get_size();
                if (size <= 0 || size > 30 * 1024 * 1024) {
                    clearAccent();
                    return;
                }
            } catch (_e) {
                clearAccent();
                return;
            }
            f.read_async(GLib.PRIORITY_LOW, canc, (f2, streamRes) => {
                if (this._destroyed || this._cancellable !== canc)
                    return;
                let stream;
                try {
                    stream = f2.read_finish(streamRes);
                } catch (_e) {
                    clearAccent();
                    return;
                }
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 40, 40, false, canc, (_src, pixRes) => {
                    try { stream.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    if (this._destroyed || this._cancellable !== canc)
                        return;
                    try {
                        const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(pixRes);
                        const rgb = extractDominantAccent(pixbuf);
                        if (!this._destroyed && this._cancellable === canc) {
                            this._currentHex = this._rgbToHex(rgb);
                            setLiquidGlassAccent(rgb);
                            this._onAccentChanged?.(rgb);
                        }
                    } catch (_e) {
                        clearAccent();
                    }
                });
            });
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._debounceId) {
            GLib.source_remove(this._debounceId);
            this._debounceId = 0;
        }
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        try { this._bgSettings?.disconnectObject(this); } catch (_e) {}
        try { this._ifSettings?.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._bgSettings = null;
        this._ifSettings = null;
        this._onAccentChanged = null;
        this._currentHex = null;
        setLiquidGlassAccent(null);
    }
}
