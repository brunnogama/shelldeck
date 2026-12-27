// Applet Downloads: acompanha a pasta Downloads (arquivos em andamento e os mais recentes).
// Reconhece os parciais do Firefox (.part), Chrome/Edge/Brave (.crdownload) e Safari-like (.download).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {attachFileDrag} from './fileDrag.js';

const PARTIAL = /\.(part|crdownload|download|opdownload|aria2)$/i;
const MAX_ITEMS = 14;

function browserTag(name) {
    if (/\.part$/i.test(name))
        return {label: 'Firefox', color: '#ff9f0a'};
    if (/\.crdownload$/i.test(name))
        return {label: 'Chrome / Edge', color: '#64d2ff'};
    if (/\.opdownload$/i.test(name))
        return {label: 'Opera', color: '#ff6961'};
    return {label: 'Download', color: '#bf5af2'};
}

function fmtSize(b) {
    if (b >= 1073741824)
        return `${(b / 1073741824).toFixed(1)} GB`;
    if (b >= 1048576)
        return `${(b / 1048576).toFixed(1)} MB`;
    if (b >= 1024)
        return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
}

function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60)
        return 'agora';
    if (s < 3600)
        return `há ${Math.floor(s / 60)} min`;
    if (s < 86400)
        return `há ${Math.floor(s / 3600)} h`;
    return `há ${Math.floor(s / 86400)} d`;
}

