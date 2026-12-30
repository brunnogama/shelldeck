// Desktop Vivo — Micro-efeitos Climáticos Atmosféricos em Cairo (ShellDeck)
// Renderiza chuva suave, brilho solar, estrelas noturnas ou névoa sutil no card de Clima
// (~15 fps apenas enquanto visível, 1 frame estático em reduced_motion, cleanup no destroy).
import Cairo from 'cairo';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

export function classifyWeatherMood(code, isDay) {
    if (code === null || code === undefined || !Number.isFinite(Number(code)))
        return 'fog';
    const c = Number(code);
    if (c >= 95)
        return 'storm';
    if ((c >= 71 && c <= 77) || c === 85 || c === 86)
        return 'snow';
    if ((c >= 51 && c <= 67) || (c >= 80 && c <= 82))
        return 'rain';
    if (c === 45 || c === 48 || c === 2 || c === 3)
        return 'fog';
    if (c === 0 || c === 1)
        return isDay ? 'sun' : 'night';
    return isDay ? 'fog' : 'night';
}

function allowAmbientAnim() {
    try {
        const st = St.Settings.get();
        if (!st.enable_animations)
            return false;
        if (St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE)
            return false;
    } catch (_e) {}
    return true;
}

/**
 * Cria um St.DrawingArea atmosférico leve que se autolimpa no 'destroy'.
 */
