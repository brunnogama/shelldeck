// Applet Pílula de Contexto + Smart Window Pill (canto superior esquerdo da Topbar):
// - Mostra o contexto/perfil ativo (Pessoal / Estudo / Trabalho) sincronizado com as Pastas de Contexto
// - Mostra ícone + título inteligente da janela em foco (com privacidade em compartilhamento de tela)
// - Scroll sobre a pílula ajusta a opacidade da janela ativa (35%..100%)
// - Clique abre ações rápidas: trocar contexto, Fixar no topo, Edge Stash, Snap Esq/Dir, Opacidade, Focus Dim e Fechar
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {readAppFolders} from './appFoldersStore.js';
import {activateFolderContext} from './appFoldersUi.js';
import {snapWindowHalf} from './dockInteractive.js';
import {PROFILES, getProfileMeta, getWorkspaceProfile, setWorkspaceProfile} from './profilesStore.js';

const TITLE_SUFFIX_RE = /\s+[-—–|·]\s+(Visual Studio Code|Code|Mozilla Firefox|Firefox|Google Chrome|Chrome|Chromium|Brave|Vivaldi|Zen Browser|Microsoft Edge|Nautilus|Arquivos|Files|GNOME Terminal|Ptyxis|Alacritty|Kitty)$/i;

function cleanWindowLabel(appName, rawTitle, isSharing) {
    const app = (appName || '').trim();
    if (isSharing || !rawTitle)
        return app;
    let t = rawTitle.trim().replace(TITLE_SUFFIX_RE, '').trim();
    if (!t || t.toLowerCase() === app.toLowerCase())
        return app;
    // Para VS Code: "arquivo - projeto" → mostra só o projeto se houver 2+ partes
    if (/code/i.test(app) && t.includes(' - ')) {
        const parts = t.split(' - ').map(s => s.trim()).filter(Boolean);
        if (parts.length >= 2)
            t = parts[parts.length - 1];
    }
    const shortT = t.length > 24 ? `${t.slice(0, 23)}…` : t;
    if (!app)
        return shortT;
    const shortApp = app.length > 14 ? `${app.slice(0, 13)}…` : app;
    return `${shortApp} · ${shortT}`;
}

