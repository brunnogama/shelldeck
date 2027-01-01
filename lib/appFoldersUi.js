// UI em vidro fosco para Pastas de Apps / Pastas de Contexto na Dock (ShellDeck).
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    FOLDER_COLORS,
    addAppToFolder,
    deleteAppFolder,
    getWorkspaceIndexForProfile,
    moveAppInFolderToPos,
    removeAppFromFolder,
    updateAppFolder,
} from './appFoldersStore.js';
import {makeSegmentedBar} from './card.js';
import {
    PROFILES,
    getProfileMeta,
    getWorkspaceProfile,
    setWorkspaceProfile,
} from './profilesStore.js';

function getNormalAppWindows(app) {
    const all = app.get_windows().filter(w => w && !w.is_skip_taskbar() && w.get_compositor_private?.());
    const normal = all.filter(w => w.get_window_type?.() === Meta.WindowType.NORMAL);
    const list = normal.length > 0 ? normal : all;
    list.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
    return list;
}

function getFreshCompositorTime(forceRoundtrip = false) {
    if (!forceRoundtrip) {
        const t = global.get_current_time();
        if (t && t !== Clutter.CURRENT_TIME)
            return t;
    }
    try {
        const rt = global.display.get_current_time_roundtrip();
        if (rt && rt !== Clutter.CURRENT_TIME)
            return rt;
    } catch (_e) {}
    return global.get_current_time() || Clutter.CURRENT_TIME;
}

export function activateWindowReliably(w) {
    if (!w || !w.get_compositor_private?.())
        return;
    const focusNow = (forceRoundtrip = false) => {
        if (!w || !w.get_compositor_private?.())
            return;
        const time = getFreshCompositorTime(forceRoundtrip);
        try {
            if (w.minimized)
                w.unminimize();
            const ws = w.get_workspace?.();
            const activeWs = global.workspace_manager.get_active_workspace();
            if (ws && ws !== activeWs && !w.is_on_all_workspaces?.())
                ws.activate_with_focus(w, time);
            else
                Main.activateWindow(w, time);
            w.raise?.();
            w.focus?.(time);
        } catch (_e) {
            try { Main.activateWindow(w, time); } catch (_e2) {}
        }
    };
    focusNow(false);
    // Garante foco após o unwind do grab modal de popovers/menus em Wayland usando timestamp real do compositor
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        try {
            if (w && w.get_compositor_private?.() && !w.has_focus())
                focusNow(true);
        } catch (_e) {}
        return GLib.SOURCE_REMOVE;
    });
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
        try {
            if (w && w.get_compositor_private?.() && !w.has_focus())
                focusNow(true);
        } catch (_e) {}
        return GLib.SOURCE_REMOVE;
    });
}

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

            // Fundo neutro em vidro fosco (sem tingir o squircle; a cor fica apenas no ponto abaixo)
            roundedRect(cr, pad, pad, bw, bh, r);
            const grad = new Cairo.LinearGradient(0, pad, 0, pad + bh);
            grad.addColorStopRGBA(0, 0.20, 0.22, 0.26, isActiveContext ? 0.56 : 0.44);
            grad.addColorStopRGBA(1, 0.08, 0.09, 0.12, isActiveContext ? 0.68 : 0.58);
            cr.setSource(grad);
            cr.fillPreserve();

            // Brilho especular superior
            const sheen = new Cairo.LinearGradient(0, pad, 0, pad + bh * 0.45);
            sheen.addColorStopRGBA(0, 1, 1, 1, isActiveContext ? 0.20 : 0.14);
            sheen.addColorStopRGBA(1, 1, 1, 1, 0.0);
            cr.setSource(sheen);
            cr.fillPreserve();

            // Borda neutra sutil de vidro
            cr.setSourceRGBA(1, 1, 1, isActiveContext ? 0.30 : 0.16);
            cr.setLineWidth(isActiveContext ? 1.3 : 1.0);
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
 * Garante que exista o workspace canônico (0=Pessoal, 1=Estudo, 2=Trabalho) sem sair do atual
 * e sem alterar `workspace-profiles` (que permanece livre para Tarefas/Notas).
 */
