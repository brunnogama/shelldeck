// Motor em runtime do Estúdio de Wallpapers (GNOME Shell):
// - Papel por horário e luz do dia (Amanhecer / Dia / Entardecer / Noite) com crossfade suave
// - Atualização automática de fontes online (Bing, Wallhaven, NASA APOD, Picsum)
// - Sincronização contínua com Tela de Bloqueio / GDM quando o wallpaper muda
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    applyWallpaperPath,
    fetchOnlineWallpaper,
    generateProceduralWallpaper,
    getCurrentWallpaperPath,
    getDaySlotForHour,
    isPreviewLocked,
    resolveDaySlotPath,
    syncWallpaperTargets,
    undoLastWallpaper,
} from './wallpaperCore.js';

const DAY_CHECK_INTERVAL_SEC = 300; // 5 min
const ONLINE_CHECK_INTERVAL_SEC = 1800; // 30 min

export class WallpaperEngine {
    constructor(settings) {
        this._settings = settings;
        this._bgSettings = null;
        this._sigs = [];
        this._bgSigs = [];
        this._dayTimerId = 0;
        this._onlineTimerId = 0;
        this._initIdleId = 0;
        this._syncDebounceId = 0;
        this._fadeOverlay = null;
        this._cancellable = new Gio.Cancellable();
        this._destroyed = false;
        this._lastDaySlot = '';
        this._onlineBusy = false;
    }

