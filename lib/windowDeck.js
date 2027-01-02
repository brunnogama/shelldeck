// Deck de Janelas (Painel único em vidro fosco na borda esquerda — ShellDeck):
// Acionado ao encostar o cursor no canto inferior esquerdo (via Cantos e Bordas ou sensor próprio),
// exibe um único painel com 3 pílulas segmentadas no topo (Pessoal, Estudo e Trabalho) e
// miniaturas compactas ao vivo (Clutter.Clone) com ações reveladas apenas no hover.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {getAllWorkspaceFolders} from './appFoldersStore.js';
import {activateWindowReliably, ensureWorkspaceForProfile, switchToProfileWorkspace} from './appFoldersUi.js';
import {RoundedBlur} from './blur.js';
import {snapWindowHalf} from './dockInteractive.js';
import {getProfileGIcon} from './profilesStore.js';

const CORNER_SIZE = 4;
const DWELL_MS = 180;
const COOLDOWN_MS = 500;
const PANEL_W = 296;
const THUMB_W = 250;
const THUMB_H = 86;

function hexToRgba(hex, alpha) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
    if (!m)
        return `rgba(100, 210, 255, ${alpha})`;
    return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

export class WindowDeckController {
    constructor(settings) {
        this._settings = settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._sensor = null;
        this._dwellId = 0;
        this._backdrop = null;
        this._blur = null;
        this._grab = null;
        this._layoutIdleId = 0;
        this._capId = 0;
        this._lastScrollMs = 0;
        this._winSigs = [];
        this._lastCloseMs = 0;
        this._hcCornerSettings = null;
        this._locked = false;
        this._destroyed = false;
    }

    get isOpen() {
        return Boolean(this._backdrop);
    }

    enable() {
        this._destroyed = false;
        this._settings.connectObject(
            'changed::window-deck-hot-corner', () => {
                this._applyHotCornersBinding();
                this._syncSensor();
            },
            'changed::embed-hot-corners', () => {
                this._applyHotCornersBinding();
                this._syncSensor();
            },
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layoutSensor();
            this.close();
        }, this);
        Main.overview.connectObject(
            'showing', () => {
                this._cancelDwell();
                this.close();
                this._syncSensor();
            },
            'hidden', () => this._syncSensor(),
            this
        );
        global.display.connectObject('in-fullscreen-changed', () => {
            if (Main.layoutManager.primaryMonitor?.inFullscreen)
                this.close();
            this._syncSensor();
        }, this);
        global.workspace_manager.connectObject('active-workspace-changed', () => this.close(), this);

