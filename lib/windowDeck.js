// Deck de Janelas (Faixa vertical na borda esquerda estilo macOS Stage Manager — ShellDeck):
// Acionado ao encostar o cursor no canto inferior esquerdo (via Cantos e Bordas ou sensor próprio),
// exibe 3 pílulas em vidro fosco (uma para cada área de trabalho: Pessoal, Estudo e Trabalho)
// com prévias ao vivo (Clutter.Clone), rolagem vertical nativa, clique do meio para fechar,
// troca direta de área e botões rápidos para mover janelas entre áreas de trabalho.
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

export class WindowDeckController {
    constructor(settings) {
        this._settings = settings;
        this._tracker = Shell.WindowTracker.get_default();
        this._sensor = null;
        this._dwellId = 0;
        this._backdrop = null;
        this._blurs = [];
        this._layoutIdleId = 0;
        this._capId = 0;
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
        global.display.connectObject('in-fullscreen-changed', () => this._syncSensor(), this);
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

    toggle() {
        if (this._backdrop)
            this.close();
        else
            this.open();
    }

    open(_unusedFilter = null, {animate = true} = {}) {
        this.close(false);
        if (this._destroyed || this._locked || Main.sessionMode.isLocked)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;

        const wm = global.workspace_manager;
        const activeWsIdx = wm.get_active_workspace_index();
        const allWsFolders = getAllWorkspaceFolders(this._settings);
        const usedWsIndices = new Set(allWsFolders.map(f => f.wsIdx));
        const sections = allWsFolders.map(wsFolder => {
            const isActive = wsFolder.wsIdx === activeWsIdx;
            const wins = this._getWindowsForWorkspace(wsFolder.wsIdx, isActive);
            return {wsFolder, isActive, wins};
        });
        // Inclui áreas extras (4ª, 5ª…) se forem a área atual ou tiverem janelas abertas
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
        const totalAvailH = Math.max(360, mon.height - topMargin - 20);
        const pillGap = 10;
        const emptyCount = sections.filter(s => s.wins.length === 0).length;
        const populatedCount = Math.max(1, sections.length - emptyCount);
        const reservedEmptyH = emptyCount * 74;
        const maxPopulatedPillH = Math.max(
            96,
            Math.floor((totalAvailH - reservedEmptyH - pillGap * (sections.length - 1)) / populatedCount)
        );
        const contentW = 276;
        const THUMB_W = 232;
        const THUMB_H = 122;

        const pillEntries = [];

        for (const sec of sections) {
            const {wsFolder, isActive, wins} = sec;
            const otherWorkspaces = allWsFolders.filter(f => f.profile !== wsFolder.profile);

            const pill = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: `sd-wdeck-panel sd-wdeck-ws-pill${isActive ? ' sd-wdeck-ws-active' : ''}${wins.length === 0 ? ' sd-wdeck-ws-empty' : ''}`,
                reactive: true,
            });
            const maxPillH = wins.length === 0 ? 74 : maxPopulatedPillH;
            const maxPillContentH = Math.max(54, maxPillH - 24);
            const activeBorder = isActive ? `border-color: ${wsFolder.color};` : '';
            pill.set_style(`width: ${contentW}px; max-height: ${maxPillContentH}px; ${activeBorder}`);

            // ── Cabeçalho da Pílula (clicável para trocar para esta área de trabalho) ──
            const hdrRow = new St.BoxLayout({
                style_class: 'sd-wdeck-hdr',
                y_align: Clutter.ActorAlign.CENTER,
            });

            const wsSwitchBtn = new St.Button({
                style_class: 'sd-wdeck-ws-hdr-btn',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const wsSwitchInner = new St.BoxLayout({
                style_class: 'sd-wdeck-ws-hdr-inner',
                y_align: Clutter.ActorAlign.CENTER,
            });
            wsSwitchInner.add_child(wsFolder.profile
                ? new St.Icon({
                    gicon: getProfileGIcon(this._settings, wsFolder.profile),
                    icon_size: 15,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `color: ${wsFolder.color};`,
                })
                : new St.Icon({
                    icon_name: 'focus-windows-symbolic',
                    icon_size: 15,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `color: ${wsFolder.color};`,
                }));
            wsSwitchInner.add_child(new St.Label({
                text: wsFolder.name,
                style_class: 'sd-wdeck-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (isActive) {
                wsSwitchInner.add_child(new St.Label({
                    text: 'Atual',
                    style_class: 'sd-wdeck-active-tag',
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `background-color: ${wsFolder.color};`,
                }));
            }
            const countLbl = new St.Label({
                text: String(wins.length),
                style_class: 'sd-wdeck-count-pill',
                y_align: Clutter.ActorAlign.CENTER,
            });
            wsSwitchInner.add_child(countLbl);
            wsSwitchBtn.set_child(wsSwitchInner);
            wsSwitchBtn.connect('clicked', () => {
                this.close();
                if (wsFolder.profile)
                    switchToProfileWorkspace(this._settings, wsFolder.profile);
                else
                    wm.get_workspace_by_index(wsFolder.wsIdx)?.activate(global.get_current_time());
            });
            hdrRow.add_child(wsSwitchBtn);

            if (wins.length > 0) {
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
                    if (isActive)
                        this.close();
                });
                hdrRow.add_child(deskBtn);
            }
            pill.add_child(hdrRow);

            // ── Corpo da Pílula: miniaturas ao vivo ou estado compacto ──
            if (wins.length === 0) {
                const emptyBtn = new St.Button({
                    style_class: 'sd-wdeck-empty-btn',
                    label: isActive ? 'Nenhuma janela aberta aqui' : `Sem janelas · Ir para ${wsFolder.name}`,
                    x_expand: true,
                });
                emptyBtn.connect('clicked', () => {
                    this.close();
                    if (!isActive) {
                        if (wsFolder.profile)
                            switchToProfileWorkspace(this._settings, wsFolder.profile);
                        else
                            wm.get_workspace_by_index(wsFolder.wsIdx)?.activate(global.get_current_time());
                    }
                });
                pill.add_child(emptyBtn);
            } else {
                const scroll = new St.ScrollView({
                    style_class: 'sd-wdeck-scroll',
                    hscrollbar_policy: St.PolicyType.NEVER,
                    vscrollbar_policy: St.PolicyType.AUTOMATIC,
                    overlay_scrollbars: true,
                    x_expand: true,
                });
                const strip = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'sd-wdeck-strip',
                });
                scroll.set_child(strip);

                for (const w of wins) {
                    const app = this._tracker?.get_window_app?.(w);
                    const card = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: `sd-wdeck-card${w.has_focus() ? ' active' : ''}${w.minimized ? ' minimized' : ''}`,
                        reactive: true,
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
                        const ico = app.create_icon_texture(16);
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
                        style_class: 'sd-dock-preview-close',
                        child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 11}),
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    xBtn.connect('clicked', () => {
                        if (w.get_compositor_private?.())
                            w.delete(global.get_current_time());
                    });
                    top.add_child(xBtn);
                    card.add_child(top);

                    const unmanId = w.connect('unmanaged', () => {
                        if (!card.get_stage())
                            return;
                        card.destroy();
                        const rem = strip.get_stage() ? strip.get_n_children() : 0;
                        if (countLbl.get_stage())
                            countLbl.text = String(rem);
                        if (rem === 0 && !this._destroyed && this._backdrop)
                            this.open(null, {animate: false});
                    });
                    this._winSigs.push([w, unmanId]);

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
                        thumb = app ? app.create_icon_texture(52) : new St.Icon({icon_name: 'application-x-executable-symbolic', icon_size: 52});

                    const thumbBtn = new St.Button({
                        style_class: 'sd-dock-preview-thumb',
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
                    card.add_child(thumbBtn);

                    // Micro-ações rápidas + mover janela para outra área de trabalho
                    const actBar = new St.BoxLayout({style_class: 'sd-preview-act-bar', x_align: Clutter.ActorAlign.CENTER});
                    const mkAct = (iconName, tip, cb) => {
                        const b = new St.Button({
                            style_class: 'sd-preview-act-btn',
                            accessible_name: tip,
                            child: new St.Icon({icon_name: iconName, icon_size: 12}),
                        });
                        b.connect('clicked', () => {
                            this.close();
                            cb();
                        });
                        return b;
                    };
                    actBar.add_child(mkAct('view-pin-symbolic', 'Fixar no topo', () =>
                        global._shelldeck?.windowPinPip?.toggleWindowPin?.(w)));
                    actBar.add_child(mkAct('go-last-symbolic', 'Guardar na borda', () =>
                        global._shelldeck?.edgeStash?.stashWindow?.(w)));
                    actBar.add_child(mkAct('object-flip-horizontal-symbolic', 'Metade esquerda', () =>
                        snapWindowHalf(w, 'left')));
                    actBar.add_child(mkAct('go-next-symbolic', 'Metade direita', () =>
                        snapWindowHalf(w, 'right')));

                    // Botões diretos para enviar a janela para qualquer uma das outras 2 áreas
                    for (const destFolder of otherWorkspaces) {
                        const moveBtn = new St.Button({
                            style_class: 'sd-wdeck-move-btn',
                            accessible_name: `Mover para ${destFolder.name}`,
                            style: `border-color: ${destFolder.color};`,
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
                                this.open(null, {animate: false});
                            }
                        });
                        actBar.add_child(moveBtn);
                    }

                    card.add_child(actBar);
                    strip.add_child(card);
                }
                pill.add_child(scroll);
            }

