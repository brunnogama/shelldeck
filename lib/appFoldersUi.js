// UI em vidro fosco para Pastas de Apps / Pastas de Contexto na Dock (ShellDeck).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    FOLDER_COLORS,
    deleteAppFolder,
    hexToRgb,
    removeAppFromFolder,
    updateAppFolder,
} from './appFoldersStore.js';
import {
    PROFILES,
    getProfileMeta,
    getWorkspaceProfile,
    setWorkspaceProfile,
} from './profilesStore.js';

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * Cria o squircle em vidro fosco estilo iOS/iPadOS com mini-grade 2×2 dos 4 primeiros apps.
 */
export function buildFolderSquircle(folder, appSys, size, {isActiveContext = false, notifCount = 0} = {}) {
    const wrap = new St.Widget({
        layout_manager: new Clutter.BinLayout(),
        style_class: 'sd-dock-sys-wrap sd-app-folder-wrap',
        width: size,
        height: size,
    });
    wrap.set_pivot_point(0.5, 0.85);

    const [ar, ag, ab] = hexToRgb(folder.color);
    const bg = new St.DrawingArea({
        width: size,
        height: size,
        reactive: false,
    });
    bg.connect('repaint', area => {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const pad = 1.5;
            const bw = Math.max(8, w - pad * 2);
            const bh = Math.max(8, h - pad * 2);
            const r = Math.max(9, bw * 0.27);

            // Fundo translúcido com leve gradiente de vidro
            roundedRect(cr, pad, pad, bw, bh, r);
            const grad = new Cairo.LinearGradient(0, pad, 0, pad + bh);
            grad.addColorStopRGBA(0, ar * 0.28 + 0.14, ag * 0.28 + 0.15, ab * 0.28 + 0.18, isActiveContext ? 0.56 : 0.42);
            grad.addColorStopRGBA(1, ar * 0.12 + 0.06, ag * 0.12 + 0.07, ab * 0.12 + 0.10, isActiveContext ? 0.68 : 0.56);
            cr.setSource(grad);
            cr.fillPreserve();

            // Brilho especular superior
            const sheen = new Cairo.LinearGradient(0, pad, 0, pad + bh * 0.45);
            sheen.addColorStopRGBA(0, 1, 1, 1, isActiveContext ? 0.24 : 0.16);
            sheen.addColorStopRGBA(1, 1, 1, 1, 0.0);
            cr.setSource(sheen);
            cr.fillPreserve();

            // Borda com acento da pasta (mais viva quando é o contexto ativo)
            cr.setSourceRGBA(
                isActiveContext ? ar : (ar * 0.65 + 0.35),
                isActiveContext ? ag : (ag * 0.65 + 0.35),
                isActiveContext ? ab : (ab * 0.65 + 0.35),
                isActiveContext ? 0.92 : 0.44
            );
            cr.setLineWidth(isActiveContext ? 1.8 : 1.1);
            cr.stroke();
        } finally {
            cr.$dispose();
        }
    });
    wrap.add_child(bg);

    const validApps = (folder.apps ?? [])
        .map(id => appSys.lookup_app(id))
        .filter(Boolean);

    if (validApps.length > 0) {
        const padPx = Math.max(4, Math.round(size * 0.13));
        const gapPx = Math.max(2, Math.round(size * 0.06));
        const miniSz = Math.max(10, Math.floor((size - padPx * 2 - gapPx) / 2));

        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            style: `spacing: ${gapPx}px;`,
        });

        for (let r = 0; r < 2; r++) {
            const row = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                style: `spacing: ${gapPx}px;`,
            });
            for (let c = 0; c < 2; c++) {
                const app = validApps[r * 2 + c];
                if (app) {
                    const tex = app.create_icon_texture(miniSz);
                    tex.set_size(miniSz, miniSz);
                    row.add_child(tex);
                } else {
                    row.add_child(new St.Widget({width: miniSz, height: miniSz}));
                }
            }
            grid.add_child(row);
        }
        wrap.add_child(grid);
    } else {
        const emptyIcon = new St.Icon({
            icon_name: 'folder-symbolic',
            icon_size: Math.max(16, Math.round(size * 0.46)),
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            style: `color: ${folder.color};`,
        });
        wrap.add_child(emptyIcon);
    }

    const notifBadge = new St.Label({
        text: notifCount > 99 ? '99+' : (notifCount > 0 ? String(notifCount) : ''),
        style_class: 'sd-dock-badge',
        visible: notifCount > 0,
        x_expand: true,
        y_expand: true,
        x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.START,
        translation_x: 4,
        translation_y: -3,
    });
    wrap.add_child(notifBadge);
    wrap._notifBadge = notifBadge;

    return wrap;
}

