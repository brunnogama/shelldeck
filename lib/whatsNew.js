// Janela Automática "Novidades da Atualização" ("What's New" — ShellDeck)
// Compara a versão em changelog.json com a chave `whats-new-last-version` em GSettings.
// Sempre que o computador atualizar para uma versão mais nova, exibe automaticamente uma janela
// em vidro fosco (RoundedBlur + Liquid Glass) com tudo que entrou de novo e o que foi corrigido
// desde a última versão vista naquela máquina.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const DEC = new TextDecoder();

export function compareSemver(a, b) {
    const pa = String(a ?? '').replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
    const pb = String(b ?? '').replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (va !== vb)
            return va > vb ? 1 : -1;
    }
    return 0;
}

export function selectNewReleases(changelog, lastSeenVersion) {
    const releases = Array.isArray(changelog?.releases) ? changelog.releases : [];
    const current = String(changelog?.current || releases[0]?.version || '').trim();
    if (!current || !releases.length)
        return {current: '', items: []};
    if (lastSeenVersion && compareSemver(current, lastSeenVersion) <= 0)
        return {current, items: []};
    if (!lastSeenVersion)
        return {current, items: releases};
    const newer = releases.filter(r => r?.version && compareSemver(r.version, lastSeenVersion) > 0);
    return {current, items: newer.length ? newer : [releases[0]]};
}

export class WhatsNewController {
    constructor(settings, extDir, openPreferences = null) {
        this._settings = settings;
        this._extDir = extDir;
        this._openPreferences = openPreferences;
        this._destroyed = false;
        this._locked = false;

        this._delayId = 0;
        this._canc = null;
        this._pendingData = null; // {current, items}
        this._wrap = null;
        this._blur = null;
        this._capId = 0;
        this._shownCurrent = '';
    }