export function ensureWorkspaceForProfile(settings, profileId) {
    if (!profileId)
        return null;
    const wm = global.workspace_manager;
    if (!wm)
        return null;
    const desiredIdx = Math.max(0, Math.min(5, getWorkspaceIndexForProfile(settings, profileId)));
    const time = global.get_current_time();
    while (wm.n_workspaces <= desiredIdx && wm.n_workspaces < 6) {
        try {
            wm.append_new_workspace(false, time);
        } catch (_e) {
            break;
        }
    }
    const finalIdx = Math.min(desiredIdx, Math.max(0, wm.n_workspaces - 1));
    return {ws: wm.get_workspace_by_index(finalIdx), wsIdx: finalIdx};
}

/**
 * Garante que o perfil da pasta seja ativado no workspace correspondente, sem sobrescrever
 * o perfil de outros workspaces (evita que todos os workspaces virem "Trabalho").
 */
export function switchToProfileWorkspace(settings, profileId) {
    if (!profileId)
        return;
    const target = ensureWorkspaceForProfile(settings, profileId);
    if (!target?.ws)
        return;
    const activeIdx = global.workspace_manager.get_active_workspace_index();
    if (activeIdx === target.wsIdx)
        return;
    try {
        target.ws.activate(global.get_current_time());
    } catch (_e) {}
}

// ── Lançamento silencioso de apps em outro workspace (mantendo o usuário na área atual) ──
const _pendingBgLaunches = [];
let _bgWinCreatedId = 0;
let _bgWsChangedId = 0;
let _bgPruneId = 0;
const _bgFollowupIds = new Set();
const _bgWinListeners = new Map(); // Meta.Window -> {sigIds: number[], timerId: number}

function normalizeAppToken(raw) {
    return String(raw || '')
        .toLowerCase()
        .replace(/\.desktop$/, '')
        .replace(/[^a-z0-9]+/g, '');
}

function buildExactAppTokens(app) {
    const tokens = new Set();
    const add = v => {
        const t = normalizeAppToken(v);
        if (t && t.length >= 2)
            tokens.add(t);
    };
    const appId = app?.get_id?.() || '';
    const withoutDesktop = appId.replace(/\.desktop$/i, '');
    add(withoutDesktop);
    const dotParts = withoutDesktop.split('.').filter(Boolean);
    if (dotParts.length > 0)
        add(dotParts[dotParts.length - 1]);
    try {
        const startupWm = app?.get_app_info?.()?.get_startup_wm_class?.();
        if (startupWm)
            add(startupWm);
    } catch (_e) {}
    return tokens;
}

function windowMatchesPending(win, entry) {
    if (!win)
        return false;
    try {
        const tracker = Shell.WindowTracker.get_default();
        const winApp = tracker?.get_window_app?.(win);
        if (winApp?.get_id?.() === entry.appId)
            return true;
    } catch (_e) {}
    const gtkId = normalizeAppToken(win.get_gtk_application_id?.());
    const wmClass = normalizeAppToken(win.get_wm_class?.());
    const wmInst = normalizeAppToken(win.get_wm_class_instance?.());
    if (gtkId && entry.exactTokens.has(gtkId))
        return true;
    if (wmClass && entry.exactTokens.has(wmClass))
        return true;
    if (wmInst && entry.exactTokens.has(wmInst))
        return true;
    return false;
}

function cleanupWinListener(win) {
    const rec = _bgWinListeners.get(win);
    if (!rec)
        return;
    _bgWinListeners.delete(win);
    if (rec.timerId) {
        try { GLib.source_remove(rec.timerId); } catch (_e) {}
    }
    for (const sigId of rec.sigIds) {
        try { win.disconnect(sigId); } catch (_e) {}
    }
}

function disconnectBgWatcherIfEmpty() {
    if (_pendingBgLaunches.length > 0)
        return;
    if (_bgWinCreatedId) {
        try { global.display.disconnect(_bgWinCreatedId); } catch (_e) {}
        _bgWinCreatedId = 0;
    }
    if (_bgWsChangedId) {
        try { global.workspace_manager.disconnect(_bgWsChangedId); } catch (_e) {}
        _bgWsChangedId = 0;
    }
    if (_bgPruneId) {
        GLib.source_remove(_bgPruneId);
        _bgPruneId = 0;
    }
    for (const win of [..._bgWinListeners.keys()])
        cleanupWinListener(win);
}