export const DownloadsApplet = GObject.registerClass(
class DownloadsApplet extends Applet {
    _init(ctx) {
        super._init('downloads', 'Downloads');
        this._settings = ctx.settings;
        this._items = [];
        this._sizes = new Map();   // arquivo parcial -> {size, t}
        this._dlStart = new Map(); // arquivo parcial -> {t0, prog}
        this._knownMtimes = new Map(); // nome -> último mtime visto (detecta novos e substituídos)
        this._flewFor = new Set(); // arquivos cuja animação de voo já disparou ao iniciar
        this._partials = new Set();
        this._unseen = 0;
        this._justDone = false;
        this._justDoneTimer = 0;
        this._animPhase = 0;
        this._animId = 0;
        this._activeBars = [];
        this._destroyed = false;

        this._dir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ??
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);

        // Pílula estilizada na barra com anel animado Cairo e velocidade ao vivo
        this._pill = new St.BoxLayout({style_class: 'sd-dl-pill', reactive: false});
        const iconStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: 20, height: 20,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._ring = new St.DrawingArea({width: 20, height: 20, reactive: false, visible: false});
        this._ring.connect('repaint', a => this._drawBarRing(a));
        this._icon = new St.Icon({
            icon_name: 'folder-download-symbolic',
            icon_size: 14,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._badge = new St.Widget({
            style_class: 'sd-sp-dot-on',
            reactive: false,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        iconStack.add_child(this._ring);
        iconStack.add_child(this._icon);
        iconStack.add_child(this._badge);

        this._speedLbl = new St.Label({
            text: '',
            style_class: 'sd-bar-lbl sd-res-cpu',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
            reactive: false,
        });
        this._pill.add_child(iconStack);
        this._pill.add_child(this._speedLbl);
        this._iconBox.add_child(this._pill);

        this._card = this.addWidget(new MenuCard({iconName: 'document-save-symbolic', title: 'Downloads', detail: ''}));
        this.menu.box.add_style_class_name('meny-dl-menu');
        this.menu.connect('open-state-changed', (_m, open) => {
            if (!open && !this._destroyed)
                this._syncBadge();
        });
        this._settings?.connectObject('changed::dynamic-applets-pill', () => {
            if (!this._destroyed)
                this._syncBadge();
        }, this);
        this._card.addAction('folder-download-symbolic', 'Abrir a pasta Downloads', () => this._openFolder());
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        const scroll = new St.ScrollView({x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true, style_class: 'meny-thin-scroll', style: 'max-height: 400px;'});
        scroll.set_child(this._list);
        this.addWidget(scroll);

        const file = Gio.File.new_for_path(this._dir);
        if (file.query_exists(null)) {
            try {
                this._monitor = file.monitor_directory(Gio.FileMonitorFlags.NONE, null);
                this._monitor.connect('changed', (_m, f, _o, ev) => {
                    const fast = ev === Gio.FileMonitorEvent.CREATED ||
                        (f && PARTIAL.test(f.get_basename() ?? ''));
                    this._scheduleScan(fast);
                });
            } catch (e) {
                console.error(`[meny] downloads: ${e.message}`);
            }
        }
        if (!this._monitor) {
            // sem pasta ou sem monitor de arquivos: confere de tempos em tempos
            this._slowId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
                this._scan();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._scan(true);
    }

    onOpen() {
        this._unseen = 0;
        this._syncBadge();
        this._scan();
    }

    _scheduleScan(fast = false) {
        if (this._scanId)
            return;
        // Se for início de download novo, varre quase instantaneamente mesmo durante _pollId
        if (!fast && this._pollId)
            return;
        this._scanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, fast ? 80 : 350, () => {
            this._scanId = 0;
            this._scan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scan(first = false) {
        if (this._destroyed)
            return;
        if (this._scanning) {
            this._pendingScan = true;
            return;
        }
        if (!this._dir || this._dir === GLib.get_home_dir()) {
            this._card.setDetail('Pasta Downloads não configurada');
            return;
        }
        this._scanning = true;
        this._pendingScan = false;
        const dir = Gio.File.new_for_path(this._dir);
        dir.enumerate_children_async('standard::name,standard::type,standard::size,standard::content-type,standard::icon,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                const finish = () => {
                    this._scanning = false;
                    if (this._pendingScan && !this._destroyed) {
                        this._pendingScan = false;
                        this._scan(false);
                    }
                };
                try {
                    const en = d.enumerate_children_finish(res);
                    const infos = [];
                    const nextBatch = () => {
                        if (this._destroyed) {
                            this._scanning = false;
                            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            return;
                        }
                        en.next_files_async(100, GLib.PRIORITY_DEFAULT, null, (e, r) => {
                            try {
                                const batch = e.next_files_finish(r);
                                if (batch.length) {
                                    infos.push(...batch);
                                    nextBatch();
                                    return;
                                }
                                e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                if (!this._destroyed)
                                    this._apply(infos, first);
                                finish();
                            } catch (_err) {
                                e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                finish();
                            }
                        });
                    };
                    nextBatch();
                } catch (_e) {
                    if (!this._destroyed)
                        this._card.setDetail('Pasta de downloads indisponível');
                    finish();
                }
            });
    }

    _apply(infos, first) {
        const now = Date.now();
        // Ignora subpastas (evita apagar pastas acidentalmente ou disparar animação ao extrair .zip)
        const items = infos.filter(i =>
            i.get_file_type() !== Gio.FileType.DIRECTORY &&
            (!i.get_name().startsWith('.') || PARTIAL.test(i.get_name()))
        ).map(i => {
            const name = i.get_name();
            const partial = PARTIAL.test(name);
            const mtime = i.get_modification_date_time()?.to_unix() * 1000 || now;
            // Limpeza de token aleatório do Firefox aplicada APENAS em arquivos parciais (.part)
            const shown = partial
                ? name.replace(PARTIAL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1').replace(/\.[A-Za-z0-9_-]{8}$/, '')
                : name;
            return {name, partial, size: i.get_size(), mtime, icon: i.get_icon(), shown};
        }).filter(it => !it.partial || now - it.mtime < 15 * 60 * 1000)
            .sort((a, b) => b.mtime - a.mtime).slice(0, MAX_ITEMS);

        // velocidade e progresso estimado dos parciais
        let started = null;
        for (const it of items.filter(x => x.partial)) {
            const prev = this._sizes.get(it.name);
            it.speed = prev && now > prev.t ? Math.max(0, (it.size - prev.size) / ((now - prev.t) / 1000)) : 0;
            this._sizes.set(it.name, {size: it.size, t: now});
            let st = this._dlStart.get(it.name);
            if (!st) {
                st = {t0: now, prog: 0.14};
                this._dlStart.set(it.name, st);
            }
            const elapsedSec = (now - st.t0) / 1000;
            const target = Math.min(0.94, 0.14 + 0.72 * (1 - Math.exp(-it.size / 12_000_000)) + Math.min(0.16, elapsedSec * 0.008));
            st.target = Math.max(st.target ?? 0.14, target);
            it._dlState = st;
            if (!first && !this._partials.has(it.name)) {
                if (!started || it.mtime > started.mtime)
                    started = it;
            }
        }
        const activeClean = new Set(
            items.filter(x => x.partial).map(x => x.shown)
        );
        // ignora arquivos placeholder de 0 B criados pelo Firefox ao iniciar o download
        const filtered = items.filter(it => it.partial || !(it.size === 0 && activeClean.has(it.name)));

        const nowPartials = new Set(filtered.filter(x => x.partial).map(x => x.name));
        // detecta download REALMENTE concluído: tamanho > 0, sem .part correspondente, e novo ou atualizado (0 B -> >0 B ou mtime subiu)
        let landed = null;
        let hadFinishedPartial = false;
        if (!first) {
            for (const it of filtered) {
                if (it.partial || it.size === 0 || activeClean.has(it.name))
                    continue;
                const prev = this._knownMtimes.get(it.name);
                const isNewOrFinished = !prev || prev.size === 0 || it.mtime > prev.mtime + 1500;
                if (isNewOrFinished && now - it.mtime < 15_000) {
                    if (!landed || it.mtime > landed.mtime)
                        landed = it;
                }
            }
            for (const name of this._partials) {
                if (nowPartials.has(name))
                    continue;
                hadFinishedPartial = true;
                const clean = name.replace(PARTIAL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1').replace(/\.[A-Za-z0-9_-]{8}$/, '');
                const done = filtered.find(i => !i.partial && i.size > 0 && (i.name === clean || i.shown === clean)) ?? landed;
                if (done && done.size > 0) {
                    this._unseen++;
                    this._markJustDone();
                    this._notifyDone(done);
                }
                this._sizes.delete(name);
                this._dlStart.delete(name);
                GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                    this._flewFor.delete(clean);
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
        for (const it of filtered) {
            if (!it.partial)
                this._knownMtimes.set(it.name, {mtime: it.mtime, size: it.size});
        }
        this._partials = nowPartials;
        this._items = filtered;
        if (this.menu.isOpen)
            this._render();
        this._syncBadge();
        this._syncPoll();

        // Animação de voo dispara UMA única vez, NO MOMENTO em que o download COMEÇA!
        if (started) {
            this._flewFor.add(started.shown);
            let flyIcon = started.icon;
            try {
                const [ctype] = Gio.content_type_guess(started.shown, null);
                if (ctype)
                    flyIcon = Gio.content_type_get_icon(ctype) ?? flyIcon;
            } catch (_e) {}
            this._playFlyToBar(flyIcon);
        } else if (landed && !hadFinishedPartial && !this._flewFor.has(landed.name)) {
            // Download instantâneo (terminou antes do primeiro scan do .part)
            this._markJustDone();
            this._playFlyToBar(landed.icon);
        }
    }

    _markJustDone() {
        this._justDone = true;
        if (this._justDoneTimer)
            GLib.source_remove(this._justDoneTimer);
        this._justDoneTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            this._justDoneTimer = 0;
            this._justDone = false;
            if (!this._destroyed)
                this._syncBadge();
            return GLib.SOURCE_REMOVE;
        });
        this._syncBadge();
    }

    // Animação "Voo até a Dock/Barra": prefere voar direto até a Stack de Downloads na Dock;
    // só usa a barra superior como fallback se a Dock ou a Stack de Downloads estiver desligada.
    _playFlyToBar(gicon) {
        if (this._destroyed)
            return;
        const now = Date.now();
        if (now - (this._lastFlyAt ?? 0) < 1200)
            return;
        this._lastFlyAt = now;
        if (this._settings?.get_boolean('dock-enabled') &&
            this._settings?.get_boolean('dock-show-downloads') &&
            global._shelldeck?.playDownloadFly?.(gicon))
            return;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            if (this._destroyed || !this.get_stage())
                return GLib.SOURCE_REMOVE;
            const mon = Main.layoutManager.primaryMonitor;
            const [ax, ay] = this.get_transformed_position();
            const [aw, ah] = this.get_transformed_size();
            const endX = Math.round(ax + aw / 2);
            const endY = Math.round(ay + ah / 2);

            let startX = mon ? Math.round(mon.x + mon.width / 2) : endX;
            let startY = mon ? Math.round(mon.y + mon.height * 0.45) : endY + 320;
            const win = global.display.get_focus_window();
            if (win && win.get_monitor() === Main.layoutManager.primaryIndex) {
                const r = win.get_frame_rect();
                startX = Math.round(r.x + r.width / 2);
                startY = Math.round(r.y + r.height * 0.42);
            }

            const orbSize = 58;
            const orb = new St.Bin({
                style_class: 'sd-dock-dl-orb',
                width: orbSize,
                height: orbSize,
                reactive: false,
                child: new St.Icon({
                    gicon: gicon ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
                    icon_size: 32,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
            orb.set_pivot_point(0.5, 0.5);
            orb.set_position(startX - orbSize / 2, startY - orbSize / 2);
            orb.set({opacity: 0, scale_x: 0.35, scale_y: 0.35});
            Main.layoutManager.addTopChrome(orb, {affectsStruts: false, trackFullscreen: false});

            // Fase 1: materializa bem visível no centro da janela (340 ms)
            orb.ease({
                opacity: 255,
                scale_x: 1.15,
                scale_y: 1.15,
                duration: 340,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => {
                    if (this._destroyed || !orb.get_stage()) {
                        orb.destroy();
                        return;
                    }
                    // Fase 2: sobe suavemente até o ícone de Downloads na barra superior (820 ms)
                    orb.ease({
                        x: endX - orbSize / 2,
                        y: endY - orbSize / 2,
                        scale_x: 0.4,
                        scale_y: 0.4,
                        opacity: 210,
                        duration: 820,
                        mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                        onComplete: () => {
                            try { Main.layoutManager.removeChrome(orb); } catch (_e) {}
                            orb.destroy();
                            if (this._destroyed) return;
                            // Fase 3: bounce elástico + onda radial verde-ciano descendo da barra!
                            this._icon.set_pivot_point(0.5, 0.5);
                            this._icon.ease({
                                scale_x: 1.38, scale_y: 1.38, duration: 170,
                                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                                onComplete: () => this._icon?.ease({
                                    scale_x: 1, scale_y: 1, duration: 280,
                                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                                }),
                            });
                            this._playTopBurst(endX, ay + ah);
                        },
                    });
                },
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _playTopBurst(cx, topY) {
        const W = 200, H = 100;
        let t = 0;
        const burst = new St.DrawingArea({width: W, height: H, reactive: false});
        burst.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const bx = w / 2, by = 4;
            const r = 12 + t * 84;
            const a = Math.max(0, 1 - t);
            const g = new Cairo.RadialGradient(bx, by, 3, bx, by, r);
            g.addColorStopRGBA(0, 0.25, 0.90, 0.65, a * 0.65);
            g.addColorStopRGBA(0.55, 0.39, 0.82, 1.0, a * 0.35);
            g.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0);
            cr.setSource(g);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            cr.arc(bx, by, r, 0, Math.PI);
            cr.setSourceRGBA(0.45, 0.92, 1.0, a * 0.85);
            cr.setLineWidth(2.4 * a);
            cr.stroke();
            cr.$dispose();
        });
        Main.layoutManager.addTopChrome(burst, {affectsStruts: false, trackFullscreen: false});
        burst.set_position(Math.round(cx - W / 2), Math.round(topY - 4));
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            t += 0.055;
            if (t >= 1 || this._destroyed) {
                try { Main.layoutManager.removeChrome(burst); } catch (_e) {}
                burst.destroy();
                return GLib.SOURCE_REMOVE;
            }
            burst.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _syncPoll() {
        // enquanto há download em andamento, confere o tamanho a cada segundo
        if (this._partials.size && !this._pollId) {
            this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (!this._partials.size) {
                    this._pollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._scan();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _drawBarRing(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 1.5;
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(1.8);
        cr.stroke();
        const start = this._animPhase * Math.PI * 2 - Math.PI / 2;
        cr.arc(cx, cy, r, start, start + Math.PI * 1.15);
        cr.setSourceRGBA(0.32, 0.56, 1.0, 0.98);
        cr.setLineWidth(2.1);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.stroke();
        cr.$dispose();
    }

    _drawProgressBlock(area, dlState) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = Math.min(12, h / 2);
        const clipRound = () => {
            cr.newSubPath();
            cr.arc(w - r, r, r, -Math.PI / 2, 0);
            cr.arc(w - r, h - r, r, 0, Math.PI / 2);
            cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
            cr.arc(r, r, r, Math.PI, (3 * Math.PI) / 2);
            cr.closePath();
        };

        cr.save();
        clipRound();
        cr.clip();

        // Fundo base escuro translúcido
        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // Preenchimento progressivo em Azul Royal da esquerda para a direita
        const prog = Math.max(0.08, Math.min(1, dlState?.prog ?? 0.25));
        const fillW = w * prog;
        const grad = new Cairo.LinearGradient(0, 0, Math.max(1, fillW), 0);
        grad.addColorStopRGBA(0, 0.10, 0.25, 0.74, 0.78);    // Azul royal profundo (#1940bd)
        grad.addColorStopRGBA(0.62, 0.18, 0.39, 0.94, 0.88); // Azul royal vivo (#2e63f0)
        grad.addColorStopRGBA(1, 0.30, 0.54, 1.0, 0.95);     // Azul royal luminoso (#4d8aff)
        cr.setSource(grad);
        cr.rectangle(0, 0, fillW, h);
        cr.fill();

        // Onda luminosa (shimmer) correndo dentro da área azul royal
        const waveW = Math.max(64, w * 0.38);
        const waveX = (this._animPhase * (fillW + waveW * 2)) - waveW;
        const shimmer = new Cairo.LinearGradient(waveX, 0, waveX + waveW, h * 0.45);
        shimmer.addColorStopRGBA(0, 0.65, 0.82, 1.0, 0);
        shimmer.addColorStopRGBA(0.5, 0.72, 0.88, 1.0, 0.26);
        shimmer.addColorStopRGBA(1, 0.65, 0.82, 1.0, 0);
        cr.save();
        cr.rectangle(0, 0, fillW, h);
        cr.clip();
        cr.setSource(shimmer);
        cr.rectangle(0, 0, fillW, h);
        cr.fill();
        cr.restore();

        // Borda frontal brilhante na ponta do progresso
        if (fillW > 4 && fillW < w - 2) {
            const edge = new Cairo.LinearGradient(fillW - 10, 0, fillW + 2, 0);
            edge.addColorStopRGBA(0, 0.55, 0.78, 1.0, 0);
            edge.addColorStopRGBA(1, 0.75, 0.90, 1.0, 0.72);
            cr.setSource(edge);
            cr.rectangle(fillW - 10, 0, 12, h);
            cr.fill();
        }

        cr.restore();

        // Contorno sutil azul royal no card
        clipRound();
        cr.setSourceRGBA(0.32, 0.56, 1.0, 0.45);
        cr.setLineWidth(1.2);
        cr.stroke();
        cr.$dispose();
    }

    _syncAnim() {
        const active = this._partials.size > 0;
        if (active && !this._animId) {
            this._animId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                if (this._destroyed || !this._partials.size) {
                    this._animId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._animPhase = (this._animPhase + 0.022) % 1;
                for (const st of this._dlStart.values()) {
                    const target = st.target ?? 0.2;
                    st.prog += (target - st.prog) * 0.12;
                }
                this._ring?.queue_repaint();
                if (this.menu.isOpen) {
                    for (const b of this._activeBars) {
                        if (b.get_stage())
                            b.queue_repaint();
                    }
                }
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!active && this._animId) {
            GLib.source_remove(this._animId);
            this._animId = 0;
        }
    }

    _syncBadge() {
        const active = this._partials.size;
        const dynamicPill = this._settings?.get_boolean('dynamic-applets-pill') ?? true;
        const show = dynamicPill
            ? (active > 0 || this._justDone || this.menu.isOpen)
            : (active > 0 || this._items.length > 0);
        this.visible = show;
        if (this.container)
            this.container.visible = show;
        const activeItems = this._items.filter(x => x.partial);
        const totalSpeed = activeItems.reduce((s, x) => s + (x.speed || 0), 0);
        const totalBytes = activeItems.reduce((s, x) => s + (x.size || 0), 0);
        this._ring.visible = active > 0;
        this._badge.visible = active === 0 && (this._unseen > 0 || this._justDone);
        if (active > 0) {
            this._pill.add_style_class_name('sd-bar-pill');
            this._pill.add_style_class_name('sd-dl-active');
            this._speedLbl.visible = true;
            const sizePart = totalBytes > 0 ? fmtSize(totalBytes) : `${active} baixando`;
            this._speedLbl.text = totalSpeed >= 1024
                ? `${sizePart} · ${fmtSize(totalSpeed)}/s`
                : (active > 1 ? `${active} · ${sizePart}` : sizePart);
        } else if (dynamicPill && this._justDone) {
            this._pill.add_style_class_name('sd-bar-pill');
            this._pill.remove_style_class_name('sd-dl-active');
            this._speedLbl.visible = true;
            this._speedLbl.text = 'Concluído';
        } else {
            this._pill.remove_style_class_name('sd-bar-pill');
            this._pill.remove_style_class_name('sd-dl-active');
            this._speedLbl.visible = false;
        }
        this._card.setDetail(active
            ? `${active} em andamento${totalSpeed >= 1024 ? ` · ${fmtSize(totalSpeed)}/s` : ''}`
            : (this._items.length ? `${this._items.length} recentes` : 'Nada por aqui'));
        this._syncAnim();
    }

    _render() {
        this._list.destroy_all_children();
        this._activeBars = [];
        if (!this._items.length) {
            this._list.add_child(new St.Label({text: 'Nenhum download recente.', style_class: 'agenda-empty'}));
            return;
        }
        const actives = this._items.filter(x => x.partial);
        const recents = this._items.filter(x => !x.partial);

        if (actives.length) {
            this._list.add_child(new St.Label({text: 'Baixando agora', style_class: 'agenda-day'}));
            for (const it of actives) {
                const tag = browserTag(it.name);
                const dlState = it._dlState ?? this._dlStart.get(it.name);
                const card = new St.Widget({
                    layout_manager: new Clutter.BinLayout(),
                    style_class: 'sd-dl-block-wrap',
                    x_expand: true,
                });
                const bg = new St.DrawingArea({x_expand: true, y_expand: true});
                bg.connect('repaint', a => this._drawProgressBlock(a, dlState));
                card.add_child(bg);

                const fg = new St.BoxLayout({style_class: 'sd-dl-block-fg', x_expand: true});
                fg.add_child(new St.Icon({gicon: it.icon, icon_size: 24, y_align: Clutter.ActorAlign.CENTER}));
                const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-sp-mail-col'});
                const title = new St.Label({text: it.shown, style_class: 'agenda-title', x_expand: true});
                title.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
                col.add_child(title);
                const meta = new St.Label({
                    text: `${tag.label} · ${fmtSize(it.size)}${it.speed >= 1024 ? ` · ${fmtSize(it.speed)}/s` : ''}`,
                    style_class: 'sd-dl-block-meta',
                });
                col.add_child(meta);
                fg.add_child(col);
                fg.add_child(new St.Label({
                    text: tag.label.split(' ')[0],
                    style: `color: #dcebff; font-size: 0.74em; font-weight: 700;`,
                    y_align: Clutter.ActorAlign.START,
                }));
                card.add_child(fg);

                this._activeBars.push(bg);
                this._list.add_child(card);
            }
        }

        if (recents.length) {
            if (actives.length)
                this._list.add_child(new St.Label({text: 'Recentes', style_class: 'agenda-day'}));
            for (const it of recents) {
                const wrap = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
                const mainBtn = new St.Button({style_class: 'sd-dl-main', can_focus: true, x_expand: true, x_align: Clutter.ActorAlign.FILL});
                const box = new St.BoxLayout({x_expand: true, style_class: 'sd-sp-tile-inner'});
                box.add_child(new St.Icon({gicon: it.icon, icon_size: 24, y_align: Clutter.ActorAlign.CENTER}));
                const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-sp-mail-col'});
                const title = new St.Label({text: it.shown, style_class: 'agenda-title', x_expand: true});
                title.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
                col.add_child(title);
                col.add_child(new St.Label({text: `${fmtSize(it.size)} · ${ago(it.mtime)}`, style_class: 'agenda-when'}));
                box.add_child(col);
                mainBtn.set_child(box);
                mainBtn.connect('clicked', () => {
                    if (mainBtn._sdDragged) {
                        mainBtn._sdDragged = false;
                        return;
                    }
                    this._open(it.name);
                });
                attachFileDrag(mainBtn, {
                    path: GLib.build_filenamev([this._dir, it.name]),
                    name: it.shown,
                    gicon: it.icon,
                    onDragStart: () => this.menu.close(false),
                });
                wrap.add_child(mainBtn);

                const showBtn = new St.Button({
                    style_class: 'button sd-dl-act',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 14}),
                });
                showBtn.connect('clicked', () => this._reveal(it.name));
                wrap.add_child(showBtn);

                const delBtn = new St.Button({
                    style_class: 'button sd-dl-act sd-dl-del',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: 'user-trash-symbolic', icon_size: 14}),
                });
                delBtn.connect('clicked', () => this._trash(it.name));
                wrap.add_child(delBtn);

                this._list.add_child(wrap);
            }
        }
    }

    _trash(name) {
        const f = Gio.File.new_for_path(GLib.build_filenamev([this._dir, name]));
        f.trash_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
            try {
                file.trash_finish(res);
                if (!this._destroyed)
                    this._scan();
            } catch (e) {
                console.error(`[meny] excluir download: ${e.message}`);
            }
        });
    }

    _open(name) {
        this.menu.close(false);
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(GLib.build_filenamev([this._dir, name])).get_uri(),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir download: ${e.message}`);
        }
    }

    _reveal(name) {
        this.menu.close(false);
        const uri = Gio.File.new_for_path(GLib.build_filenamev([this._dir, name])).get_uri();
        Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1',
            'ShowItems', new GLib.Variant('(ass)', [[uri], '']), null, Gio.DBusCallFlags.NONE, 3000, null, null);
    }

    _openFolder() {
        this.menu.close(false);
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(this._dir).get_uri(),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir pasta: ${e.message}`);
        }
    }

    _notifyDone(it) {
        if (!this._settings.get_boolean('downloads-notify'))
            return;
        try {
            if (!this._src) {
                this._src = new MessageTray.Source({title: 'Downloads', iconName: 'folder-download-symbolic'});
                this._src.connect('destroy', () => (this._src = null));
                Main.messageTray.add(this._src);
            }
            const n = new MessageTray.Notification({source: this._src, title: 'Download concluído',
                body: `${it.shown} · ${fmtSize(it.size)}`, iconName: 'folder-download-symbolic'});
            n.connect('activated', () => this._open(it.name));
            n.addAction('Abrir', () => this._open(it.name));
            this._src.addNotification(n);
        } catch (e) {
            console.error(`[meny] aviso de download: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        this._monitor?.cancel();
        if (this._slowId)
            GLib.source_remove(this._slowId);
        this._slowId = 0;
        if (this._scanId)
            GLib.source_remove(this._scanId);
        if (this._pollId)
            GLib.source_remove(this._pollId);
        if (this._animId)
            GLib.source_remove(this._animId);
        if (this._justDoneTimer)
            GLib.source_remove(this._justDoneTimer);
        this._scanId = this._pollId = this._animId = this._justDoneTimer = 0;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._src?.destroy();
        super.destroy();
    }
});