    enable() {
        Main.overview.connectObject(
            'hidden', () => this._flushPending(),
            this
        );
        if (!this._settings.get_boolean('whats-new-enabled'))
            return;

        // Aguarda 3 segundos após o login/enable para não competir com animações iniciais
        this._delayId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 3, () => {
            this._delayId = 0;
            if (!this._destroyed)
                this._checkAndShow(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this.close(false);
        else
            this._flushPending();
    }

    showManual() {
        if (this._destroyed || this._locked)
            return;
        this._checkAndShow(true);
    }

    _checkAndShow(forceShow = false) {
        if (this._destroyed || !this._extDir)
            return;
        if (!forceShow && !this._settings.get_boolean('whats-new-enabled'))
            return;

        const file = this._extDir.get_child('changelog.json');
        try { this._canc?.cancel(); } catch (_e) {}
        const canc = new Gio.Cancellable();
        this._canc = canc;

        file.load_contents_async(canc, (f, res) => {
            if (this._destroyed || this._canc !== canc)
                return;
            let data;
            try {
                const [, bytes] = f.load_contents_finish(res);
                data = JSON.parse(DEC.decode(bytes));
            } catch (_e) {
                return;
            }
            const lastSeen = forceShow ? '' : (this._settings.get_string('whats-new-last-version') || '');
            const {current, items} = selectNewReleases(data, lastSeen);
            if (!current || !items.length)
                return;

            if (this._locked || Main.sessionMode.isLocked || Main.overview.visible) {
                this._pendingData = {current, items};
                return;
            }
            this._openWindow(current, items);
        });
    }

    _flushPending() {
        if (this._destroyed || this._locked || Main.sessionMode.isLocked || Main.overview.visible)
            return;
        if (!this._pendingData)
            return;
        const {current, items} = this._pendingData;
        this._pendingData = null;
        this._openWindow(current, items);
    }

    _markSeen(version) {
        if (!version || this._destroyed)
            return;
        try {
            if (this._settings.get_string('whats-new-last-version') !== version)
                this._settings.set_string('whats-new-last-version', version);
        } catch (_e) {}
    }

    _openWindow(current, items) {
        if (this._destroyed)
            return;
        this.close(false);
        this._shownCurrent = current;

        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-whatsnew-card',
            reactive: true,
            track_hover: true,
        });

        // Cabeçalho
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-whatsnew-hdr'});
        hdr.add_child(new St.Icon({
            icon_name: 'starred-symbolic',
            icon_size: 18,
            style_class: 'sd-whatsnew-ico',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const titleBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        titleBox.add_child(new St.Label({
            text: 'Novidades do ShellDeck',
            style_class: 'sd-whatsnew-title',
        }));
        titleBox.add_child(new St.Label({
            text: items.length > 1
                ? `Atualizado para v${current} · ${items.length} versões incluídas`
                : `Atualizado para v${current}`,
            style_class: 'sd-whatsnew-sub',
        }));
        hdr.add_child(titleBox);

        const verPill = new St.Label({
            text: `v${current}`,
            style_class: 'sd-whatsnew-ver-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(verPill);

        const closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fechar novidades',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this.close(true));
        hdr.add_child(closeBtn);
        wrap.add_child(hdr);

        // Lista rolável de versões
        const scroll = new St.ScrollView({
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'sd-whatsnew-scroll',
        });
        const list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-whatsnew-list',
        });

        for (const rel of items) {
            const sec = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style_class: 'sd-whatsnew-sec',
            });
            const secHdr = new St.BoxLayout({x_expand: true, style_class: 'sd-whatsnew-sec-hdr'});
            secHdr.add_child(new St.Label({
                text: `v${rel.version}${rel.title ? ` — ${rel.title}` : ''}`,
                style_class: 'sd-whatsnew-sec-title',
                x_expand: true,
            }));
            if (rel.date) {
                secHdr.add_child(new St.Label({
                    text: rel.date,
                    style_class: 'sd-whatsnew-sec-date',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            sec.add_child(secHdr);

            const addBullet = (text, kind) => {
                const row = new St.BoxLayout({x_expand: true, style_class: 'sd-whatsnew-item'});
                row.add_child(new St.Label({
                    text: kind === 'added' ? '✦' : '✓',
                    style_class: kind === 'added' ? 'sd-whatsnew-dot-add' : 'sd-whatsnew-dot-fix',
                    y_align: Clutter.ActorAlign.START,
                }));
                const lbl = new St.Label({
                    text,
                    style_class: 'sd-whatsnew-item-txt',
                    x_expand: true,
                });
                lbl.clutter_text.line_wrap = true;
                lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                row.add_child(lbl);
                sec.add_child(row);
            };

            for (const a of rel.added ?? [])
                addBullet(a, 'added');
            for (const fx of rel.fixed ?? [])
                addBullet(fx, 'fixed');

            list.add_child(sec);
        }
        scroll.set_child(list);
        wrap.add_child(scroll);

        // Rodapé
        const foot = new St.BoxLayout({x_expand: true, style_class: 'sd-whatsnew-foot'});
        if (this._openPreferences) {
            const prefsBtn = new St.Button({
                label: 'Abrir Preferências',
                style_class: 'button sd-galaxy-pill',
                can_focus: true,
            });
            prefsBtn.connect('clicked', () => {
                this.close(true);
                try { this._openPreferences(); } catch (_e) {}
            });
            foot.add_child(prefsBtn);
        }
        foot.add_child(new St.Widget({x_expand: true}));
        const okBtn = new St.Button({
            label: 'Entendi',
            style_class: 'button sd-galaxy-pill sd-galaxy-pill-on',
            can_focus: true,
        });
        okBtn.connect('clicked', () => this.close(true));
        foot.add_child(okBtn);
        wrap.add_child(foot);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;

        const mon = Main.layoutManager.primaryMonitor;
        const w = Math.min(540, Math.max(360, (mon?.width ?? 1280) - 80));
        const maxH = Math.min(560, Math.max(300, (mon?.height ?? 800) - 140));
        wrap.width = w;
        const [, natH] = wrap.get_preferred_height(w);
        const h = Math.min(maxH, Math.max(240, Math.round(natH)));
        wrap.height = h;
        const x = mon ? Math.round(mon.x + (mon.width - w) / 2) : 240;
        const y = mon ? Math.round(mon.y + (mon.height - h) / 2) : 160;
        wrap.set_position(x, y);

        try {
            this._blur = new RoundedBlur(wrap, 22, {blurRadius: 30, brightness: 0.88});
            this._blur.layout(x, y, w, h);
        } catch (_e) {
            this._blur = null;
        }

        // Fecha com Esc apenas quando o ponteiro ou foco de teclado estiver na janela (não rouba Esc de outros apps)
        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._wrap)
                return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                const kf = global.stage.get_key_focus?.();
                const hasFocus = Boolean(kf && this._wrap.contains(kf));
                if (this._wrap.hover || hasFocus) {
                    this.close(true);
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });

        wrap.set_pivot_point(0.5, 0.5);
        wrap.set({opacity: 0, scale_x: 0.94, scale_y: 0.94});
        wrap.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            onStopped: () => {
                try {
                    wrap.set_pivot_point(0, 0);
                    wrap.set({opacity: 255, scale_x: 1, scale_y: 1});
                } catch (_e) {}
            },
        });
    }

    close(markSeen = false) {
        if (markSeen && this._shownCurrent)
            this._markSeen(this._shownCurrent);
        this._shownCurrent = '';
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._wrap) {
            try { this._wrap.remove_all_transitions(); } catch (_e) {}
            try { Main.layoutManager.removeChrome(this._wrap); } catch (_e) {}
            try { this._wrap.destroy(); } catch (_e) {}
            this._wrap = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this._pendingData = null;
        if (this._delayId) {
            GLib.source_remove(this._delayId);
            this._delayId = 0;
        }
        try { this._canc?.cancel(); } catch (_e) {}
        this._canc = null;
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        this.close(false);
        this._settings = null;
        this._extDir = null;
    }
}
