// Converte bytes JPEG/PNG em conteúdo que um ator do Shell consegue desenhar.
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import St from 'gi://St';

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
