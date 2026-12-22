// Ícone de bateria em forma de pílula em pé, colorido conforme o nível.
import St from 'gi://St';

// verde (alto) → amarelo → laranja → vermelho (baixo)
export function levelColor(pct) {
    if (pct >= 60)
        return [0.19, 0.82, 0.35];
    if (pct >= 35)
        return [1.0, 0.80, 0.0];
    if (pct >= 15)
        return [1.0, 0.62, 0.04];
    return [1.0, 0.27, 0.23];
}

export function batteryPill(pct, {width = 11, height = 22} = {}) {
    const area = new St.DrawingArea({width, height, style_class: 'meny-battery-pill'});
    area.connect('repaint', () => {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = w / 2;
        const path = () => {
            cr.newPath();
            cr.arc(w / 2, r, r - 0.5, Math.PI, 2 * Math.PI);
            cr.arc(w / 2, h - r, r - 0.5, 0, Math.PI);
            cr.closePath();
        };
        // fundo (trilho)
        path();
        cr.setSourceRGBA(1, 1, 1, 0.22);
        cr.fill();
        // preenchimento de baixo para cima
        const level = Math.max(0, Math.min(100, pct)) / 100;
        const [cr_, cg, cb] = levelColor(pct);
        cr.save();
        path();
        cr.clip();
        cr.rectangle(0, h * (1 - level), w, h * level);
        cr.setSourceRGBA(cr_, cg, cb, 1);
        cr.fill();
        cr.restore();
        cr.$dispose();
    });
    return area;
}