function handleMatchedWindow(win, entry) {
    cleanupWinListener(win);
    disconnectBgWatcherIfEmpty();

    const moveToTargetWs = () => {
        try {
            if (!win || win.is_on_all_workspaces?.())
                return;
            const wm = global.workspace_manager;
            let destWs = wm.get_workspace_by_index(entry.targetWsIdx);
            if (!destWs && entry.folder?.profile)
                destWs = ensureWorkspaceForProfile(entry.settings, entry.folder.profile)?.ws ?? null;
            if (!destWs)
                destWs = entry.targetWs;
            if (destWs && win.get_workspace?.() !== destWs)
                win.change_workspace(destWs);
            // Só mantém o usuário na área original se ele NÃO tiver trocado manualmente de área
            if (!entry.userSwitched) {
                const curActive = wm.get_active_workspace();
                if (entry.activeWs && curActive !== entry.activeWs)
                    entry.activeWs.activate(getFreshCompositorTime(false));
                if (entry.prevFocusWin && entry.prevFocusWin.get_compositor_private?.() &&
                    entry.prevFocusWin.get_workspace?.() === entry.activeWs) {
                    entry.prevFocusWin.focus?.(getFreshCompositorTime(false));
                }
            }
        } catch (_e) {}
    };

    moveToTargetWs();
    const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        _bgFollowupIds.delete(idleId);
        moveToTargetWs();
        try { entry.onArrived?.(win, entry.folder); } catch (_e) {}
        return GLib.SOURCE_REMOVE;
    });
    _bgFollowupIds.add(idleId);

    const checkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
        _bgFollowupIds.delete(checkId);
        moveToTargetWs();
        return GLib.SOURCE_REMOVE;
    });
    _bgFollowupIds.add(checkId);
}

function tryMatchPendingWindow(win) {
    if (!win || _pendingBgLaunches.length === 0)
        return false;
    const now = Date.now();
    const idx = _pendingBgLaunches.findIndex(e => e.expiresAt > now && windowMatchesPending(win, e));
    if (idx < 0)
        return false;
    const [entry] = _pendingBgLaunches.splice(idx, 1);
    handleMatchedWindow(win, entry);
    return true;
}

function watchWindowLateIdentity(win) {
    if (!win || _bgWinListeners.has(win) || _pendingBgLaunches.length === 0)
        return;
    const sigIds = [];
    const onProp = () => {
        if (tryMatchPendingWindow(win))
            cleanupWinListener(win);
    };
    try { sigIds.push(win.connect('notify::wm-class', onProp)); } catch (_e) {}
    try { sigIds.push(win.connect('notify::gtk-application-id', onProp)); } catch (_e) {}
    try { sigIds.push(win.connect('unmanaged', () => cleanupWinListener(win))); } catch (_e) {}
    const timerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 6, () => {
        cleanupWinListener(win);
        return GLib.SOURCE_REMOVE;
    });
    _bgWinListeners.set(win, {sigIds, timerId});
}