let _lastIsolatedWins = [];

export function hasIsolatedWindows() {
    _lastIsolatedWins = _lastIsolatedWins.filter(w => {
        try {
            return w && w.get_compositor_private?.() && w.minimized;
        } catch (_e) {
            return false;
        }
    });
    return _lastIsolatedWins.length > 0;
}

export function clearIsolatedWindows() {
    _lastIsolatedWins = [];
}

export function restoreIsolatedWindows() {
    const wins = _lastIsolatedWins.splice(0);
    let restored = 0;
    for (const w of wins) {
        try {
            if (w && w.get_compositor_private?.() && w.minimized) {
                w.unminimize();
                restored++;
            }
        } catch (_e) {}
    }
    if (restored > 0) {
        global._shelldeck?.livePill?.flash?.(
            'view-restore-symbolic',
            'Isolamento desfeito',
            `${restored} janela${restored > 1 ? 's' : ''} restaurada${restored > 1 ? 's' : ''}`,
            '#64d2ff',
            3
        );
    }
    return restored;
}

/**
 * Ativa o contexto da pasta: troca perfil de Tarefas/Notas (se vinculado),
 * notifica via Live Pill e foca/isola/abre os apps do grupo.
 */
export function activateFolderContext(settings, folder, appSys, {mode = 'bring'} = {}) {
    if (!folder)
        return;

    // 1. Vincula o perfil ativo de Tarefas & Notas no workspace atual (mesmo usando 1 área só)
    let profileLabel = '';
    if (folder.profile) {
        setWorkspaceProfile(settings, folder.profile);
        profileLabel = getProfileMeta(folder.profile).label;
    }

    const appIds = new Set(folder.apps ?? []);
    const apps = (folder.apps ?? []).map(id => appSys.lookup_app(id)).filter(Boolean);
    const activeWs = global.workspace_manager.get_active_workspace();

    const wsGroupWins = [];
    const otherWsGroupWins = [];
    for (const app of apps) {
        for (const w of app.get_windows()) {
            if (w.is_skip_taskbar())
                continue;
            if (!activeWs || w.get_workspace() === activeWs || w.is_on_all_workspaces())
                wsGroupWins.push(w);
            else
                otherWsGroupWins.push(w);
        }
    }
    const groupWins = wsGroupWins.length > 0 ? wsGroupWins : otherWsGroupWins;

    if (mode === 'isolate' && (wsGroupWins.length > 0 || otherWsGroupWins.length === 0)) {
        // Minimiza apenas janelas NORMAIS de apps conhecidos fora da pasta na área atual
        // (não minimiza a área atual se o grupo só tiver janelas em outra área)
        const tracker = Shell.WindowTracker.get_default();
        const allWsWins = activeWs?.list_windows?.() ?? [];
        const existingSet = new Set(_lastIsolatedWins);
        for (const w of allWsWins) {
            if (w.is_skip_taskbar() || w.minimized)
                continue;
            if (w.get_window_type?.() !== Meta.WindowType.NORMAL)
                continue;
            const winApp = tracker?.get_window_app?.(w);
            if (!winApp)
                continue;
            const winAppId = winApp.get_id?.() ?? '';
            if (!appIds.has(winAppId)) {
                try {
                    w.minimize();
                    if (!existingSet.has(w)) {
                        existingSet.add(w);
                        _lastIsolatedWins.push(w);
                    }
                } catch (_e) {}
            }
        }
    }

    let skippedLaunch = 0;
    if (mode === 'launch-all') {
        let launched = 0;
        for (const app of apps) {
            const running = app.get_windows().some(w => !w.is_skip_taskbar());
            if (!running) {
                if (launched < 6) {
                    try {
                        app.activate();
                        launched++;
                    } catch (_e) {}
                } else {
                    skippedLaunch++;
                }
            }
        }
        for (const w of groupWins) {
            try {
                if (w.minimized) w.unminimize();
                w.raise();
            } catch (_e) {}
        }
        if (wsGroupWins.length)
            Main.activateWindow(wsGroupWins[0]);
        else if (groupWins.length)
            Main.activateWindow(groupWins[0]);
    } else {
        // 'bring' ou 'isolate'
        if (groupWins.length > 0) {
            groupWins.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
            for (let i = groupWins.length - 1; i >= 0; i--) {
                const w = groupWins[i];
                try {
                    if (w.minimized) w.unminimize();
                    w.raise();
                } catch (_e) {}
            }
            Main.activateWindow(groupWins[0]);
        } else if (apps.length > 0) {
            try { apps[0].activate(); } catch (_e) {}
        }
    }

    // Feedback sutil na Live Pill
    const metaText = mode === 'isolate'
        ? (profileLabel ? `Perfil ${profileLabel} · Outros minimizados` : 'Outros apps minimizados')
        : mode === 'launch-all'
            ? (skippedLaunch > 0
                ? `Limite de 6 apps simultâneos (${skippedLaunch} não aberto${skippedLaunch > 1 ? 's' : ''})`
                : (profileLabel ? `Perfil ${profileLabel} · Abrindo grupo` : 'Abrindo apps do grupo'))
            : (profileLabel ? `Perfil ${profileLabel} ativado` : `${apps.length} apps no grupo`);

    global._shelldeck?.livePill?.flash?.(
        'folder-symbolic',
        `Contexto: ${folder.name}`,
        metaText,
        folder.color || '#64d2ff',
        3
    );
}

