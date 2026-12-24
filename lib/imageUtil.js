// Converte bytes JPEG/PNG em conteúdo que um ator do Shell consegue desenhar.
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

const THUMB_CACHE = new Map();
const TEXTURE_CACHE = new Map();
const MAX_THUMBS = 48;
const MAX_TEXTURES = 24;

/**
 * Carrega uma Cogl.Texture2D escalada em segundo plano (assíncrona) para uso nativo
 * com Meta.Background.set_texture() + Meta.BackgroundContent.rounded_clip_radius no GNOME 51.
 */
export function coglTextureAsync(filePath, maxW = 1600, maxH = 900, mtime = 0) {
    const key = `${filePath}|${mtime}|${maxW}x${maxH}`;
    if (TEXTURE_CACHE.has(key))
        return Promise.resolve(TEXTURE_CACHE.get(key));

    return new Promise(resolve => {
        try {
            const file = Gio.File.new_for_path(filePath);
            file.read_async(GLib.PRIORITY_LOW, null, (f, res) => {
                let stream;
                try {
                    stream = f.read_finish(res);
                } catch (_e) {
                    resolve(null);
                    return;
                }
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                    stream, maxW, maxH, true, null, (_obj, r2) => {
                        try { stream.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                        try {
                            const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(r2);
                            const ctx = global.stage.context.get_backend().get_cogl_context();
                            const hasAlpha = pb.get_has_alpha();
                            const coglFormat = hasAlpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888;
                            const components = hasAlpha ? Cogl.TextureComponents.RGBA : Cogl.TextureComponents.RGB;
                            const w = pb.get_width();
                            const h = pb.get_height();
                            let tex = Cogl.Texture2D.new_with_size(ctx, w, h);
                            tex.set_components(components);
                            try {
                                tex.allocate();
                            } catch (_e2) {
                                tex = Cogl.Texture2DSliced.new_with_size(ctx, w, h, Cogl.TEXTURE_MAX_WASTE);
                                tex.set_components(components);
                            }
                            const data = pb.read_pixel_bytes().get_data();
                            if (!tex.set_data(coglFormat, pb.get_rowstride(), data, 0)) {
                                resolve(null);
                                return;
                            }
                            if (TEXTURE_CACHE.size >= MAX_TEXTURES) {
                                const oldest = TEXTURE_CACHE.keys().next().value;
                                TEXTURE_CACHE.delete(oldest);
                            }
                            TEXTURE_CACHE.set(key, tex);
                            resolve(tex);
                        } catch (_e) {
                            resolve(null);
                        }
                    }
                );
            });
        } catch (_e) {
            resolve(null);
        }
    });
}

export function imageContent(bytes) {
    const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
    const pb = GdkPixbuf.Pixbuf.new_from_stream(stream, null);
    stream.close(null);
    const image = new St.ImageContent({preferred_width: pb.get_width(), preferred_height: pb.get_height()});
    image.set_bytes(global.stage.context.get_backend().get_cogl_context(), pb.read_pixel_bytes(),
        pb.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        pb.get_width(), pb.get_height(), pb.get_rowstride());
    return image;
}

/**
 * Carrega miniatura de imagem em segundo plano (sem travar a UI) com cache LRU leve.
 */
export function thumbContentAsync(filePath, maxW = 180, maxH = 110, mtime = 0) {
    const key = `${filePath}|${mtime}|${maxW}x${maxH}`;
    if (THUMB_CACHE.has(key))
        return Promise.resolve(THUMB_CACHE.get(key));

    return new Promise(resolve => {
        try {
            const file = Gio.File.new_for_path(filePath);
            file.read_async(GLib.PRIORITY_LOW, null, (f, res) => {
                let stream;
                try {
                    stream = f.read_finish(res);
                } catch (_e) {
                    resolve(null);
                    return;
                }
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                    stream, maxW, maxH, true, null, (_obj, r2) => {
                        try { stream.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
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
                                pb.get_width(), pb.get_height(), pb.get_rowstride()
                            );
                            if (THUMB_CACHE.size >= MAX_THUMBS) {
                                const oldest = THUMB_CACHE.keys().next().value;
                                THUMB_CACHE.delete(oldest);
                            }
                            THUMB_CACHE.set(key, img);
                            resolve(img);
                        } catch (_e) {
                            resolve(null);
                        }
                    }
                );
            });
        } catch (_e) {
            resolve(null);
        }
    });
}