function ensureBgWatcher() {
    if (!_bgWinCreatedId) {
        _bgWinCreatedId = global.display.connect('window-created', (_disp, win) => {
            if (!win || _pendingBgLaunches.length === 0)
                return;
            if (!tryMatchPendingWindow(win)) {
                // Em Wayland, wm_class/app_id podem chegar somente após o commit xdg-toplevel
                watchWindowLateIdentity(win);
            }
        });
    }
    if (!_bgWsChangedId) {
        _bgWsChangedId = global.workspace_manager.connect('active-workspace-changed', () => {
            const cur = global.workspace_manager.get_active_workspace();
            for (const entry of _pendingBgLaunches) {
                if (cur && entry.activeWs && cur !== entry.activeWs)
                    entry.userSwitched = true;
            }
        });
    }
    if (!_bgPruneId) {
        _bgPruneId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 2, () => {
            const now = Date.now();
            for (let i = _pendingBgLaunches.length - 1; i >= 0; i--) {
                if (_pendingBgLaunches[i].expiresAt <= now)
                    _pendingBgLaunches.splice(i, 1);
            }
            if (_pendingBgLaunches.length === 0) {
                _bgPruneId = 0;
                disconnectBgWatcherIfEmpty();
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
    }
}

export function destroyBackgroundLauncher() {
    _pendingBgLaunches.splice(0);
    for (const id of _bgFollowupIds) {
        try { GLib.source_remove(id); } catch (_e) {}
    }
    _bgFollowupIds.clear();
    for (const win of [..._bgWinListeners.keys()])
        cleanupWinListener(win);
    disconnectBgWatcherIfEmpty();
}

/**
 * Abre um aplicativo na área de trabalho da pasta destino.
 * - Se já houver janela aberta na área destino (e newWindow=false), troca para lá e foca.
 * - Se estiver fechado (ou newWindow=true), abre silenciosamente na área destino mantendo o usuário na área atual.
 */
export function launchAppInWorkspace(settings, app, folder, {newWindow = false, onArrived = null} = {}) {
    if (!app)
        return {mode: 'noop'};
    const wm = global.workspace_manager;
    const activeWs = wm?.get_active_workspace?.();
    const target = folder?.profile ? ensureWorkspaceForProfile(settings, folder.profile) : null;

    if (!target?.ws || target.ws === activeWs) {
        const liveWins = getNormalAppWindows(app);
        if (!newWindow && liveWins.length > 0) {
            const focused = global.display.focus_window;
            const idx = liveWins.indexOf(focused);
            const next = liveWins[(idx + 1) % liveWins.length];
            activateWindowReliably(next);
            return {mode: 'focused', targetWsIdx: wm?.get_active_workspace_index?.() ?? 0};
        }
        try {
            if (newWindow) app.open_new_window(-1);
            else app.activate();
        } catch (_e) {}
        return {mode: 'local', targetWsIdx: wm?.get_active_workspace_index?.() ?? 0};
    }

    const targetWins = getNormalAppWindows(app).filter(w => w.get_workspace?.() === target.ws);
    if (!newWindow && targetWins.length > 0) {
        const focused = global.display.focus_window;
        const idx = targetWins.indexOf(focused);
        const next = targetWins[(idx + 1) % targetWins.length];
        activateWindowReliably(next);
        return {mode: 'focused', targetWsIdx: target.wsIdx};
    }

    const prevFocusWin = global.display.focus_window;
    const appId = app.get_id();
    _pendingBgLaunches.push({
        settings,
        appId,
        exactTokens: buildExactAppTokens(app),
        targetWsIdx: target.wsIdx,
        targetWs: target.ws,
        activeWs,
        prevFocusWin: prevFocusWin?.get_workspace?.() === activeWs ? prevFocusWin : null,
        userSwitched: false,
        expiresAt: Date.now() + 15000,
        onArrived,
        folder,
    });
    ensureBgWatcher();

    try {
        app.open_new_window(target.wsIdx);
    } catch (_e) {
        try {
            app.launch(0, target.wsIdx, false);
        } catch (_e2) {
            try { app.activate(); } catch (_e3) {}
        }
    }

    global._shelldeck?.livePill?.flash?.(
        'emblem-system-symbolic',
        `Abrindo ${app.get_name()}`,
        `Em ${folder.name}`,
        folder.color || '#64d2ff',
        3
    );

    return {mode: 'background', targetWsIdx: target.wsIdx};
}

/**
 * Ativa o contexto da pasta: muda para o workspace do perfil (sem corromper o perfil dos
 * demais workspaces), notifica via Live Pill e foca/isola/abre os apps do grupo.
 */
export function activateFolderContext(settings, folder, appSys, {mode = 'bring'} = {}) {
    if (!folder)
        return;

    // 1. Ativa o workspace correspondente ao perfil da pasta (só reatribui se houver 1 área)
    let profileLabel = '';
    if (folder.profile) {
        switchToProfileWorkspace(settings, folder.profile);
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
    onBackgroundLaunch,
    onBackgroundArrived,
    onReopen,
    onDragStateChange,
}) {
    const root = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'sd-app-folder-pop',
    });

    let editMode = false;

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

    if (folder.profile) {
        const goBtn = new St.Button({
            style_class: 'sd-app-folder-prof-pill',
            label: 'Ir →',
            y_align: Clutter.ActorAlign.CENTER,
            style: `border-color: ${folder.color};`,
        });
        goBtn.connect('clicked', () => {
            onClose?.();
            switchToProfileWorkspace(settings, folder.profile);
        });
        hdr.add_child(goBtn);
    }

    const editBtn = new St.Button({
        style_class: 'button sd-card-ico-btn sd-app-folder-icon-btn',
        can_focus: true,
        accessible_name: 'Editar pasta',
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

    // Vínculo de perfil (oculto para pastas dinâmicas de workspace, que já pertencem a um perfil fixo)
    let chosenProfile = folder.profile || '';
    if (!folder.isWorkspaceFolder) {
        const profOpts = [{id: '', label: 'Nenhum'}, ...PROFILES.map(p => ({id: p.id, label: p.label}))];
        const profSeg = makeSegmentedBar(profOpts, {
            activeId: chosenProfile,
            compact: true,
            onChange: id => { chosenProfile = id; },
        });
        profSeg.actor.x_expand = true;
        profSeg.actor.layout_manager.homogeneous = true;
        for (const o of profOpts) {
            const b = profSeg.getButton(o.id);
            if (b)
                b.x_expand = true;
        }
        editBox.add_child(profSeg.actor);
    }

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
            onReopen({...updated, isWorkspaceFolder: Boolean(folder.isWorkspaceFolder), wsIdx: folder.wsIdx});
        else
            onClose?.();
    });
    editActions.add_child(saveBtn);
    if (!folder.isWorkspaceFolder) {
        const delBtn = new St.Button({
            label: 'Excluir pasta',
            style_class: 'sd-app-folder-del-btn',
        });
        delBtn.connect('clicked', () => {
            deleteAppFolder(settings, folder.id);
            onClose?.();
        });
        editActions.add_child(delBtn);
    }
    editBox.add_child(editActions);
    root.add_child(editBox);

    // ── Grade 3×N de aplicativos (ações avançadas Ativar/Isolar/Abrir todos ficam no clique direito da pasta) ──
    const validApps = (folder.apps ?? []).map(id => ({id, app: appSys.lookup_app(id)})).filter(x => x.app);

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
        reactive: true,
    });

    const removeBadges = [];
    const tileEntries = [];
    let hoverDropTile = null;
    let dropLeaveId = 0;
    let reopenIdleId = 0;
    let rootDestroyed = false;
    let folderDragging = false;
    const clearDropHover = () => {
        if (dropLeaveId) {
            GLib.source_remove(dropLeaveId);
            dropLeaveId = 0;
        }
        if (hoverDropTile) {
            try { hoverDropTile.remove_style_class_name('sd-app-folder-tile-drop'); } catch (_e) {}
            hoverDropTile = null;
        }
    };
    const bumpDropWatchdog = () => {
        if (dropLeaveId)
            GLib.source_remove(dropLeaveId);
        dropLeaveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            if (rootDestroyed || !gridBox.get_stage()) {
                dropLeaveId = 0;
                clearDropHover();
                return GLib.SOURCE_REMOVE;
            }
            const [sx, sy] = global.get_pointer();
            const [gx, gy] = gridBox.get_transformed_position();
            const [gw, gh] = gridBox.get_transformed_size();
            if (sx >= gx - 4 && sx <= gx + gw + 4 && sy >= gy - 4 && sy <= gy + gh + 4)
                return GLib.SOURCE_CONTINUE;
            dropLeaveId = 0;
            clearDropHover();
            return GLib.SOURCE_REMOVE;
        });
    };
    const hitTileEntry = (stageX, stageY) => {
        for (const te of tileEntries) {
            if (!te.tile.get_stage())
                continue;
            const [tx, ty] = te.tile.get_transformed_position();
            const [tw, th] = te.tile.get_transformed_size();
            if (stageX >= tx - 4 && stageX <= tx + tw + 4 && stageY >= ty - 4 && stageY <= ty + th + 4)
                return te;
        }
        return null;
    };
    const extractApp = source => {
        if (!source)
            return null;
        if (source.app?.get_id)
            return source.app;
        if (source._app?.get_id)
            return source._app;
        if (source._delegate?.app?.get_id)
            return source._delegate.app;
        return null;
    };

    gridBox._delegate = {
        handleDragOver: (source, _actor, _x, _y, _time) => {
            const app = extractApp(source);
            if (!app)
                return DND.DragMotionResult.CONTINUE;
            bumpDropWatchdog();
            const [stageX, stageY] = global.get_pointer();
            const hit = hitTileEntry(stageX, stageY);
            if (hoverDropTile && hoverDropTile !== hit?.tile) {
                try { hoverDropTile.remove_style_class_name('sd-app-folder-tile-drop'); } catch (_e) {}
                hoverDropTile = null;
            }
            if (hit && hit.id !== app.get_id()) {
                hoverDropTile = hit.tile;
                hoverDropTile.add_style_class_name('sd-app-folder-tile-drop');
            }
            const sameFolder = source?.isFolderItem && source.sourceFolderId === folder.id;
            return sameFolder ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.COPY_DROP;
        },
        acceptDrop: (source, _actor, _x, _y, _time) => {
            const app = extractApp(source);
            clearDropHover();
            if (!app)
                return false;
            const appId = app.get_id();
            const [stageX, stageY] = global.get_pointer();
            const hit = hitTileEntry(stageX, stageY);
            const sameFolder = source?.isFolderItem && source.sourceFolderId === folder.id;

            if (!sameFolder) {
                if (source?.isFolderItem && source.sourceFolderId)
                    removeAppFromFolder(settings, source.sourceFolderId, appId);
                addAppToFolder(settings, folder.id, appId);
            }
            let targetIdx = validApps.length;
            if (hit) {
                const withoutSelf = validApps.map(v => v.id).filter(x => x !== appId);
                const hitPos = withoutSelf.indexOf(hit.id);
                if (hitPos >= 0) {
                    const [tx] = hit.tile.get_transformed_position();
                    const [tw] = hit.tile.get_transformed_size();
                    targetIdx = stageX > tx + tw * 0.65 ? hitPos + 1 : hitPos;
                }
            }
            const updated = moveAppInFolderToPos(settings, folder.id, appId, targetIdx);
            // Adia reabertura/fechamento para depois do encerramento do DND (evita destruir Draggable mid-drop)
            if (reopenIdleId)
                GLib.source_remove(reopenIdleId);
            reopenIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                reopenIdleId = 0;
                if (folderDragging) {
                    folderDragging = false;
                    onDragStateChange?.(false);
                }
                if (rootDestroyed)
                    return GLib.SOURCE_REMOVE;
                if (updated && onReopen)
                    onReopen(updated);
                else
                    onClose?.();
                return GLib.SOURCE_REMOVE;
            });
            return true;
        },
    };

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
                const allAppWins = getNormalAppWindows(app);
                const folderWs = (folder.profile && typeof folder.wsIdx === 'number')
                    ? global.workspace_manager.get_workspace_by_index(folder.wsIdx)
                    : null;
                const wins = folderWs
                    ? allAppWins.filter(w => w.get_workspace?.() === folderWs)
                    : allAppWins;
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

                // Permite arrastar para reorganizar dentro da pasta ou mover para a dock / outra pasta
                tile._delegate = {
                    app,
                    isFolderItem: true,
                    sourceFolderId: folder.id,
                    getDragActor: () => app.create_icon_texture(44),
                    getDragActorSource: () => ico,
                };
                tile._draggable = DND.makeDraggable(tile, {
                    manualMode: false,
                    dragActorOpacity: 220,
                });
                tile._draggable.connect('drag-begin', () => {
                    folderDragging = true;
                    onDragStateChange?.(true);
                });
                tile._draggable.connect('drag-end', () => {
                    clearDropHover();
                    if (folderDragging) {
                        folderDragging = false;
                        onDragStateChange?.(false);
                    }
                });
                tile._draggable.connect('drag-cancelled', () => {
                    clearDropHover();
                    if (folderDragging) {
                        folderDragging = false;
                        onDragStateChange?.(false);
                    }
                });
                tileEntries.push({id, tile, idx: i + j});

                tile.connect('button-press-event', (_a, ev) => {
                    const b = ev.get_button();
                    if (b === 2) {
                        const [sx, sy] = ico.get_transformed_position();
                        const [sw, sh] = ico.get_transformed_size();
                        onClose?.();
                        const res = launchAppInWorkspace(settings, app, folder, {
                            newWindow: true,
                            onArrived: (_w, f) => onBackgroundArrived?.(f),
                        });
                        if (res.mode === 'background')
                            onBackgroundLaunch?.(app, folder, {stageX: sx + sw / 2, stageY: sy + sh / 2});
                        else
                            onBounce?.(id);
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
                    const [sx, sy] = ico.get_transformed_position();
                    const [sw, sh] = ico.get_transformed_size();
                    onClose?.();
                    const res = launchAppInWorkspace(settings, app, folder, {
                        newWindow: false,
                        onArrived: (_w, f) => onBackgroundArrived?.(f),
                    });
                    if (res.mode === 'background')
                        onBackgroundLaunch?.(app, folder, {stageX: sx + sw / 2, stageY: sy + sh / 2});
                    else if (res.mode === 'local')
                        onBounce?.(id);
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
        rootDestroyed = true;
        clearDropHover();
        if (folderDragging) {
            folderDragging = false;
            onDragStateChange?.(false);
        }
        if (reopenIdleId) {
            GLib.source_remove(reopenIdleId);
            reopenIdleId = 0;
        }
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