/**
 * Constrói o conteúdo do Popover em vidro fosco de uma Pasta de Apps / Contexto.
 */
export function buildFolderPopoverContent({
    settings,
    folder,
    appSys,
    tracker,
    onClose,
    onBounce,
    onReopen,
}) {
    const root = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'sd-app-folder-pop',
    });

    let editMode = false;
    const activeProfile = getWorkspaceProfile(settings);
    const profMeta = folder.profile ? getProfileMeta(folder.profile) : null;
    const isCtxActive = Boolean(folder.profile && folder.profile === activeProfile);

    // ── Cabeçalho ──
    const hdr = new St.BoxLayout({
        style_class: 'sd-app-folder-hdr',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const colorDot = new St.Widget({
        style_class: 'sd-app-folder-dot',
        y_align: Clutter.ActorAlign.CENTER,
        style: `background-color: ${folder.color};`,
    });
    const titleLbl = new St.Label({
        text: folder.name,
        style_class: 'sd-dock-pop-title',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    hdr.add_child(colorDot);
    hdr.add_child(titleLbl);

    if (profMeta) {
        const profPill = new St.Button({
            style_class: `sd-app-folder-prof-pill${isCtxActive ? ' sd-app-folder-prof-active' : ''}`,
            label: isCtxActive ? `● ${profMeta.label}` : profMeta.label,
            y_align: Clutter.ActorAlign.CENTER,
            style: isCtxActive
                ? `border-color: ${folder.color}; color: #ffffff;`
                : `border-color: rgba(255,255,255,0.16);`,
        });
        profPill.connect('clicked', () => {
            onClose?.();
            activateFolderContext(settings, folder, appSys, {mode: 'bring'});
        });
        hdr.add_child(profPill);
    }

    const editBtn = new St.Button({
        style_class: 'sd-app-folder-icon-btn',
        child: new St.Icon({icon_name: 'document-edit-symbolic', icon_size: 14}),
        y_align: Clutter.ActorAlign.CENTER,
    });
    hdr.add_child(editBtn);
    root.add_child(hdr);

    // ── Painel de edição inline (oculto por padrão) ──
    const editBox = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'sd-app-folder-edit-box',
        visible: false,
    });

    const nameEntry = new St.Entry({
        text: folder.name,
        hint_text: 'Nome da pasta…',
        style_class: 'sd-app-folder-entry',
        can_focus: true,
    });
    editBox.add_child(nameEntry);

    // Cores
    const colorRow = new St.BoxLayout({style_class: 'sd-app-folder-swatches'});
    let chosenColor = folder.color;
    const swatchBtns = [];
    for (const c of FOLDER_COLORS) {
        const sw = new St.Button({
            style_class: `sd-app-folder-swatch${c.hex.toLowerCase() === chosenColor.toLowerCase() ? ' active' : ''}`,
            style: `background-color: ${c.hex};`,
        });
        sw.connect('clicked', () => {
            chosenColor = c.hex;
            for (const b of swatchBtns)
                b.remove_style_class_name('active');
            sw.add_style_class_name('active');
            colorDot.set_style(`background-color: ${chosenColor};`);
        });
        swatchBtns.push(sw);
        colorRow.add_child(sw);
    }
    editBox.add_child(colorRow);

    // Vínculo de perfil
    const profRow = new St.BoxLayout({style_class: 'sd-app-folder-prof-row'});
    let chosenProfile = folder.profile || '';
    const profBtns = [];
    const profOpts = [{id: '', label: 'Sem perfil'}, ...PROFILES.map(p => ({id: p.id, label: p.label}))];
    for (const opt of profOpts) {
        const pb = new St.Button({
            label: opt.label,
            style_class: `sd-app-folder-chip${chosenProfile === opt.id ? ' active' : ''}`,
        });
        pb.connect('clicked', () => {
            chosenProfile = opt.id;
            for (const b of profBtns)
                b.remove_style_class_name('active');
            pb.add_style_class_name('active');
        });
        profBtns.push(pb);
        profRow.add_child(pb);
    }
    editBox.add_child(profRow);

    // Salvar / Excluir
    const editActions = new St.BoxLayout({style_class: 'sd-app-folder-edit-actions'});
    const saveBtn = new St.Button({
        label: 'Salvar',
        style_class: 'sd-app-folder-save-btn',
        x_expand: true,
    });
    saveBtn.connect('clicked', () => {
        const newName = (nameEntry.get_text() || '').trim() || folder.name;
        const updated = updateAppFolder(settings, folder.id, {
            name: newName,
            color: chosenColor,
            profile: chosenProfile,
        });
        if (updated && onReopen)
            onReopen(updated);
        else
            onClose?.();
    });
    const delBtn = new St.Button({
        label: 'Excluir pasta',
        style_class: 'sd-app-folder-del-btn',
    });
    delBtn.connect('clicked', () => {
        deleteAppFolder(settings, folder.id);
        onClose?.();
    });
    editActions.add_child(saveBtn);
    editActions.add_child(delBtn);
    editBox.add_child(editActions);
    root.add_child(editBox);

    // ── Faixa de ações rápidas de contexto ──
    const validApps = (folder.apps ?? []).map(id => ({id, app: appSys.lookup_app(id)})).filter(x => x.app);

    if (validApps.length > 0) {
        const actRow = new St.BoxLayout({style_class: 'sd-app-folder-actions'});
        const mkAct = (iconName, label, cb) => {
            const btn = new St.Button({
                style_class: 'sd-app-folder-act-btn',
                x_expand: true,
            });
            const b = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 5px;',
            });
            b.add_child(new St.Icon({icon_name: iconName, icon_size: 13}));
            b.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            btn.set_child(b);
            btn.connect('clicked', () => {
                onClose?.();
                cb();
            });
            return btn;
        };

        actRow.add_child(mkAct('media-playback-start-symbolic', folder.profile ? 'Ativar' : 'Focar', () =>
            activateFolderContext(settings, folder, appSys, {mode: 'bring'})));
        actRow.add_child(mkAct('view-fullscreen-symbolic', 'Isolar', () =>
            activateFolderContext(settings, folder, appSys, {mode: 'isolate'})));
        actRow.add_child(mkAct('window-new-symbolic', 'Abrir todos', () =>
            activateFolderContext(settings, folder, appSys, {mode: 'launch-all'})));
        root.add_child(actRow);
    }

    if (hasIsolatedWindows()) {
        const restoreBtn = new St.Button({
            style_class: 'sd-app-folder-act-btn',
            x_expand: true,
        });
        const rb = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 5px;',
        });
        rb.add_child(new St.Icon({icon_name: 'view-restore-symbolic', icon_size: 13}));
        rb.add_child(new St.Label({text: 'Desfazer isolamento (restaurar janelas)', y_align: Clutter.ActorAlign.CENTER}));
        restoreBtn.set_child(rb);
        restoreBtn.connect('clicked', () => {
            onClose?.();
            restoreIsolatedWindows();
        });
        root.add_child(restoreBtn);
    }

    // ── Grade 3×N de aplicativos ──
    const gridBox = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'sd-app-folder-grid',
    });

    const removeBadges = [];

    if (validApps.length === 0) {
        const empty = new St.Label({
            text: 'Pasta vazia.\nArraste um app sobre este ícone ou use\nclique direito num app → Mover para pasta.',
            style_class: 'sd-app-folder-empty',
        });
        empty.clutter_text.line_wrap = true;
        gridBox.add_child(empty);
    } else {
        const COLS = 3;
        const focusedApp = tracker?.focus_app ?? null;
        for (let i = 0; i < validApps.length; i += COLS) {
            const row = new St.BoxLayout({style_class: 'sd-app-folder-row'});
            for (let j = 0; j < COLS; j++) {
                const entry = validApps[i + j];
                if (!entry) {
                    row.add_child(new St.Widget({style_class: 'sd-app-folder-tile-spacer', x_expand: true}));
                    continue;
                }
                const {id, app} = entry;
                const wins = app.get_windows().filter(w => !w.is_skip_taskbar());
                const isRunning = wins.length > 0;
                const isFocused = app === focusedApp && isRunning;

                const tileWrap = new St.Widget({
                    layout_manager: new Clutter.BinLayout(),
                    x_expand: true,
                });

                const tile = new St.Button({
                    style_class: `sd-app-folder-tile${isFocused ? ' sd-app-folder-tile-focused' : ''}`,
                    x_expand: true,
                });
                const col = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    x_align: Clutter.ActorAlign.CENTER,
                    style: 'spacing: 5px;',
                });
                const ico = app.create_icon_texture(40);
                ico.x_align = Clutter.ActorAlign.CENTER;
                col.add_child(ico);

                const lbl = new St.Label({
                    text: app.get_name(),
                    style_class: 'sd-app-folder-tile-lbl',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                col.add_child(lbl);

                const dots = new St.BoxLayout({
                    x_align: Clutter.ActorAlign.CENTER,
                    style_class: 'sd-dock-dots',
                });
                const nDots = Math.min(wins.length, 3);
                for (let d = 0; d < nDots; d++) {
                    dots.add_child(new St.Widget({
                        style_class: `sd-dock-dot${isFocused ? ' sd-dock-dot-active' : ''}`,
                    }));
                }
                if (!isRunning)
                    dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
                col.add_child(dots);

                tile.set_child(col);

                tile.connect('button-press-event', (_a, ev) => {
                    const b = ev.get_button();
                    if (b === 2) {
                        onClose?.();
                        if (folder.profile)
                            setWorkspaceProfile(settings, folder.profile);
                        onBounce?.(id);
                        app.open_new_window(-1);
                        return Clutter.EVENT_STOP;
                    }
                    if (b === 3) {
                        removeAppFromFolder(settings, folder.id, id);
                        const nextFolder = {...folder, apps: folder.apps.filter(x => x !== id)};
                        if (onReopen)
                            onReopen(nextFolder);
                        else
                            onClose?.();
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });

                tile.connect('clicked', () => {
                    onClose?.();
                    if (folder.profile)
                        setWorkspaceProfile(settings, folder.profile);
                    if (wins.length === 0) {
                        onBounce?.(id);
                        app.activate();
                    } else if (wins.length === 1) {
                        const w = wins[0];
                        if (w.minimized) w.unminimize();
                        Main.activateWindow(w);
                    } else {
                        const focused = global.display.focus_window;
                        const idx = wins.indexOf(focused);
                        const next = wins[(idx + 1) % wins.length];
                        if (next.minimized) next.unminimize();
                        Main.activateWindow(next);
                    }
                });

                const rmBtn = new St.Button({
                    style_class: 'sd-app-folder-rm-badge',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
                    x_expand: true,
                    y_expand: true,
                    x_align: Clutter.ActorAlign.END,
                    y_align: Clutter.ActorAlign.START,
                    visible: false,
                });
                rmBtn.connect('clicked', () => {
                    removeAppFromFolder(settings, folder.id, id);
                    const nextFolder = {...folder, apps: folder.apps.filter(x => x !== id)};
                    if (onReopen)
                        onReopen(nextFolder);
                    else
                        onClose?.();
                });
                removeBadges.push(rmBtn);

                tileWrap.add_child(tile);
                tileWrap.add_child(rmBtn);
                row.add_child(tileWrap);
            }
            gridBox.add_child(row);
        }
    }
    root.add_child(gridBox);

    let focusIdleId = 0;
    root.connect('destroy', () => {
        if (focusIdleId) {
            GLib.source_remove(focusIdleId);
            focusIdleId = 0;
        }
    });

    editBtn.connect('clicked', () => {
        editMode = !editMode;
        editBox.visible = editMode;
        for (const b of removeBadges)
            b.visible = editMode;
        if (editMode) {
            editBtn.add_style_class_name('active');
            if (focusIdleId)
                GLib.source_remove(focusIdleId);
            focusIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                focusIdleId = 0;
                try {
                    if (nameEntry.get_stage())
                        nameEntry.grab_key_focus();
                } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            });
        } else {
            editBtn.remove_style_class_name('active');
        }
    });

    return root;
}