    enable() {
        try {
            this._bgSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        } catch (_e) {
            this._bgSettings = null;
        }

        const watchKeys = [
            'wallpaper-day-enabled',
            'wallpaper-day-dawn',
            'wallpaper-day-day',
            'wallpaper-day-dusk',
            'wallpaper-day-night',
            'wallpaper-online-auto',
            'wallpaper-online-source',
            'wallpaper-online-interval-hours',
            'wallpaper-sync-lock',
            'wallpaper-lock-blur',
            'wallpaper-lock-dim',
            'wallpaper-sync-gdm',
        ];
        for (const k of watchKeys) {
            this._sigs.push(this._settings.connect(`changed::${k}`, () => {
                if (k.startsWith('wallpaper-day-'))
                    this._checkDayWallpaper(false, true);
                else if (k.startsWith('wallpaper-online-'))
                    this._checkOnlineAuto();
                else if (k.startsWith('wallpaper-sync-') || k.startsWith('wallpaper-lock-'))
                    this._syncCurrent();
            }));
        }

        if (this._bgSettings) {
            const onBgChanged = () => this._syncCurrent();
            this._bgSigs.push(this._bgSettings.connect('changed::picture-uri', onBgChanged));
            this._bgSigs.push(this._bgSettings.connect('changed::picture-uri-dark', onBgChanged));
        }

        // Checagem periódica do ciclo do dia
        this._dayTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, DAY_CHECK_INTERVAL_SEC, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._checkDayWallpaper(true);
            return GLib.SOURCE_CONTINUE;
        });

        // Checagem periódica de fontes online
        this._onlineTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, ONLINE_CHECK_INTERVAL_SEC, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._checkOnlineAuto();
            return GLib.SOURCE_CONTINUE;
        });

        // Avaliação inicial sem bloquear startup
        this._initIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._initIdleId = 0;
            if (!this._destroyed) {
                this._checkDayWallpaper(false);
                this._checkOnlineAuto();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    onUnlocked() {
        if (!this._destroyed)
            this._checkDayWallpaper(true);
    }

    _syncCurrent() {
        if (this._destroyed || isPreviewLocked())
            return;
        if (this._syncDebounceId) {
            GLib.source_remove(this._syncDebounceId);
            this._syncDebounceId = 0;
        }
        this._syncDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._syncDebounceId = 0;
            if (this._destroyed || isPreviewLocked())
                return GLib.SOURCE_REMOVE;
            const cur = getCurrentWallpaperPath();
            if (cur)
                syncWallpaperTargets(this._settings, cur).catch(() => {});
            return GLib.SOURCE_REMOVE;
        });
    }

    _runSubtleCrossfade(onMidpoint = null) {
        try {
            const iface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            if (!iface.get_boolean('enable-animations')) {
                onMidpoint?.();
                return;
            }
            if (this._fadeOverlay) {
                const pending = this._pendingFadeMidpoint;
                this._pendingFadeMidpoint = null;
                try { pending?.(); } catch (_e) {}
                this._fadeOverlay.destroy();
                this._fadeOverlay = null;
            }
            const mon = Main.layoutManager.primaryMonitor;
            if (!mon) {
                onMidpoint?.();
                return;
            }
            const veil = new St.Widget({
                x: mon.x,
                y: mon.y,
                width: mon.width,
                height: mon.height,
                opacity: 0,
                style: 'background-color: rgba(0, 0, 0, 0.52);',
                reactive: false,
            });
            Main.layoutManager._backgroundGroup?.add_child(veil);
            this._fadeOverlay = veil;
            this._pendingFadeMidpoint = onMidpoint;
            veil.ease({
                opacity: 255,
                duration: 150,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    const cb = this._pendingFadeMidpoint;
                    this._pendingFadeMidpoint = null;
                    try { cb?.(); } catch (_e) {}
                    if (this._destroyed || this._fadeOverlay !== veil)
                        return;
                    veil.ease({
                        opacity: 0,
                        duration: 680,
                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        onComplete: () => {
                            if (this._fadeOverlay === veil)
                                this._fadeOverlay = null;
                            try { veil.destroy(); } catch (_e) {}
                        },
                    });
                },
            });
        } catch (_e) {
            try { onMidpoint?.(); } catch (_e2) {}
        }
    }

    _checkDayWallpaper(withFade = true, force = false) {
        if (this._destroyed || !this._settings.get_boolean('wallpaper-day-enabled'))
            return;
        const now = new Date();
        const hourFloat = now.getHours() + now.getMinutes() / 60;
        const slot = getDaySlotForHour(hourFloat);
        // Só troca quando muda de período do dia (ou quando o usuário altera os slots nas prefs),
        // preservando escolhas manuais, online, procedurais e Desfazer dentro do mesmo período.
        if (!force && this._lastDaySlot === slot)
            return;

        this._lastDaySlot = slot;
        const target = resolveDaySlotPath(this._settings, slot);
        if (!target)
            return;

        const cur = getCurrentWallpaperPath();
        if (cur === target)
            return;

        const doApply = () => applyWallpaperPath(this._settings, target, {
            recordHistory: true,
            syncTargets: true,
            source: `day:${slot}`,
        });
        if (withFade)
            this._runSubtleCrossfade(doApply);
        else
            doApply();
    }

    async _checkOnlineAuto() {
        if (this._destroyed || this._onlineBusy || !this._settings.get_boolean('wallpaper-online-auto'))
            return;
        const intervalH = Math.max(1, this._settings.get_int('wallpaper-online-interval-hours'));
        const lastTs = Number(this._settings.get_string('wallpaper-online-last-ts') || '0') || 0;
        if (Date.now() - lastTs < intervalH * 3600_000)
            return;
        await this.fetchOnlineNow(false);
    }

    async fetchOnlineNow(notify = true) {
        if (this._destroyed || this._onlineBusy)
            return null;
        this._onlineBusy = true;
        try {
            const source = this._settings.get_string('wallpaper-online-source') || 'bing';
            const ultrawide = this._settings.get_boolean('wallpaper-online-ultrawide');
            const maxCacheMb = this._settings.get_int('wallpaper-online-cache-mb');
            const res = await fetchOnlineWallpaper(source, {
                ultrawide,
                maxCacheMb,
                settings: this._settings,
                cancellable: this._cancellable,
            });
            if (this._destroyed)
                return null;
            this._runSubtleCrossfade(() => {
                applyWallpaperPath(this._settings, res.path, {
                    recordHistory: true,
                    syncTargets: true,
                    source: `online:${source}`,
                });
            });
            this._settings.set_string('wallpaper-online-last-ts', String(Date.now()));
            if (notify)
                Main.notify('ShellDeck · Wallpaper Online', res.title || 'Novo papel de parede aplicado');
            return res;
        } catch (e) {
            if (notify && !this._destroyed)
                Main.notify('ShellDeck · Wallpaper Online', `Não foi possível baixar: ${e.message}`);
            return null;
        } finally {
            this._onlineBusy = false;
        }
    }

    applyProceduralNow(notify = true) {
        if (this._destroyed)
            return null;
        try {
            const preset = this._settings.get_string('wallpaper-procedural-preset') || 'mesh';
            const resolution = this._settings.get_string('wallpaper-procedural-resolution') || '2560x1440';
            const path = generateProceduralWallpaper(preset, {resolution, settings: this._settings});
            this._runSubtleCrossfade(() => {
                applyWallpaperPath(this._settings, path, {
                    recordHistory: true,
                    syncTargets: true,
                    source: `procedural:${preset}`,
                });
            });
            if (notify)
                Main.notify('ShellDeck · Wallpaper Procedural', `Preset "${preset}" gerado e aplicado`);
            return path;
        } catch (e) {
            if (notify)
                Main.notify('ShellDeck · Wallpaper Procedural', `Erro ao gerar: ${e.message}`);
            return null;
        }
    }

    undoWallpaper(notify = true) {
        if (this._destroyed)
            return false;
        const res = undoLastWallpaper(this._settings);
        if (res.ok) {
            this._runSubtleCrossfade();
            if (notify)
                Main.notify('ShellDeck · Wallpaper', 'Papel de parede anterior restaurado');
        } else if (notify) {
            Main.notify('ShellDeck · Wallpaper', res.reason || 'Sem histórico para desfazer');
        }
        return res.ok;
    }

    destroy() {
        this._destroyed = true;
        try { this._cancellable?.cancel(); } catch (_e) {}
        if (this._initIdleId) {
            GLib.source_remove(this._initIdleId);
            this._initIdleId = 0;
        }
        if (this._syncDebounceId) {
            GLib.source_remove(this._syncDebounceId);
            this._syncDebounceId = 0;
        }
        if (this._dayTimerId) {
            GLib.source_remove(this._dayTimerId);
            this._dayTimerId = 0;
        }
        if (this._onlineTimerId) {
            GLib.source_remove(this._onlineTimerId);
            this._onlineTimerId = 0;
        }
        for (const id of this._sigs) {
            try { this._settings.disconnect(id); } catch (_e) {}
        }
        this._sigs = [];
        if (this._bgSettings) {
            for (const id of this._bgSigs) {
                try { this._bgSettings.disconnect(id); } catch (_e) {}
            }
        }
        this._bgSigs = [];
        if (this._fadeOverlay) {
            try { this._fadeOverlay.destroy(); } catch (_e) {}
            this._fadeOverlay = null;
        }
    }
}
