// Relógio com Efeito de Profundidade (iOS / Xiaomi HyperOS) na Tela de Bloqueio (Super+L / unlock-dialog).
// Monta o relógio gigante + camada PNG recortada do primeiro plano diretamente sobre o fundo do UnlockDialog,
// mantendo a imagem nítida no relógio e desfocando suavemente quando você desliza/digita para colocar a senha.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {drawDepthClock, getCustomClockPlacement, getDepthMaskInfo, resolveCurrentWallpaperPath} from './depthClockCore.js';

export class LockScreenClockController {
    constructor(settings, extDir) {
        this._settings = settings;
        this._extDir = extDir;
        this._destroyed = false;

        this._dialog = null;
        this._container = null;
        this._clockCanvas = null;
        this._fgActor = null;
        this._adjId = 0;
        this._tickId = 0;
        this._waitId = 0;
        this._origBlur = null;
        this._placement = {cx: 0.5, topY: 0.075, scale: 1.0};
        this._gen = 0;
    }

    mount() {
        if (this._destroyed || !this._settings?.get_boolean('desktop-clock-lockscreen'))
            return;
        this.unmount();

        const tryAttach = (tries = 0) => {
            if (this._destroyed || Main.sessionMode.currentMode !== 'unlock-dialog')
                return;
            const dialog = Main.screenShield?._dialog;
            if (!dialog || !dialog._backgroundGroup) {
                if (tries < 25) {
                    this._waitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                        this._waitId = 0;
                        tryAttach(tries + 1);
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return;
            }
            this._attachToDialog(dialog);
        };
        tryAttach(0);
    }

    _attachToDialog(dialog) {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;
        this._dialog = dialog;

        // Salva os parâmetros originais do blur do fundo da tela de bloqueio
        this._origBlur = [];
        try {
            for (const widget of dialog._backgroundGroup) {
                const fx = widget.get_effect?.('blur');
                if (fx)
                    this._origBlur.push({fx, radius: fx.radius, brightness: fx.brightness});
            }
        } catch (_e) {}

        const container = new St.Widget({
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: false,
            layout_manager: new Clutter.FixedLayout(),
        });
        container.set_pivot_point(0.5, 0.35);

        const clockCanvas = new St.DrawingArea({
            x: 0,
            y: 0,
            width: mon.width,
            height: mon.height,
            reactive: false,
        });
        clockCanvas.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                drawDepthClock(cr, w, h, {
                    stretchPct: this._settings.get_int('desktop-clock-depth-stretch'),
                    placement: this._placement,
                    lockScreen: true,
                    subtitle: '',
                });
            } finally {
                cr.$dispose();
            }
        });
        container.add_child(clockCanvas);

        const fgActor = new St.Widget({
            x: 0,
            y: 0,
            width: mon.width,
            height: mon.height,
            reactive: false,
            visible: false,
            content_gravity: Clutter.ContentGravity.RESIZE_FILL,
        });
        container.add_child(fgActor);

        // Insere logo acima do fundo do UnlockDialog e abaixo da caixa de senha / notificações
        try {
            dialog.insert_child_above(container, dialog._backgroundGroup);
        } catch (_e) {
            dialog.add_child(container);
        }

        this._container = container;
        this._clockCanvas = clockCanvas;
        this._fgActor = fgActor;

        // Esconde o relógio padrão pequeno do GNOME enquanto o nosso estiver visível
        if (dialog._clock)
            dialog._clock.opacity = 0;

        const syncProgress = () => {
            if (!this._container || !this._dialog) return;
            const p = Math.max(0, Math.min(1, this._dialog._adjustment?.value ?? 0));
            const alpha = Math.max(0, 1 - p * 1.5);
            this._container.opacity = Math.round(255 * alpha);
            this._container.visible = alpha > 0.01;
            const sc = 1.0 - p * 0.06;
            this._container.set_scale(sc, sc);

            // Nitidez total do wallpaper na tela do relógio -> blur suave ao abrir a senha!
            for (const entry of this._origBlur ?? []) {
                try {
                    entry.fx.radius = entry.radius * p;
                    entry.fx.brightness = 0.96 - (0.96 - entry.brightness) * p;
                } catch (_e) {}
            }
        };

        if (dialog._adjustment) {
            this._adjId = dialog._adjustment.connect('notify::value', syncProgress);
        }
        syncProgress();

        // Lê apenas do cache pronto (nunca dispara Python ou API externa com a tela bloqueada!)
        const gen = ++this._gen;
        const wallPath = resolveCurrentWallpaperPath();
        getDepthMaskInfo(this._extDir, this._settings, mon.width, mon.height, false, {cacheOnly: true})
            .then(({content, placement}) => {
                if (this._destroyed || gen !== this._gen || !this._fgActor)
                    return;
                const custom = getCustomClockPlacement(this._settings, wallPath);
                this._placement = custom ?? placement ?? {cx: 0.5, topY: 0.075, scale: 1.0};
                this._clockCanvas?.queue_repaint();
                if (content) {
                    this._fgActor.content = content;
                    this._fgActor.visible = true;
                }
            })
            .catch(() => {});

        const scheduleMinuteTick = () => {
            if (this._destroyed || !this._clockCanvas) return;
            const now = GLib.DateTime.new_now_local();
            const delaySec = Math.max(1, 60 - (now ? now.get_second() : 0));
            this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, delaySec, () => {
                this._tickId = 0;
                if (this._destroyed || !this._clockCanvas)
                    return GLib.SOURCE_REMOVE;
                this._clockCanvas.queue_repaint();
                scheduleMinuteTick();
                return GLib.SOURCE_REMOVE;
            });
        };
        scheduleMinuteTick();
    }

    unmount() {
        this._gen++;
        if (this._waitId) { GLib.source_remove(this._waitId); this._waitId = 0; }
        if (this._tickId) { GLib.source_remove(this._tickId); this._tickId = 0; }
        if (this._adjId && this._dialog?._adjustment) {
            try { this._dialog._adjustment.disconnect(this._adjId); } catch (_e) {}
            this._adjId = 0;
        }
        if (this._dialog) {
            try {
                if (this._dialog._clock)
                    this._dialog._clock.opacity = 255;
            } catch (_e) {}
            for (const entry of this._origBlur ?? []) {
                try {
                    entry.fx.radius = entry.radius;
                    entry.fx.brightness = entry.brightness;
                } catch (_e) {}
            }
            try { this._dialog._updateBackgroundEffects?.(); } catch (_e) {}
        }
        this._origBlur = null;
        this._dialog = null;
        if (this._container) {
            try { this._container.destroy(); } catch (_e) {}
            this._container = null;
            this._clockCanvas = null;
            this._fgActor = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this.unmount();
    }
}