export function createWeatherAmbientStrip(weatherCode, isDay, height = 28) {
    const mood = classifyWeatherMood(weatherCode, isDay);
    let phase = 0;
    let tickId = 0;
    let destroyed = false;

    // Partículas determinísticas (sem alocação por frame)
    const drops = Array.from({length: 14}, (_, i) => ({
        x: (i * 0.073 + 0.04) % 1,
        y: (i * 0.193) % 1,
        len: 6 + (i % 3) * 3,
        speed: 0.045 + (i % 4) * 0.014,
    }));
    const stars = Array.from({length: 12}, (_, i) => ({
        x: (i * 0.089 + 0.03) % 0.96,
        y: 0.18 + ((i * 0.27) % 0.68),
        r: 0.9 + (i % 3) * 0.45,
        offset: i * 0.7,
    }));

    const area = new St.DrawingArea({
        reactive: false,
        can_focus: false,
        x_expand: true,
        height,
    });

    area.connect('repaint', a => {
        const cr = a.get_context();
        try {
            const [w, h] = a.get_surface_size();
            if (w < 8 || h < 4)
                return;

            // Cantos arredondados suaves na faixa atmosférica
            const r = Math.min(10, Math.floor(h / 2));
            cr.save();
            cr.newSubPath();
            cr.arc(w - r, r, r, -Math.PI / 2, 0);
            cr.arc(w - r, h - r, r, 0, Math.PI / 2);
            cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
            cr.arc(r, r, r, Math.PI, 1.5 * Math.PI);
            cr.closePath();
            cr.clip();

            if (mood === 'rain' || mood === 'storm') {
                const bg = new Cairo.LinearGradient(0, 0, w, 0);
                bg.addColorStopRGBA(0, 0.10, 0.30, 0.52, 0.24);
                bg.addColorStopRGBA(1, 0.08, 0.20, 0.38, 0.14);
                cr.setSource(bg);
                cr.rectangle(0, 0, w, h);
                cr.fill();

                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineWidth(1.3);
                cr.setSourceRGBA(0.42, 0.82, 0.98, 0.55);
                for (const d of drops) {
                    const dy = ((d.y + phase * d.speed) % 1) * (h + d.len) - d.len;
                    const dx = d.x * w;
                    cr.moveTo(dx, dy);
                    cr.lineTo(dx - 2.5, dy + d.len);
                    cr.stroke();
                }

                // Clarão sutil ocasional em tempestade (~a cada 5 s)
                if (mood === 'storm' && (phase % 52 === 0 || phase % 52 === 1) && phase > 0) {
                    cr.setSourceRGBA(0.85, 0.92, 1.0, 0.16);
                    cr.rectangle(0, 0, w, h);
                    cr.fill();
                }
            } else if (mood === 'snow') {
                const bg = new Cairo.LinearGradient(0, 0, w, 0);
                bg.addColorStopRGBA(0, 0.65, 0.80, 0.96, 0.16);
                bg.addColorStopRGBA(1, 0.78, 0.88, 1.00, 0.22);
                cr.setSource(bg);
                cr.rectangle(0, 0, w, h);
                cr.fill();

                cr.setSourceRGBA(0.94, 0.97, 1.0, 0.75);
                for (const d of drops) {
                    const dy = ((d.y + phase * d.speed * 0.45) % 1) * h;
                    const dx = (d.x * w + Math.sin(phase * 0.12 + d.len) * 4 + w) % w;
                    cr.arc(dx, dy, 1.3, 0, Math.PI * 2);
                    cr.fill();
                }
            } else if (mood === 'sun') {
                const bg = new Cairo.LinearGradient(0, 0, w, 0);
                bg.addColorStopRGBA(0, 0.98, 0.72, 0.16, 0.08);
                bg.addColorStopRGBA(1, 0.99, 0.62, 0.12, 0.24);
                cr.setSource(bg);
                cr.rectangle(0, 0, w, h);
                cr.fill();

                const pulse = 0.85 + 0.15 * Math.sin(phase * 0.12);
                const sun = new Cairo.RadialGradient(w * 0.86, h * 0.45, 2, w * 0.86, h * 0.45, h * 1.45 * pulse);
                sun.addColorStopRGBA(0, 1.0, 0.90, 0.45, 0.42);
                sun.addColorStopRGBA(0.5, 0.99, 0.72, 0.20, 0.16);
                sun.addColorStopRGBA(1, 0.99, 0.72, 0.20, 0.0);
                cr.setSource(sun);
                cr.rectangle(0, 0, w, h);
                cr.fill();
            } else if (mood === 'night') {
                const bg = new Cairo.LinearGradient(0, 0, w, 0);
                bg.addColorStopRGBA(0, 0.10, 0.14, 0.32, 0.30);
                bg.addColorStopRGBA(1, 0.18, 0.14, 0.38, 0.22);
                cr.setSource(bg);
                cr.rectangle(0, 0, w, h);
                cr.fill();

                for (const s of stars) {
                    const tw = 0.32 + 0.62 * (0.5 + 0.5 * Math.sin(phase * 0.18 + s.offset));
                    cr.setSourceRGBA(0.84, 0.91, 1.0, tw);
                    cr.arc(s.x * w, s.y * h, s.r, 0, Math.PI * 2);
                    cr.fill();
                }
            } else {
                // Névoa / nublado suave
                const drift = Math.sin(phase * 0.08) * 18;
                const fog = new Cairo.LinearGradient(drift, 0, w + drift, 0);
                fog.addColorStopRGBA(0, 0.72, 0.80, 0.90, 0.08);
                fog.addColorStopRGBA(0.5, 0.78, 0.85, 0.94, 0.20);
                fog.addColorStopRGBA(1, 0.72, 0.80, 0.90, 0.08);
                cr.setSource(fog);
                cr.rectangle(0, 0, w, h);
                cr.fill();
            }

            cr.restore();
        } finally {
            cr.$dispose();
        }
    });

    const stopTimer = () => {
        if (tickId) {
            GLib.source_remove(tickId);
            tickId = 0;
        }
    };

    const syncTimer = () => {
        if (destroyed || !area.mapped || !allowAmbientAnim()) {
            stopTimer();
            return;
        }
        if (!tickId) {
            tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 100, () => {
                if (destroyed || !area.mapped) {
                    tickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                if (!Main.overview.visible && !Main.sessionMode.isLocked) {
                    phase += 1;
                    area.queue_repaint();
                }
                return GLib.SOURCE_CONTINUE;
            });
        }
    };

    area.connect('notify::mapped', syncTimer);
    syncTimer();

    area.connect('destroy', () => {
        destroyed = true;
        stopTimer();
    });

    return area;
}