        this._applyHotCornersBinding();
        this._syncSensor();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            this._cancelDwell();
            this.close();
        }
        this._syncSensor();
    }

    _ensureSensor() {
        if (this._sensor)
            return;
        const s = new St.Widget({
            reactive: true,
            can_focus: false,
            opacity: 0,
            width: CORNER_SIZE,
            height: CORNER_SIZE,
        });
        s.connect('enter-event', () => {
            if (this._destroyed || this._locked || Main.sessionMode.isLocked || Main.overview.visible || this._backdrop)
                return Clutter.EVENT_PROPAGATE;
            if (Date.now() - this._lastCloseMs < COOLDOWN_MS)
                return Clutter.EVENT_PROPAGATE;
            this._cancelDwell();
            this._dwellId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DWELL_MS, () => {
                this._dwellId = 0;
                if (!this._destroyed && !this._locked && !Main.sessionMode.isLocked &&
                    !Main.overview.visible && !this._backdrop) {
                    const mon = Main.layoutManager.primaryMonitor;
                    if (!mon?.inFullscreen)
                        this.open();
                }
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_PROPAGATE;
        });
        s.connect('leave-event', () => {
            this._cancelDwell();
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(s, {affectsStruts: false, trackFullscreen: false});
        this._sensor = s;
        this._layoutSensor();
    }

    _layoutSensor() {
        if (!this._sensor)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        this._sensor.set_position(mon.x, mon.y + mon.height - CORNER_SIZE);
        this._sensor.set_size(CORNER_SIZE, CORNER_SIZE);
    }

    _isEmbeddedHotCornersActive() {
        if (!this._settings?.get_boolean('embed-hot-corners'))
            return false;
        try {
            const ext = Main.extensionManager?.lookup?.('custom-hot-corners-extended@G-dH.github.com');
            if (ext?.state === 1 || ext?.stateObj)
                return false;
        } catch (_e) {}
        return true;
    }

    _getHcCornerSettings() {
        if (this._hcCornerSettings)
            return this._hcCornerSettings;
        try {
            const schemaDir = Gio.File.new_for_uri(import.meta.url)
                .get_parent().get_child('hotCornersEngine').get_child('schemas');
            const source = Gio.SettingsSchemaSource.new_from_directory(
                schemaDir.get_path(), Gio.SettingsSchemaSource.get_default(), false
            );
            const schema = source?.lookup('org.gnome.shell.extensions.custom-hot-corners-extended.corner', true);
            if (!schema)
                return null;
            this._hcCornerSettings = new Gio.Settings({
                settings_schema: schema,
                path: '/org/gnome/shell/extensions/custom-hot-corners-extended/monitor-0-bottom-left-0/',
            });
            return this._hcCornerSettings;
        } catch (_e) {
            return null;
        }
    }

    _applyHotCornersBinding() {
        if (this._destroyed || !this._isEmbeddedHotCornersActive())
            return;
        const corner = this._getHcCornerSettings();
        if (!corner)
            return;
        try {
            const enabled = Boolean(this._settings?.get_boolean('window-deck-hot-corner'));
            const cur = corner.get_string('action');
            if (enabled) {
                if (cur === 'disabled' || cur === 'show-overview' || cur === '')
                    corner.set_string('action', 'shelldeck-window-deck');
            } else if (cur === 'shelldeck-window-deck') {
                corner.set_string('action', 'disabled');
            }
        } catch (_e) {}
    }

    _isManagedByHotCorners() {
        if (!this._isEmbeddedHotCornersActive())
            return false;
        try {
            return this._getHcCornerSettings()?.get_string('action') === 'shelldeck-window-deck';
        } catch (_e) {
            return false;
        }
    }

    _syncSensor() {
        const enabled = Boolean(this._settings?.get_boolean('window-deck-hot-corner')) &&
            !this._destroyed && !this._locked && !Main.sessionMode.isLocked;
        if (!enabled || this._isManagedByHotCorners()) {
            this._cancelDwell();
            if (this._sensor)
                this._sensor.visible = false;
            return;
        }
        this._ensureSensor();
        const mon = Main.layoutManager.primaryMonitor;
        this._sensor.visible = !Main.overview.visible && !mon?.inFullscreen;
    }

    _cancelDwell() {
        if (this._dwellId) {
            GLib.source_remove(this._dwellId);
            this._dwellId = 0;
        }
    }

    _clearWinSigs() {
        for (const [w, sigId] of this._winSigs.splice(0)) {
            try { w.disconnect(sigId); } catch (_e) {}
        }
    }

    _getWindowsForWorkspace(wsIdx, isActiveWs) {
        const wm = global.workspace_manager;
        if (!wm || wsIdx < 0 || wsIdx >= wm.n_workspaces)
            return [];
        const ws = wm.get_workspace_by_index(wsIdx);
        if (!ws)
            return [];
        const wins = (ws.list_windows?.() ?? []).filter(w =>
            w && !w.is_skip_taskbar() &&
            (isActiveWs || !w.is_on_all_workspaces()) &&
            w.get_gtk_application_id?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
            w.get_wm_class?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
            w.get_window_type?.() === Meta.WindowType.NORMAL
        );
        wins.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
        return wins;
    }

    _collectSections() {
        const wm = global.workspace_manager;
        const activeWsIdx = wm.get_active_workspace_index();
        const allWsFolders = getAllWorkspaceFolders(this._settings);
        const usedWsIndices = new Set(allWsFolders.map(f => f.wsIdx));
        const sections = allWsFolders.map(wsFolder => {
            const isActive = wsFolder.wsIdx === activeWsIdx;
            const wins = this._getWindowsForWorkspace(wsFolder.wsIdx, isActive);
            return {wsFolder, isActive, wins};
        });
        const nWs = wm.n_workspaces ?? 0;
        for (let i = 0; i < nWs; i++) {
            if (usedWsIndices.has(i))
                continue;
            const isActive = i === activeWsIdx;
            const wins = this._getWindowsForWorkspace(i, isActive);
            if (!isActive && wins.length === 0)
                continue;
            sections.push({
                wsFolder: {
                    id: `ws-extra-${i}`,
                    name: `Área ${i + 1}`,
                    color: '#98989d',
                    profile: '',
                    wsIdx: i,
                    apps: [],
                    isWorkspaceFolder: false,
                },
                isActive,
                wins,
            });
        }
        return {sections, allWsFolders, activeWsIdx};
    }

    _switchToWorkspace(wsFolder) {
        this.close();
        if (wsFolder.profile)
            switchToProfileWorkspace(this._settings, wsFolder.profile);
        else
            global.workspace_manager.get_workspace_by_index(wsFolder.wsIdx)?.activate(global.get_current_time());
    }

    toggle() {
        if (this._backdrop)
            this.close();
        else
            this.open();
    }

    open(initialWsIdx = null, {animate = true} = {}) {
        this.close(false);
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || mon.inFullscreen)
            return;

        let {sections, allWsFolders, activeWsIdx} = this._collectSections();
        let selectedWsIdx = (typeof initialWsIdx === 'number' && sections.some(s => s.wsFolder.wsIdx === initialWsIdx))
            ? initialWsIdx
            : activeWsIdx;
        if (!sections.some(s => s.wsFolder.wsIdx === selectedWsIdx) && sections.length > 0)
            selectedWsIdx = sections[0].wsFolder.wsIdx;

        const backdrop = new St.Widget({
            style_class: 'sd-wdeck-backdrop',
            reactive: true,
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
        });
        backdrop.connect('button-press-event', (_a, ev) => {
            const target = global.stage.get_event_actor(ev);
            if (target === backdrop) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const topMargin = (Main.panel?.height || 32) + 14;
        const maxPanelH = Math.max(320, mon.height - topMargin - 22);

        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-wdeck-panel sd-wdeck-unified',
            reactive: true,
        });
        panel.set_style(`width: ${PANEL_W}px; max-height: ${maxPanelH}px;`);

        // ── 1) Barra segmentada no topo com as pílulas das áreas de trabalho ──
        const segBar = new St.BoxLayout({
            style_class: 'sd-wdeck-seg-bar',
            reactive: true,
            x_expand: true,
        });
        panel.add_child(segBar);

        // ── 2) Subcabeçalho contextual (nome/status + botão Ir → ou Minimizar todas) ──
        const subHdr = new St.BoxLayout({
            style_class: 'sd-wdeck-subhdr',
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        panel.add_child(subHdr);

        // ── 3) Corpo rolável com miniaturas compactas ──
        const bodyHost = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-wdeck-body',
            x_expand: true,
        });
        panel.add_child(bodyHost);

        backdrop.add_child(panel);
        const blur = new RoundedBlur(panel, 22);
        Main.layoutManager.addTopChrome(backdrop, {affectsStruts: false, trackFullscreen: true});
        this._backdrop = backdrop;
        this._blur = blur;
        try {
            this._grab = Main.pushModal(backdrop, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._grab = null;
        }

        const syncLayout = () => {
            if (!backdrop.get_stage() || !panel.get_stage())
                return;
            const [, pw] = panel.get_preferred_width(-1);
            const [, ph] = panel.get_preferred_height(PANEL_W + 24);
            const finalW = Math.max(PANEL_W, Math.round(panel.width || pw));
            const finalH = Math.min(maxPanelH, Math.max(120, Math.round(panel.height || ph)));
            const px = 16;
            // Posição vertical ancorada no topo para a barra segmentada nunca sair de baixo do cursor ao trocar de aba
            const py = Math.round(topMargin + 16);
            panel.set_position(px, py);
            blur.layout(px, py, finalW, finalH);
        };

        const scheduleSyncLayout = () => {
            if (this._layoutIdleId) {
                GLib.source_remove(this._layoutIdleId);
                this._layoutIdleId = 0;
            }
            this._layoutIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._layoutIdleId = 0;
                syncLayout();
                return GLib.SOURCE_REMOVE;
            });
        };

        const renderDeck = () => {
            if (this._destroyed || !panel.get_stage())
                return;
            ({sections, allWsFolders, activeWsIdx} = this._collectSections());
            if (!sections.some(s => s.wsFolder.wsIdx === selectedWsIdx) && sections.length > 0)
                selectedWsIdx = sections[0].wsFolder.wsIdx;

            const activeSec = sections.find(s => s.wsFolder.wsIdx === selectedWsIdx) ?? sections[0];
            if (!activeSec)
                return;

            // ── Renderiza pílulas segmentadas no topo ──
            segBar.destroy_all_children();
            for (const sec of sections) {
                const {wsFolder, isActive, wins} = sec;
                const isSelected = wsFolder.wsIdx === selectedWsIdx;

                const tabBtn = new St.Button({
                    style_class: `sd-wdeck-seg-pill${isSelected ? ' active' : ''}`,
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    can_focus: true,
                });
                if (isSelected) {
                    tabBtn.set_style(
                        `background-color: ${hexToRgba(wsFolder.color, 0.22)}; ` +
                        `border-color: ${hexToRgba(wsFolder.color, 0.62)};`
                    );
                }

                const inner = new St.BoxLayout({
                    style_class: 'sd-wdeck-seg-inner',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                inner.add_child(wsFolder.profile
                    ? new St.Icon({
                        gicon: getProfileGIcon(this._settings, wsFolder.profile),
                        icon_size: 13,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: `color: ${wsFolder.color};`,
                    })
                    : new St.Icon({
                        icon_name: 'focus-windows-symbolic',
                        icon_size: 13,
                        y_align: Clutter.ActorAlign.CENTER,
                        style: `color: ${wsFolder.color};`,
                    }));
                const nameLbl = new St.Label({
                    text: wsFolder.name,
                    style_class: 'sd-wdeck-seg-lbl',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                inner.add_child(nameLbl);

                if (wins.length > 0) {
                    inner.add_child(new St.Label({
                        text: String(wins.length),
                        style_class: 'sd-wdeck-seg-badge',
                        y_align: Clutter.ActorAlign.CENTER,
                        style: isSelected ? `background-color: ${hexToRgba(wsFolder.color, 0.34)}; color: #ffffff;` : '',
                    }));
                } else if (isActive) {
                    const dot = new St.Widget({
                        style_class: 'sd-wdeck-seg-dot',
                        y_align: Clutter.ActorAlign.CENTER,
                        style: `background-color: ${wsFolder.color};`,
                    });
                    inner.add_child(dot);
                }

                tabBtn.set_child(inner);
                tabBtn.connect('button-press-event', (_a, ev) => {
                    if (ev.get_button() === 2) {
                        this._switchToWorkspace(wsFolder);
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
                tabBtn.connect('clicked', () => {
                    if (selectedWsIdx === wsFolder.wsIdx) {
                        if (!isActive)
                            this._switchToWorkspace(wsFolder);
                    } else {
                        selectedWsIdx = wsFolder.wsIdx;
                        renderDeck();
                    }
                });
                segBar.add_child(tabBtn);
            }

            // ── Renderiza subcabeçalho contextual ──
            subHdr.destroy_all_children();
            const {wsFolder, isActive, wins} = activeSec;
            const winWord = wins.length === 1 ? 'janela' : 'janelas';
            const statusText = wins.length > 0
                ? `${wins.length} ${winWord}${isActive ? ' · Área atual' : ''}`
                : (isActive ? 'Área atual · Vazia' : 'Sem janelas abertas');
            subHdr.add_child(new St.Label({
                text: statusText,
                style_class: 'sd-wdeck-sub-lbl',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));

            if (!isActive) {
                const goBtn = new St.Button({
                    style_class: 'sd-wdeck-go-btn',
                    label: `Ir para ${wsFolder.name} →`,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `border-color: ${hexToRgba(wsFolder.color, 0.55)}; color: ${wsFolder.color};`,
                });
                goBtn.connect('clicked', () => this._switchToWorkspace(wsFolder));
                subHdr.add_child(goBtn);
            } else if (wins.length > 0) {
                const deskBtn = new St.Button({
                    style_class: 'sd-wdeck-hdr-act',
                    accessible_name: 'Minimizar todas desta área',
                    child: new St.Icon({icon_name: 'user-desktop-symbolic', icon_size: 13}),
                    y_align: Clutter.ActorAlign.CENTER,
                });
                deskBtn.connect('clicked', () => {
                    for (const w of wins) {
                        try {
                            if (!w.minimized && w.get_compositor_private?.())
                                w.minimize();
                        } catch (_e) {}
                    }
                    this.close();
                });
                subHdr.add_child(deskBtn);
            }

            // ── Renderiza miniaturas compactas ──
            this._clearWinSigs();
            bodyHost.destroy_all_children();

            if (wins.length === 0) {
                const emptyBtn = new St.Button({
                    style_class: 'sd-wdeck-empty-btn',
                    label: isActive ? 'Nenhuma janela aberta nesta área' : `Sem janelas · Clique para ir para ${wsFolder.name}`,
                    x_expand: true,
                });
                emptyBtn.connect('clicked', () => {
                    if (!isActive)
                        this._switchToWorkspace(wsFolder);
                });
                bodyHost.add_child(emptyBtn);
            } else {
                const otherWorkspaces = allWsFolders.filter(f => f.profile !== wsFolder.profile);
                const scroll = new St.ScrollView({
                    style_class: 'sd-wdeck-scroll',
                    hscrollbar_policy: St.PolicyType.NEVER,
                    vscrollbar_policy: St.PolicyType.AUTOMATIC,
                    overlay_scrollbars: true,
                    x_expand: true,
                });
                const maxScrollH = Math.max(160, maxPanelH - 92);
                scroll.set_style(`max-height: ${maxScrollH}px;`);

                const strip = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'sd-wdeck-strip',
                });
                scroll.set_child(strip);

                for (const w of wins) {
                    const app = this._tracker?.get_window_app?.(w);
                    const card = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: `sd-wdeck-card sd-wdeck-card-compact${w.has_focus() ? ' active' : ''}${w.minimized ? ' minimized' : ''}`,
                        reactive: true,
                        track_hover: true,
                    });

                    // Clique do meio fecha a janela
                    card.connect('button-press-event', (_a, ev) => {
                        if (ev.get_button() === 2) {
                            if (w.get_compositor_private?.())
                                w.delete(global.get_current_time());
                            return Clutter.EVENT_STOP;
                        }
                        return Clutter.EVENT_PROPAGATE;
                    });

                    const top = new St.BoxLayout({style_class: 'sd-wdeck-card-top', y_align: Clutter.ActorAlign.CENTER});
                    if (app) {
                        const ico = app.create_icon_texture(14);
                        ico.y_align = Clutter.ActorAlign.CENTER;
                        top.add_child(ico);
                    }
                    const title = w.get_title?.() || app?.get_name?.() || 'Janela';
                    const lbl = new St.Label({
                        text: title,
                        style_class: 'sd-wdeck-card-title',
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    top.add_child(lbl);

                    const xBtn = new St.Button({
                        style_class: 'sd-dock-preview-close sd-wdeck-close-hover',
                        child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
                        y_align: Clutter.ActorAlign.CENTER,
                        opacity: 0,
                    });
                    xBtn.connect('clicked', () => {
                        if (w.get_compositor_private?.())
                            w.delete(global.get_current_time());
                    });
                    top.add_child(xBtn);
                    card.add_child(top);

                    const unmanId = w.connect('unmanaged', () => {
                        if (!this._destroyed && this._backdrop)
                            renderDeck();
                    });
                    this._winSigs.push([w, unmanId]);

                    // Miniatura compacta + barra de ações flutuante revelada apenas no hover
                    let thumb = null;
                    try {
                        const actor = w.get_compositor_private?.();
                        const [aw, ah] = actor ? actor.get_size() : [0, 0];
                        if (actor && aw > 0 && ah > 0) {
                            const sc = Math.min(THUMB_W / aw, THUMB_H / ah);
                            thumb = new Clutter.Clone({
                                source: actor,
                                width: Math.max(1, Math.round(aw * sc)),
                                height: Math.max(1, Math.round(ah * sc)),
                            });
                        }
                    } catch (_e) {}
                    if (!thumb)
                        thumb = app ? app.create_icon_texture(42) : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 42});

                    const thumbWrap = new St.Widget({
                        layout_manager: new Clutter.BinLayout(),
                        width: THUMB_W,
                        height: THUMB_H,
                        x_align: Clutter.ActorAlign.CENTER,
                    });

                    const thumbBtn = new St.Button({
                        style_class: 'sd-dock-preview-thumb sd-wdeck-thumb-compact',
                        width: THUMB_W,
                        height: THUMB_H,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                        child: thumb,
                    });
                    thumbBtn.connect('clicked', () => {
                        this.close();
                        activateWindowReliably(w);
                    });
                    thumbWrap.add_child(thumbBtn);

                    const hoverBar = new St.BoxLayout({
                        style_class: 'sd-wdeck-hover-bar',
                        reactive: true,
                        visible: false,
                        opacity: 0,
                        x_expand: true,
                        y_expand: true,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.END,
                    });
                    const mkAct = (iconName, tip, cb) => {
                        const b = new St.Button({
                            style_class: 'sd-wdeck-hover-btn',
                            accessible_name: tip,
                            child: new St.Icon({icon_name: iconName, icon_size: 12}),
                        });
                        b.connect('clicked', () => {
                            this.close();
                            cb();
                        });
                        return b;
                    };
                    hoverBar.add_child(mkAct('view-pin-symbolic', 'Fixar no topo', () =>
                        global._shelldeck?.windowPinPip?.toggleWindowPin?.(w)));
                    hoverBar.add_child(mkAct('go-last-symbolic', 'Guardar na borda', () =>
                        global._shelldeck?.edgeStash?.stashWindow?.(w)));
                    hoverBar.add_child(mkAct('object-flip-horizontal-symbolic', 'Metade esquerda', () =>
                        snapWindowHalf(w, 'left')));
                    hoverBar.add_child(mkAct('go-next-symbolic', 'Metade direita', () =>
                        snapWindowHalf(w, 'right')));

                    for (const destFolder of otherWorkspaces) {
                        const moveBtn = new St.Button({
                            style_class: 'sd-wdeck-move-btn',
                            accessible_name: `Mover para ${destFolder.name}`,
                            style: `border-color: ${hexToRgba(destFolder.color, 0.72)};`,
                        });
                        const mbRow = new St.BoxLayout({style: 'spacing: 3px;', y_align: Clutter.ActorAlign.CENTER});
                        mbRow.add_child(new St.Icon({
                            gicon: getProfileGIcon(this._settings, destFolder.profile),
                            icon_size: 11,
                            style: `color: ${destFolder.color};`,
                        }));
                        mbRow.add_child(new St.Label({
                            text: destFolder.name.slice(0, 3),
                            style_class: 'sd-wdeck-move-lbl',
                            y_align: Clutter.ActorAlign.CENTER,
                        }));
                        moveBtn.set_child(mbRow);
                        moveBtn.connect('clicked', () => {
                            const target = ensureWorkspaceForProfile(this._settings, destFolder.profile);
                            if (target?.ws && w.get_compositor_private?.()) {
                                try {
                                    w.change_workspace(target.ws);
                                    global._shelldeck?.livePill?.flash?.(
                                        'go-jump-symbolic',
                                        `${title} → ${destFolder.name}`,
                                        'Janela movida de área de trabalho',
                                        destFolder.color,
                                        2.5
                                    );
                                } catch (_e) {}
                                renderDeck();
                            }
                        });
                        hoverBar.add_child(moveBtn);
                    }
                    thumbWrap.add_child(hoverBar);
                    card.add_child(thumbWrap);

                    // Revela barra de ações e botão fechar suavemente apenas no hover
                    card.connect('notify::hover', () => {
                        const hovered = card.hover;
                        xBtn.remove_all_transitions();
                        xBtn.ease({
                            opacity: hovered ? 255 : 0,
                            duration: 110,
                            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                        });
                        hoverBar.remove_all_transitions();
                        if (hovered) {
                            hoverBar.visible = true;
                            hoverBar.ease({
                                opacity: 255,
                                duration: 120,
                                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                            });
                        } else {
                            hoverBar.ease({
                                opacity: 0,
                                duration: 90,
                                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                                onComplete: () => {
                                    if (!card.hover && hoverBar.get_stage())
                                        hoverBar.visible = false;
                                },
                            });
                        }
                    });

                    strip.add_child(card);
                }
                bodyHost.add_child(scroll);
            }

            syncLayout();
            scheduleSyncLayout();
        };

        // Roda do mouse e touchpad (SMOOTH) sobre a barra de pílulas alternam rapidamente entre áreas
        segBar.connect('scroll-event', (_a, ev) => {
            const dir = ev.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
                delta = -1;
            } else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
                delta = 1;
            } else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [dx, dy] = ev.get_scroll_delta();
                const primary = Math.abs(dx) > Math.abs(dy) ? dx : dy;
                if (Math.abs(primary) > 0.22)
                    delta = primary > 0 ? 1 : -1;
            }
            if (!delta || sections.length <= 1)
                return Clutter.EVENT_PROPAGATE;
            const now = Date.now();
            if (now - this._lastScrollMs < 170)
                return Clutter.EVENT_STOP;
            this._lastScrollMs = now;
            const curPos = sections.findIndex(s => s.wsFolder.wsIdx === selectedWsIdx);
            const nextPos = ((curPos < 0 ? 0 : curPos) + delta + sections.length) % sections.length;
            selectedWsIdx = sections[nextPos].wsFolder.wsIdx;
            renderDeck();
            return Clutter.EVENT_STOP;
        });

        panel.connect('notify::allocation', syncLayout);
        renderDeck();

        let anim = animate;
        if (anim) {
            try {
                const st = St.Settings.get();
                anim = st.enable_animations &&
                    !(St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
            } catch (_e) {}
        }

        if (anim) {
            backdrop.opacity = 0;
            backdrop.ease({opacity: 255, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            panel.translation_x = -28;
            panel.opacity = 0;
            panel.ease({
                translation_x: 0,
                opacity: 255,
                duration: 210,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: syncLayout,
            });
        }

        this._capId = backdrop.connect('captured-event', (_s, ev) => {
            if (ev.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const sym = ev.get_key_symbol();
            if (sym === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            if (sym === Clutter.KEY_Left || sym === Clutter.KEY_Right) {
                if (sections.length > 1) {
                    const curPos = sections.findIndex(s => s.wsFolder.wsIdx === selectedWsIdx);
                    const step = sym === Clutter.KEY_Left ? -1 : 1;
                    const nextPos = ((curPos < 0 ? 0 : curPos) + step + sections.length) % sections.length;
                    selectedWsIdx = sections[nextPos].wsFolder.wsIdx;
                    renderDeck();
                }
                return Clutter.EVENT_STOP;
            }
            if (sym >= Clutter.KEY_1 && sym <= Clutter.KEY_9) {
                const idx = sym - Clutter.KEY_1;
                if (idx < sections.length) {
                    selectedWsIdx = sections[idx].wsFolder.wsIdx;
                    renderDeck();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    close(recordCooldown = true) {
        if (recordCooldown && this._backdrop)
            this._lastCloseMs = Date.now();
        if (this._layoutIdleId) {
            GLib.source_remove(this._layoutIdleId);
            this._layoutIdleId = 0;
        }
        this._clearWinSigs();
        if (this._capId && this._backdrop) {
            try { this._backdrop.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._backdrop) {
            try { Main.layoutManager.removeChrome(this._backdrop); } catch (_e) {}
            try { this._backdrop.destroy(); } catch (_e) {}
            this._backdrop = null;
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancelDwell();
        this.close(false);
        this._hcCornerSettings = null;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        if (this._sensor) {
            try { Main.layoutManager.removeChrome(this._sensor); } catch (_e) {}
            try { this._sensor.destroy(); } catch (_e) {}
            this._sensor = null;
        }
    }
}