            // Adiciona cada pílula diretamente ao backdrop (sem BoxLayout) para que o RoundedBlur
            // insira seu fundo/brilho no backdrop com coordenadas exatas e sem inflar o layout.
            backdrop.add_child(pill);
            const blur = new RoundedBlur(pill, 22);
            pillEntries.push({pill, blur, maxPillH});
        }

        Main.layoutManager.addTopChrome(backdrop, {affectsStruts: false, trackFullscreen: true});

        const syncAllLayouts = () => {
            if (!backdrop.get_stage())
                return;
            const measured = pillEntries.map(entry => {
                const {pill, maxPillH} = entry;
                if (!pill.get_stage())
                    return {...entry, w: contentW, h: 0};
                const [, pw] = pill.get_preferred_width(-1);
                const [, ph] = pill.get_preferred_height(contentW + 30);
                const finalW = Math.max(contentW, Math.round(pill.width || pw));
                const finalH = Math.min(maxPillH, Math.max(1, Math.round(pill.height || ph)));
                return {...entry, w: finalW, h: finalH};
            });
            const totalH = measured.reduce((acc, m) => acc + m.h, 0) + pillGap * Math.max(0, measured.length - 1);
            let curY = Math.round(topMargin + Math.max(0, (totalAvailH - totalH) / 2));
            const px = 16;

            for (const m of measured) {
                if (!m.pill.get_stage() || m.h <= 0)
                    continue;
                m.pill.set_position(px, curY);
                m.blur.layout(px, curY, m.w, m.h);
                curY += m.h + pillGap;
            }
        };

        for (const {pill} of pillEntries)
            pill.connect('notify::allocation', syncAllLayouts);
        syncAllLayouts();
        this._layoutIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._layoutIdleId = 0;
            syncAllLayouts();
            return GLib.SOURCE_REMOVE;
        });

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
            pillEntries.forEach(({pill}, idx) => {
                pill.translation_x = -30;
                pill.opacity = 0;
                pill.ease({
                    translation_x: 0,
                    opacity: 255,
                    delay: idx * 45,
                    duration: 220,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: syncAllLayouts,
                });
            });
        }

        this._capId = global.stage.connect('captured-event', (_s, ev) => {
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._backdrop = backdrop;
        this._blurs = pillEntries.map(e => e.blur);
    }

    close(recordCooldown = true) {
        if (recordCooldown && this._backdrop)
            this._lastCloseMs = Date.now();
        if (this._layoutIdleId) {
            GLib.source_remove(this._layoutIdleId);
            this._layoutIdleId = 0;
        }
        for (const [w, sigId] of this._winSigs.splice(0)) {
            try { w.disconnect(sigId); } catch (_e) {}
        }
        if (this._capId) {
            try { global.stage.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        for (const blur of this._blurs.splice(0)) {
            try { blur.destroy(); } catch (_e) {}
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