export const WindowPillApplet = GObject.registerClass(
class WindowPillApplet extends Applet {
    _init(ctx) {
        super._init('windowpill', 'Contexto e Janela Ativa');
        this.defaultBox = 'left';
        this.defaultIndex = 2;
        this._settings = ctx.settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._appSys = Shell.AppSystem.get_default();
        this._trackedWin = null;
        this._winTitleSigId = 0;
        this._customOpacities = new Map(); // Meta.Window -> {pct, unmanId}
        this._lastScrollMs = 0;
        this._destroyed = false;

        // Conteúdo na barra superior
        this._pillBox = new St.BoxLayout({
            style_class: 'sd-wpill-bar',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._ctxDot = new St.Widget({
            style_class: 'sd-wpill-ctx-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._ctxLbl = new St.Label({
            text: '',
            style_class: 'sd-wpill-ctx-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._sepLbl = new St.Label({
            text: '·',
            style_class: 'sd-wpill-sep',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._appIconBin = new St.Bin({
            style_class: 'sd-wpill-ico',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._winLbl = new St.Label({
            text: '',
            style_class: 'sd-wpill-win-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._winLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._pillBox.add_child(this._ctxDot);
        this._pillBox.add_child(this._ctxLbl);
        this._pillBox.add_child(this._sepLbl);
        this._pillBox.add_child(this._appIconBin);
        this._pillBox.add_child(this._winLbl);
        this._iconBox.add_child(this._pillBox);

        // Scroll na pílula ajusta opacidade da janela em foco
        this.connect('scroll-event', (_a, ev) => this._onScrollOpacity(ev));

        // Sinais de foco, workspace e perfil
        global.display.connectObject('notify::focus-window', () => this._syncFocus(), this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this._syncContext(), this);
        this._settings.connectObject('changed::workspace-profiles', () => this._syncContext(), this);
        const qs = Main.panel?.statusArea?.quickSettings;
        qs?._remoteAccess?.connectObject?.('notify::visible', () => this._updateWinText(this._trackedWin), this);
        qs?._screenRecording?.connectObject?.('notify::visible', () => this._updateWinText(this._trackedWin), this);
        this.menu.connectObject('open-state-changed', (_m, open) => {
            if (open)
                this._rebuildMenu();
        }, this);

        this._syncContext();
        this._syncFocus();
    }

    _isScreenSharing() {
        const qs = Main.panel?.statusArea?.quickSettings;
        return Boolean(
            global._shelldeck?.screenShareGuard?._isSharingNow?.() ||
            qs?._remoteAccess?.visible ||
            qs?._screenRecording?.visible
        );
    }

    _syncContext() {
        if (this._destroyed)
            return;
        const profId = getWorkspaceProfile(this._settings);
        const meta = getProfileMeta(profId);
        this._ctxDot.set_style(`background-color: ${meta.color}; box-shadow: 0 0 6px ${meta.color};`);
        this._ctxLbl.text = meta.label;
    }

    _untrackWin() {
        if (this._trackedWin && this._winTitleSigId) {
            try { this._trackedWin.disconnect(this._winTitleSigId); } catch (_e) {}
        }
        this._trackedWin = null;
        this._winTitleSigId = 0;
    }

    _syncFocus() {
        if (this._destroyed)
            return;
        this._untrackWin();
        const win = global.display.focus_window;
        if (!win || win.is_skip_taskbar() || win.get_window_type?.() === Meta.WindowType.DESKTOP) {
            this._sepLbl.visible = false;
            this._appIconBin.visible = false;
            this._appIconBin.set_child(null);
            this._winLbl.visible = false;
            return;
        }
        this._trackedWin = win;
        try {
            this._winTitleSigId = win.connect('notify::title', () => this._updateWinText(win));
        } catch (_e) {
            this._winTitleSigId = 0;
        }

        const app = this._tracker?.get_window_app?.(win);
        if (app) {
            const tex = app.create_icon_texture(15);
            this._appIconBin.set_child(tex);
            this._appIconBin.visible = true;
        } else {
            this._appIconBin.set_child(null);
            this._appIconBin.visible = false;
        }
        this._updateWinText(win);
    }

    _updateWinText(win) {
        if (this._destroyed || !win)
            return;
        const app = this._tracker?.get_window_app?.(win);
        const label = cleanWindowLabel(app?.get_name?.() || '', win.get_title?.() || '', this._isScreenSharing());
        if (label) {
            const opPct = this._customOpacities.get(win)?.pct ?? 100;
            this._sepLbl.visible = true;
            this._winLbl.text = opPct < 100 ? `${label} (${opPct}%)` : label;
            this._winLbl.visible = true;
        } else {
            this._sepLbl.visible = false;
            this._winLbl.visible = false;
        }
    }

    _getWinOpacityPct(win) {
        try {
            const actor = win?.get_compositor_private?.();
            if (!actor)
                return 100;
            return Math.max(35, Math.min(100, Math.round((actor.opacity / 255) * 100)));
        } catch (_e) {
            return 100;
        }
    }

    _setWinOpacityPct(win, pct) {
        try {
            const actor = win?.get_compositor_private?.();
            if (!actor)
                return null;
            const clamped = Math.max(35, Math.min(100, Math.round(pct)));
            actor.opacity = Math.round((clamped / 100) * 255);
            if (clamped >= 100) {
                const rec = this._customOpacities.get(win);
                if (rec?.unmanId) {
                    try { win.disconnect(rec.unmanId); } catch (_e) {}
                }
                this._customOpacities.delete(win);
            } else {
                const existing = this._customOpacities.get(win);
                if (existing) {
                    existing.pct = clamped;
                } else {
                    let unmanId = 0;
                    try {
                        unmanId = win.connect('unmanaged', () => {
                            this._customOpacities.delete(win);
                        });
                    } catch (_e) {}
                    this._customOpacities.set(win, {pct: clamped, unmanId});
                }
            }
            if (win === this._trackedWin)
                this._updateWinText(win);
            return clamped;
        } catch (_e) {
            return null;
        }
    }

    _onScrollOpacity(ev) {
        const win = global.display.focus_window;
        if (!win || win.is_skip_taskbar())
            return Clutter.EVENT_PROPAGATE;
        const dir = ev.get_scroll_direction();
        let step = 0;
        if (dir === Clutter.ScrollDirection.UP)
            step = 5;
        else if (dir === Clutter.ScrollDirection.DOWN)
            step = -5;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = ev.get_scroll_delta();
            if (Math.abs(dy) > 0.15)
                step = dy < 0 ? 5 : -5;
        }
        if (!step)
            return Clutter.EVENT_PROPAGATE;
        const now = Date.now();
        if (now - this._lastScrollMs < 60)
            return Clutter.EVENT_STOP;
        this._lastScrollMs = now;

        const cur = this._getWinOpacityPct(win);
        const next = this._setWinOpacityPct(win, cur + step);
        if (next !== null) {
            global._shelldeck?.livePill?.flash?.(
                'preferences-desktop-display-symbolic',
                `Opacidade: ${next}%`,
                (this._tracker?.get_window_app?.(win)?.get_name?.() || 'Janela'),
                '#64d2ff',
                2
            );
        }
        return Clutter.EVENT_STOP;
    }

    _rebuildMenu() {
        this._content.destroy_all_children();

        // ── 1. Seção Contexto Ativo (unificada: 1 única linha, sem duplicar pastas com mesmo perfil) ──
        const ctxSec = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-wpill-menu-sec'});
        ctxSec.add_child(new St.Label({text: 'Perfil · Tarefas, Notas e Apps', style_class: 'sd-wpill-menu-hdr'}));

        const activeProf = getWorkspaceProfile(this._settings);
        const folders = readAppFolders(this._settings);
        const folderByProfile = new Map();
        const extraFolders = [];
        for (const f of folders) {
            if (f.profile && !folderByProfile.has(f.profile))
                folderByProfile.set(f.profile, f);
            else
                extraFolders.push(f);
        }

        const profRow = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
        for (const p of PROFILES) {
            const active = p.id === activeProf;
            const linkedFolder = folderByProfile.get(p.id) ?? null;
            const b = new St.Button({
                style_class: `sd-wpill-chip${active ? ' active' : ''}`,
                x_expand: true,
                style: active ? `border-color: ${p.color};` : '',
            });
            const row = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, style: 'spacing: 5px;'});
            row.add_child(new St.Widget({
                style_class: 'sd-wpill-ctx-dot',
                y_align: Clutter.ActorAlign.CENTER,
                style: `background-color: ${p.color};`,
            }));
            row.add_child(new St.Label({text: p.label, y_align: Clutter.ActorAlign.CENTER}));
            b.set_child(row);
            b.connect('clicked', () => {
                this.menu.close(false);
                if (linkedFolder) {
                    activateFolderContext(this._settings, linkedFolder, this._appSys, {mode: 'bring'});
                } else {
                    setWorkspaceProfile(this._settings, p.id);
                    global._shelldeck?.livePill?.flash?.(
                        'starred-symbolic',
                        `Perfil: ${p.label}`,
                        'Tarefas e Notas atualizados',
                        p.color,
                        3
                    );
                }
            });
            profRow.add_child(b);
        }
        ctxSec.add_child(profRow);

        // Pastas extras (sem perfil ou pastas secundárias de um mesmo perfil), em linhas de até 3
        if (extraFolders.length > 0) {
            ctxSec.add_child(new St.Label({text: 'Outras pastas da Dock', style_class: 'sd-wpill-menu-hdr'}));
            for (let i = 0; i < extraFolders.length; i += 3) {
                const fRow = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
                for (const f of extraFolders.slice(i, i + 3)) {
                    const fb = new St.Button({
                        style_class: 'sd-wpill-chip',
                        label: f.name,
                        x_expand: true,
                    });
                    fb.connect('clicked', () => {
                        this.menu.close(false);
                        activateFolderContext(this._settings, f, this._appSys, {mode: 'bring'});
                    });
                    fRow.add_child(fb);
                }
                ctxSec.add_child(fRow);
            }
        }
        this._content.add_child(ctxSec);

        // ── 2. Ações da Janela em Foco ──
        const win = global.display.focus_window;
        if (!win || win.is_skip_taskbar() || win.get_window_type?.() === Meta.WindowType.DESKTOP)
            return;

        const app = this._tracker?.get_window_app?.(win);
        const winSec = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-wpill-menu-sec'});
        const rawWinName = this._isScreenSharing()
            ? (app?.get_name?.() || 'Janela')
            : ((app?.get_name?.() || win.get_title?.() || 'Janela').slice(0, 26));
        winSec.add_child(new St.Label({text: `Janela ativa · ${rawWinName}`, style_class: 'sd-wpill-menu-hdr'}));

        const mkBtn = (iconName, label, cb, danger = false) => {
            const b = new St.Button({
                style_class: `sd-wpill-act-btn${danger ? ' danger' : ''}`,
                x_expand: true,
            });
            const r = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER, style: 'spacing: 5px;'});
            r.add_child(new St.Icon({icon_name: iconName, icon_size: 13}));
            r.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            b.set_child(r);
            b.connect('clicked', () => {
                this.menu.close(false);
                cb();
            });
            return b;
        };

        const r1 = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
        r1.add_child(mkBtn('view-pin-symbolic', 'Fixar no topo', () =>
            global._shelldeck?.windowPinPip?.toggleWindowPin?.(win)));
        r1.add_child(mkBtn('go-last-symbolic', 'Guardar na borda', () =>
            global._shelldeck?.edgeStash?.stashWindow?.(win)));
        winSec.add_child(r1);

        const r2 = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
        r2.add_child(mkBtn('object-flip-horizontal-symbolic', 'Metade esq.', () =>
            snapWindowHalf(win, 'left')));
        r2.add_child(mkBtn('go-next-symbolic', 'Metade dir.', () =>
            snapWindowHalf(win, 'right')));
        winSec.add_child(r2);

        // Transparência rápida da janela ativa
        const curOp = this._getWinOpacityPct(win);
        winSec.add_child(new St.Label({text: 'Opacidade (ou role na pílula)', style_class: 'sd-wpill-menu-hdr'}));
        const opRow = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
        for (const pct of [100, 85, 70, 50]) {
            const ob = new St.Button({
                style_class: `sd-wpill-chip${Math.abs(curOp - pct) <= 4 ? ' active' : ''}`,
                label: `${pct}%`,
                x_expand: true,
            });
            ob.connect('clicked', () => {
                this._setWinOpacityPct(win, pct);
                this.menu.close(false);
            });
            opRow.add_child(ob);
        }
        winSec.add_child(opRow);

        // Escurecer fundo (Focus Dim) + Fechar janela
        const dimOn = this._settings.get_boolean('ws-dim-inactive');
        const r3 = new St.BoxLayout({style_class: 'sd-wpill-btn-row'});
        r3.add_child(mkBtn('display-brightness-symbolic', dimOn ? 'Fundo escuro: ON' : 'Escurecer fundo', () =>
            this._settings.set_boolean('ws-dim-inactive', !dimOn)));
        r3.add_child(mkBtn('window-close-symbolic', 'Fechar janela', () => {
            if (win.get_compositor_private?.())
                win.delete(global.get_current_time());
        }, true));
        winSec.add_child(r3);

        this._content.add_child(winSec);
    }

    destroy() {
        this._destroyed = true;
        this._untrackWin();
        // Restaura opacidade de todas as janelas modificadas por este applet
        for (const [win, rec] of [...this._customOpacities.entries()]) {
            if (rec?.unmanId) {
                try { win.disconnect(rec.unmanId); } catch (_e) {}
            }
            try {
                const actor = win?.get_compositor_private?.();
                if (actor)
                    actor.opacity = 255;
            } catch (_e) {}
        }
        this._customOpacities.clear();
        const qs = Main.panel?.statusArea?.quickSettings;
        try { qs?._remoteAccess?.disconnectObject?.(this); } catch (_e) {}
        try { qs?._screenRecording?.disconnectObject?.(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this.menu?.disconnectObject(this); } catch (_e) {}
        super.destroy();
    }
});
