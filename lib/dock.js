// Dock nativa do ShellDeck (gnome-blur):
// Apps fixados + abertos, Stacks (Downloads), Drop Zone do Celular (Taildrop) ao lado
// esquerdo da Lixeira Inteligente, menu de contexto e Intellihide suave.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {RoundedBlur} from './blur.js';
import {
    addAppToFolder,
    getAllWorkspaceFolders,
    getDynamicWorkspaceFolders,
    getWorkspaceAppIds,
    readAppFolders,
    removeAppFromFolder,
    setWorkspaceAppIds,
    syncLegacyFoldersAndWsFavs,
} from './appFoldersStore.js';
import {
    activateFolderContext,
    activateWindowReliably,
    buildFolderPopoverContent,
    buildFolderSquircle,
    clearIsolatedWindows,
    destroyBackgroundLauncher,
    hasIsolatedWindows,
    restoreIsolatedWindows,
    switchToProfileWorkspace,
} from './appFoldersUi.js';
import {AppAudioController, AppExposeOverlay, UnityProgressTracker, createIconOverlayCanvas, snapWindowHalf} from './dockInteractive.js';
import {buildStackGridView, createStackFanCanvas, createUtilPileCanvas, scanStackMetaAsync} from './dockUtilUi.js';
import {attachFileDrag} from './fileDrag.js';
import {attachQuickLook, closeQuickLook, isPointInQuickLook} from './quickLook.js';
import {GEMINI_ANIM_STYLES} from './geminiOverlay.js';
import {getProfileMeta, getWorkspaceProfile} from './profilesStore.js';
import {
    DOWNLOADS_STACK_KEY,
    STACK_ICONS,
    defaultStackIcon,
    getCustomStackIcon,
    resolveStackIcon,
    saveStackIcon,
} from './stackIcons.js';

const PARTIAL_DL = /\.(part|crdownload|download|opdownload|aria2)$/i;
const BOTTOM_MARGIN = 10;

function formatBytes(n) {
    if (!Number.isFinite(n) || n < 0)
        return '';
    if (n < 1024)
        return `${n} B`;
    if (n < 1024 * 1024)
        return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024)
        return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function readDragPaths() {
    return new Promise(resolve => {
        try {
            const sel = global.display.get_selection();
            const stream = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, 'text/uri-list', 65536, stream, null, (_s, res) => {
                try {
                    sel.transfer_finish(res);
                    stream.close(null);
                    const bytes = stream.steal_as_bytes();
                    const text = new TextDecoder().decode(bytes.get_data());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#'))
                        .map(u => {
                            try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                        })
                        .filter(Boolean);
                    resolve(paths);
                } catch (_e) {
                    resolve([]);
                }
            });
        } catch (_e) {
            resolve([]);
        }
    });
}

function runCmdAsync(argv, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
        let timer = 0;
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            if (timeoutMs > 0) {
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    timer = 0;
                    try { proc.force_exit(); } catch (_e) {}
                    reject(new Error('Tempo limite excedido'));
                    return GLib.SOURCE_REMOVE;
                });
            }
            proc.communicate_utf8_async(null, null, (p, res) => {
                if (timer) {
                    GLib.source_remove(timer);
                    timer = 0;
                }
                try {
                    const [, out, err] = p.communicate_utf8_finish(res);
                    if (p.get_successful())
                        resolve(out ?? '');
                    else
                        reject(new Error((err || out || 'erro').trim()));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (timer) GLib.source_remove(timer);
            reject(e);
        }
    });
}

export class ShellDeckDock {
    constructor(settings, onOpenPhone = null, onSendPhoneFiles = null, getGemini = null) {
        this._settings = settings;
        this._onOpenPhone = onOpenPhone;
        this._onSendPhoneFiles = onSendPhoneFiles;
        this._getGemini = getGemini;
        this._geminiListener = null;
        this._geminiPulseId = 0;
        this._destroyed = false;
        this._hidden = false;
        this._hoverDock = false;
        this._popover = null;
        this._tooltip = null;
        this._dropHint = null;
        this._dropAura = null;
        this._dropAuraId = 0;
        this._dlPartials = new Set();
        this._dlKnown = new Set();
        this._dlKnownMtimes = new Map();
        this._dlFlewFor = new Set();
        this._lastDlFlyAt = 0;
        this._dlFlying = false;
        this._dlFlyExpanded = false;
        this._dlFlyStartId = 0;
        this._dlHasFiles = false;
        this._dlAnimPhase = 0;
        this._dlAnimId = 0;
        this._dlPollId = 0;
        this._dlScanId = 0;
        this._dlMon = null;
        this._trashCount = 0;
        this._rebuildId = 0;
        this._hideCheckId = 0;
        this._edgeDwellId = 0;
        this._barrier = null;
        this._pressure = null;
        this._dnd = null;
        this._dndActive = false;
        this._dndFiles = null;
        this._dndFetching = false;
        this._dndPendingTarget = null;
        this._dragHover = null;
        this._overviewDragging = false;
        this._dockInternalDrag = false;
        this._pendingRebuildAfterDrag = false;
        this._draggedDockBtn = null;
        this._pinLine = null;
        this._pinLeaveId = 0;
        this._pinHintKey = null;
        this._pinHoverPill = null;
        this._pinSlotIndex = null;
        this._pinDropCatcher = null;
        this._pinCatcherIdleId = 0;
        this._appPinDragMonitor = null;
        this._blur2 = null;
        this._blurWs = null;
        this._mainBlurActor = null;
        this._lastWsIdx = null;
        this._utilTray = null;
        this._utilPileBtn = null;
        this._utilPileOuter = null;
        this._utilPileCanvas = null;
        this._utilPileWrap = null;
        this._utilPileIcon = null;
        this._utilPileGrid = null;
        this._utilPileMiniCells = [];
        this._utilPileDot = null;
        this._utilPileBadge = null;
        this._utilExpanded = false;
        this._utilAnchorX = null;
        this._utilExpandTimer = 0;
        this._utilCollapseTimer = 0;
        this._utilScrollIdx = -1;
        this._utilScrollResetTimer = 0;
        this._utilFanPop = null;
        this._utilFanBlur = null;
        this._utilFanHover = false;
        this._utilIslandHover = false;
        this._pendingWsSlideDir = 0;
        this._wsSweep = null;
        this._wsSweepId = 0;
        this._previewBox = null;
        this._previewApp = null;
        this._previewShowId = 0;
        this._previewHideId = 0;
        this._previewHover = false;
        this._lastScrollMs = 0;
        this._bounceUntil = new Map();
        this._trackedSources = new Set();
        this._notifCounts = new Map();
    }

    _hideNativeDash() {
        const dash = Main.overview.dash;
        if (!dash)
            return;
        this._nativeDash = dash;
        const suppress = () => {
            if (this._destroyed)
                return;
            dash.opacity = 0;
            dash.reactive = false;
            dash.set_height(0);
        };
        suppress();
        Main.overview.connectObject('showing', suppress, this);
    }

    _restoreNativeDash() {
        if (!this._nativeDash)
            return;
        try { this._nativeDash.disconnectObject(this); } catch (_e) {}
        this._nativeDash.set_height(-1);
        this._nativeDash.reactive = true;
        this._nativeDash.opacity = 255;
        this._nativeDash.show();
        this._nativeDash = null;
    }

    _destroyBarrier() {
        if (this._barrier && this._pressure) {
            try { this._pressure.removeBarrier(this._barrier); } catch (_e) {}
        }
        if (this._barrier) {
            try { this._barrier.disconnectObject(this); } catch (_e) {}
            try { this._barrier.destroy(); } catch (_e) {}
            this._barrier = null;
        }
        if (this._pressure) {
            try { this._pressure.disconnectObject(this); } catch (_e) {}
            try { this._pressure.destroy(); } catch (_e) {}
            this._pressure = null;
        }
    }

    _iconSize() {
        return Math.max(32, Math.min(64, this._settings.get_int('dock-icon-size') || 48));
    }

    _updateBarrier(x1, x2, y) {
        this._destroyBarrier();
        const threshold = this._settings.get_int('dock-barrier-threshold');
        if (threshold <= 0 || x2 - x1 < 40)
            return;
        try {
            // Barreira magnética suave APENAS na largura da dock:
            // segura levemente o ponteiro para revelar a dock; empurrando um pouco mais,
            // libera para passar ao monitor de baixo. Fora da dock o mouse passa livre!
            this._pressure = new Layout.PressureBarrier(
                threshold, 500, Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._barrier = new Meta.Barrier({
                backend: global.backend,
                x1: Math.round(x1),
                y1: Math.round(y),
                x2: Math.round(x2),
                y2: Math.round(y),
                directions: Meta.BarrierDirection.NEGATIVE_Y,
            });
            this._barrier.connectObject('hit', () => {
                if (this._destroyed)
                    return;
                this._setHidden(false);
                this._scheduleHideCheck(1500);
            }, this);
            this._pressure.connectObject('trigger', () => {
                // usuário empurrou com intenção para o monitor de baixo: esconde a dock
                this._hoverDock = false;
                this._scheduleHideCheck(120);
            }, this);
            this._pressure.addBarrier(this._barrier);
        } catch (e) {
            console.error(`[meny] dock barrier: ${e.message}`);
            this._destroyBarrier();
        }
    }

    enable() {
        this._appSys = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._favs = AppFavorites.getAppFavorites();

        // Oculta a dock padrão do GNOME (inclusive no Overview e Visão de Apps)
        this._hideNativeDash();

        // Container da dock flutuante (em layoutManager.addChrome com trackFullscreen: false
        // para que o arquivo arrastado no Wayland passe SEMPRE por cima da dock!)
        this._box = new St.BoxLayout({
            style_class: 'sd-dock',
            reactive: true,
        });
        Main.layoutManager.addChrome(this._box, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        // Desfoque real arredondado (cria blur das ilhas extras sob demanda para poupar VRAM/shaders)
        this._blur = this._createDockBlur();
        this._blurWs = null;
        this._blur2 = null;
        this._box.connectObject(
            'notify::visible', () => this._syncBlursVisibility(),
            'notify::allocation', () => this._scheduleSyncPosition(),
            this);

        // Faixa fina (3px) APENAS na largura da dock para revelar quando não há barreira ativa
        this._edge = new St.Widget({
            reactive: true,
            opacity: 0,
        });
        this._edge.connect('enter-event', () => {
            this._hoverDock = true;
            this._setHidden(false);
            return Clutter.EVENT_PROPAGATE;
        });
        this._edge.connect('leave-event', () => {
            this._hoverDock = false;
            this._scheduleHideCheck(450);
            return Clutter.EVENT_PROPAGATE;
        });
        Main.layoutManager.addChrome(this._edge, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._box.connect('enter-event', () => {
            this._hoverDock = true;
            this._setHidden(false);
            return Clutter.EVENT_PROPAGATE;
        });
        this._box.connect('motion-event', (_a, ev) => {
            this._onDockMotion(ev);
            return Clutter.EVENT_PROPAGATE;
        });
        this._box.connect('leave-event', () => {
            this._hoverDock = false;
            this._hideTooltip();
            this._resetMagnify();
            this._schedulePreviewHide(240);
            this._scheduleHideCheck(350);
            return Clutter.EVENT_PROPAGATE;
        });
        this._box.connect('scroll-event', (_a, ev) => this._onDockScroll(ev));

        // Estrutura modular: [Ilha Workspaces] | [Ilha Apps] | [Ilha Utilitários]
        this._wsIsland = new St.BoxLayout({style_class: 'sd-dock-group', y_align: Clutter.ActorAlign.FILL});
        this._wsBox = new St.BoxLayout({style_class: 'sd-dock-ws-box', y_align: Clutter.ActorAlign.CENTER, y_expand: true});
        this._wsIsland.add_child(this._wsBox);
        this._wsSep = new St.Widget({style_class: 'sd-dock-sep', y_align: Clutter.ActorAlign.CENTER});

        this._appsIsland = new St.BoxLayout({style_class: 'sd-dock-group'});
        this._appsBox = new St.BoxLayout({style_class: 'sd-dock-group'});

        this._foldersSep = new St.Widget({style_class: 'sd-dock-sep', y_align: Clutter.ActorAlign.CENTER, visible: false});
        this._foldersIsland = new St.BoxLayout({style_class: 'sd-dock-group', visible: false});
        this._foldersBox = new St.BoxLayout({style_class: 'sd-dock-group'});
        this._foldersIsland.add_child(this._foldersBox);

        this._sep = new St.Widget({style_class: 'sd-dock-sep', y_align: Clutter.ActorAlign.CENTER});

        this._utilIsland = new St.BoxLayout({style_class: 'sd-dock-group', reactive: true});
        this._utilTray = new St.BoxLayout({style_class: 'sd-dock-group sd-util-tray', reactive: true});
        this._appletsBox = this._utilTray;
        this._customStacksBox = new St.BoxLayout({style_class: 'sd-dock-group'});
        this._utilTray.add_child(this._customStacksBox);
        this._utilIsland.add_child(this._utilTray);

        this._utilIsland.connect('enter-event', () => {
            this._utilIslandHover = true;
            this._cancelUtilCollapse();
            return Clutter.EVENT_PROPAGATE;
        });
        this._utilIsland.connect('leave-event', () => {
            this._utilIslandHover = false;
            if (this._utilExpandTimer) {
                GLib.source_remove(this._utilExpandTimer);
                this._utilExpandTimer = 0;
            }
            this._scheduleUtilCollapse(380);
            return Clutter.EVENT_PROPAGATE;
        });
        this._utilIsland.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            const target = global.stage.get_event_actor(ev);
            if (target === this._utilIsland || target === this._utilTray ||
                target === this._appletsBox || target === this._customStacksBox) {
                this._hideTooltip();
                this._openAddStackPopover(this._utilIsland);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._mergedWrap = new St.BoxLayout({style_class: 'sd-dock-group'});

        this._appsGridBtn = this._makeDockBtn('view-app-grid-symbolic', 'Aplicativos', () => {
            this._closePopover();
            this._closePreview();
            Main.overview.showApps();
        }, null, this._iconSize());

        this._appsIsland.add_child(this._appsGridBtn);
        this._appsIsland.add_child(this._appsBox);

        for (const island of [this._wsIsland, this._appsIsland, this._foldersIsland, this._utilIsland, this._mergedWrap]) {
            island.connectObject('notify::allocation', () => {
                if (this._isAnySplit()) this._scheduleSyncPosition();
            }, this);
        }

        this._lastWsIdx = global.workspace_manager.get_active_workspace_index();

        this._buildDockApplets();
        this._buildUtilPileButton();
        this._applyIslandMode();
        this._applyUtilStyle();
        this._applyUtilLayout();
        this._rebuildWorkspaces();
        this._rebuildCustomStacks();
        this._syncDockItemsVisibility();
        this._setupNotificationBadges();
        this._setupDownloadsMonitor();
        this._setupTrashMonitor();
        this._setupGalaxyLive();
        this._setupDnd();
        this._setupAppPinDnd();
        this._appAudio = new AppAudioController();
        this._appExpose = new AppExposeOverlay(this._appAudio);
        this._unityProgress = new UnityProgressTracker(() => {
            this._syncUnityProgress();
            this._refreshNotifBadges();
        });
        this._unityProgress.enable();
        this._springHoverId = 0;
        this._springHoverAppId = null;
        this._springActivatedAppId = null;
        this._arrivedRebuildId = 0;
        syncLegacyFoldersAndWsFavs(this._settings, this._favs.getFavorites().map(a => a.get_id()));
        this._rebuildApps();
        this._stackMetaTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 60, () => {
            if (this._destroyed) {
                this._stackMetaTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (!this._hidden && !Main.sessionMode.isLocked)
                this._refreshCustomStacksMeta();
            return GLib.SOURCE_CONTINUE;
        });

        // Sinais de aplicativos, favoritos e janelas
        this._appSys.connectObject('app-state-changed', () => {
            this._unityProgress?.pruneNotRunning(this._appSys.get_running().map(a => a.get_id()));
            this._scheduleRebuild();
        }, this);
        this._favs.connectObject('changed', () => this._scheduleRebuild(), this);
        this._tracker.connectObject(
            'notify::focus-app', () => this._refreshFocusAndDots(),
            'tracked-windows-changed', () => {
                if (this._settings.get_boolean('dock-per-workspace'))
                    this._scheduleRebuild();
                else
                    this._refreshFocusAndDots();
            },
            this);
        global.display.connectObject(
            'notify::focus-window', () => {
                this._refreshFocusAndDots();
                this._scheduleHideCheck(120);
            },
            'window-created', () => {
                if (this._settings.get_boolean('dock-per-workspace'))
                    this._scheduleRebuild();
                else
                    this._refreshFocusAndDots();
                this._scheduleHideCheck(120);
            },
            'restacked', () => this._scheduleHideCheck(120),
            'in-fullscreen-changed', () => this._scheduleHideCheck(60),
            this);
        global.window_manager.connectObject(
            'destroy', () => {
                if (this._settings.get_boolean('dock-per-workspace'))
                    this._scheduleRebuild();
                else
                    this._refreshFocusAndDots();
                this._scheduleHideCheck(120);
            },
            this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                const newIdx = global.workspace_manager.get_active_workspace_index();
                const oldIdx = this._lastWsIdx ?? newIdx;
                this._lastWsIdx = newIdx;
                const dir = newIdx === oldIdx ? 0 : (newIdx > oldIdx ? 1 : -1);
                this._onWorkspaceSwitched(dir, newIdx);
            },
            'notify::n-workspaces', () => this._rebuildWorkspaces(),
            this);
        Main.layoutManager.connectObject('monitors-changed', () => this._layout(), this);
        Main.overview.connectObject(
            'showing', () => { this._closePopover(); this._closePreview(); this._appExpose?.close(); this._collapseUtilStack(true); this._setHidden(false); },
            'hidden', () => this._scheduleHideCheck(200),
            'item-drag-begin', () => {
                this._overviewDragging = true;
                this._closePopover();
                this._closePreview();
                this._resetMagnify();
                this._setHidden(false);
                this._showPinDropCatcher();
            },
            'item-drag-end', () => {
                this._overviewDragging = false;
                this._hidePinDropCatcher();
                this._clearPinHover();
                this._scheduleHideCheck(250);
            },
            'item-drag-cancelled', () => {
                this._overviewDragging = false;
                this._hidePinDropCatcher();
                this._clearPinHover();
                this._scheduleHideCheck(250);
            },
            this);
        this._settings.connectObject(
            'changed::dock-intellihide', () => this._scheduleHideCheck(50),
            'changed::dock-barrier-threshold', () => {
                if (this._dockRect) {
                    const mon = Main.layoutManager.primaryMonitor;
                    if (mon)
                        this._updateBarrier(this._dockRect.x, this._dockRect.x + this._dockRect.w, mon.y + mon.height);
                }
            },
            'changed::dock-icon-size', () => {
                this._applySizes();
                this._rebuildCustomStacks();
                this._scheduleRebuild();
            },
            'changed::dock-show-apps', () => this._syncDockItemsVisibility(),
            'changed::dock-show-downloads', () => this._syncDockItemsVisibility(),
            'changed::dock-show-phone', () => this._syncDockItemsVisibility(),
            'changed::dock-show-landrop', () => this._syncDockItemsVisibility(),
            'changed::dock-show-trash', () => this._syncDockItemsVisibility(),
            'changed::dock-show-gemini', () => this._syncDockItemsVisibility(),
            'changed::drop-shelf-enabled', () => { this._syncDockItemsVisibility(); this._layout(); },
            'changed::dock-show-workspaces', () => this._rebuildWorkspaces(),
            'changed::workspace-profiles', () => {
                this._rebuildWorkspaces();
                this._scheduleRebuild();
            },
            'changed::dock-app-folders', () => this._scheduleRebuild(),
            'changed::dock-split-islands', () => { this._applyIslandMode(); this._applyUtilStyle(); },
            'changed::dock-split-workspaces', () => { this._applyIslandMode(); this._applyUtilStyle(); },
            'changed::dock-util-style', () => this._applyUtilStyle(),
            'changed::dock-util-layout', () => this._applyUtilLayout(),
            'changed::dock-util-keep-gemini', () => this._applyUtilLayout(),
            'changed::dock-util-liquid-glass', () => this._applyUtilStyle(),
            'changed::dock-magnify', () => {
                if (this._settings.get_int('dock-magnify') === 0)
                    this._resetMagnify();
            },
            'changed::dock-previews', () => {
                if (!this._settings.get_boolean('dock-previews'))
                    this._closePreview();
            },
            'changed::dock-per-workspace', () => this._scheduleRebuild(),
            'changed::dock-workspace-favs', () => this._scheduleRebuild(),
            'changed::dock-custom-stacks', () => {
                this._rebuildCustomStacks();
                this._syncDockItemsVisibility();
            },
            'changed::dock-stack-icons', () => {
                this._syncDownloadsStackIcon();
                this._rebuildCustomStacks();
            },
            'changed::dock-show-badges', () => this._refreshNotifBadges(),
            this);

        // Fecha popover/prévia ao clicar fora ou apertar Esc
        global.stage.connectObject('captured-event', (_s, event) => {
            if (!this._popover && !this._previewBox)
                return Clutter.EVENT_PROPAGATE;
            const type = event.type();
            if (type === Clutter.EventType.KEY_PRESS && event.get_key_symbol() === Clutter.KEY_Escape) {
                this._closePopover();
                this._closePreview();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS) {
                const [ex, ey] = event.get_coords();
                if (this._popover && !isPointInQuickLook(ex, ey)) {
                    const [px, py] = this._popover.get_transformed_position();
                    const [pw, ph] = this._popover.get_transformed_size();
                    if (ex < px || ex > px + pw || ey < py || ey > py + ph)
                        this._closePopover();
                }
                if (this._previewBox) {
                    const [px, py] = this._previewBox.get_transformed_position();
                    const [pw, ph] = this._previewBox.get_transformed_size();
                    if (ex < px || ex > px + pw || ey < py || ey > py + ph)
                        this._closePreview();
                }
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);

        this._layout();
        this._scheduleHideCheck(400);
    }

    _applySizes() {
        const sz = this._iconSize();
        const style = this._settings?.get_string('dock-util-style') || 'squircles';
        const sys = Math.round(sz * (style === 'minimal' ? 0.68 : 0.56));
        if (this._downloadsBtn) {
            this._dlOuter?.set_size(sz, sz);
            this._dlFan?.set_size(sz, sz);
            this._dlWrap?.set_size(sz, sz);
            this._dlRing?.set_size(sz, sz);
            if (this._dlIcon) this._dlIcon.icon_size = sys;
        }
        if (this._phoneBtn) {
            this._phoneBtn._dockWrap?.set_size(sz, sz);
            this._phoneBatCanvas?.set_size(sz, sz);
            if (this._phoneBtn._dockIcon) this._phoneBtn._dockIcon.icon_size = sys;
        }
        if (this._lanDropBtn) {
            this._lanDropBtn._dockWrap?.set_size(sz, sz);
            if (this._lanDropBtn._dockIcon) this._lanDropBtn._dockIcon.icon_size = sys;
        }
        if (this._shelfBtn) {
            this._shelfWrap?.set_size(sz, sz);
            if (this._shelfIcon) this._shelfIcon.icon_size = sys;
        }
        if (this._appsGridBtn) {
            this._appsGridBtn._dockWrap?.set_size(sz, sz);
            if (this._appsGridBtn._dockIcon) this._appsGridBtn._dockIcon.icon_size = sz;
        }
        if (this._trashBtn) {
            this._trashWrap?.set_size(sz, sz);
            if (this._trashIcon) this._trashIcon.icon_size = sys;
        }
        if (this._geminiBtn) {
            this._geminiWrap?.set_size(sz, sz);
            if (this._geminiIcon) this._geminiIcon.icon_size = sys;
        }
        if (this._utilPileBtn) {
            this._utilPileOuter?.set_size(sz, sz);
            this._utilPileCanvas?.set_size(sz + 16, sz + 16);
            this._utilPileWrap?.set_size(sz, sz);
            if (this._utilPileIcon) this._utilPileIcon.icon_size = sys;
            const cell = Math.max(12, Math.floor((sz - 14) / 2));
            const miniIc = Math.max(9, Math.round(cell * 0.68));
            for (const c of this._utilPileMiniCells ?? []) {
                c.box?.set_size(cell, cell);
                if (c.icon) c.icon.icon_size = miniIc;
            }
        }
        for (const c of this._customStacksBox?.get_children?.() ?? []) {
            c._dockWrap?.set_size(sz, sz);
            if (c._dockIcon) c._dockIcon.icon_size = sys;
        }
    }

    _applyUtilStyle() {
        if (this._destroyed || !this._utilIsland)
            return;
        const style = this._settings.get_string('dock-util-style') || 'squircles';
        const liquid = this._settings.get_boolean('dock-util-liquid-glass');

        for (const cls of ['sd-util-style-squircles', 'sd-util-style-minimal', 'sd-util-style-solid'])
            this._utilIsland.remove_style_class_name(cls);
        this._utilIsland.add_style_class_name(`sd-util-style-${style}`);

        for (const actor of [this._utilIsland, this._wsIsland, this._appsIsland, this._foldersIsland, this._mergedWrap, this._box]) {
            if (!actor) continue;
            if (liquid) actor.add_style_class_name('sd-dock-liquid');
            else actor.remove_style_class_name('sd-dock-liquid');
        }
        this._applySizes();
        this._syncDockItemsVisibility();
    }

    bindDropShelf(dropShelf) {
        this._unsubShelf?.();
        this._unsubShelf = null;
        if (!dropShelf?.subscribe) return;
        this._shelfRef = dropShelf;
        this._unsubShelf = dropShelf.subscribe(count => {
            if (this._destroyed) return;
            this._shelfCount = count;
            if (this._shelfBadge) {
                this._shelfBadge.text = count > 99 ? '99+' : String(count);
                this._shelfBadge.visible = count > 0;
            }
            this._syncDockItemsVisibility();
            this._refreshUtilPileVisual();
            if (this._shelfIdleId) {
                GLib.source_remove(this._shelfIdleId);
                this._shelfIdleId = 0;
            }
            this._shelfIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._shelfIdleId = 0;
                if (!this._destroyed) this._layout();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _setupGalaxyLive() {
        this._s26State = {connected: false, battery: -1};
        const hub = global._shelldeck?.galaxy;
        if (!hub?.subscribe) return;
        const applyState = st => {
            if (this._destroyed) return;
            const s26 = st?.s26 ?? {};
            const battery = (typeof s26.battery === 'number' && Number.isFinite(s26.battery) && s26.battery >= 0)
                ? Math.round(s26.battery)
                : -1;
            const connected = Boolean(s26.connected);
            this._s26State = {connected, battery};
            if (this._phoneDot)
                this._phoneDot.visible = connected;
            if (this._phoneBatCanvas) {
                this._phoneBatCanvas.visible = battery >= 0;
                this._phoneBatCanvas.queue_repaint();
            }
            if (this._phoneWrap) {
                if (connected) this._phoneWrap.add_style_class_name('sd-util-phone-online');
                else this._phoneWrap.remove_style_class_name('sd-util-phone-online');
            }
            this._refreshUtilPileVisual();
        };
        this._unsubGalaxy = hub.subscribe(applyState);
        applyState(hub.state);
    }

    _isSplitIslands() {
        return this._settings?.get_boolean('dock-split-islands') ?? false;
    }

    _isSplitWorkspaces() {
        return this._settings?.get_boolean('dock-split-workspaces') ?? false;
    }

    _isAnySplit() {
        return this._isSplitIslands() || this._isSplitWorkspaces();
    }

    _createDockBlur() {
        if (!this._box?.get_parent())
            return null;
        const bl = new RoundedBlur(this._box, 22);
        this._box.bind_property('translation-x', bl._root, 'translation-x', 0);
        this._box.bind_property('translation-y', bl._root, 'translation-y', 0);
        return bl;
    }

    _syncBlursVisibility() {
        const vis = !!this._box?.visible;
        if (this._blur?._root)
            this._blur._root.visible = vis;

        const needWs = this._isSplitWorkspaces() && !!this._wsIsland?.visible;
        if (!needWs && this._blurWs) {
            this._blurWs.destroy();
            this._blurWs = null;
        } else if (this._blurWs?._root) {
            this._blurWs._root.visible = vis && needWs;
        }

        const needFolders = this._isSplitIslands() && !!this._foldersIsland?.visible;
        if (!needFolders && this._blurFolders) {
            this._blurFolders.destroy();
            this._blurFolders = null;
        } else if (this._blurFolders?._root) {
            this._blurFolders._root.visible = vis && needFolders;
        }

        const needUtil = this._isSplitIslands() && !!this._utilIsland?.visible;
        if (!needUtil && this._blur2) {
            this._blur2.destroy();
            this._blur2 = null;
        } else if (this._blur2?._root) {
            this._blur2._root.visible = vis && needUtil;
        }
    }

    _applyIslandMode() {
        if (!this._box || !this._wsIsland || !this._appsIsland || !this._foldersIsland || !this._utilIsland || !this._mergedWrap)
            return;
        const splitWs = this._isSplitWorkspaces();
        const splitUtil = this._isSplitIslands();
        const anySplit = splitWs || splitUtil;

        // Desanexa com segurança antes de reagrupar no layout escolhido
        for (const c of [this._wsIsland, this._wsSep, this._appsIsland, this._foldersSep, this._foldersIsland, this._sep, this._utilIsland, this._mergedWrap])
            c.get_parent()?.remove_child(c);

        this._box.style_class = anySplit ? 'sd-dock-split-wrap' : 'sd-dock';
        this._wsIsland.style_class = splitWs ? 'sd-dock sd-dock-island sd-dock-ws-island' : 'sd-dock-group';
        this._foldersIsland.style_class = splitUtil ? 'sd-dock sd-dock-island sd-dock-folders-island' : 'sd-dock-group';
        this._utilIsland.style_class = splitUtil ? 'sd-dock sd-dock-island' : 'sd-dock-group';
        this._appsIsland.style_class = (splitWs && splitUtil) ? 'sd-dock sd-dock-island' : 'sd-dock-group';
        this._mergedWrap.style_class = 'sd-dock sd-dock-island';

        if (!splitWs && !splitUtil) {
            this._box.add_child(this._wsIsland);
            this._box.add_child(this._wsSep);
            this._box.add_child(this._appsIsland);
            this._box.add_child(this._foldersSep);
            this._box.add_child(this._foldersIsland);
            this._box.add_child(this._sep);
            this._box.add_child(this._utilIsland);
            this._mainBlurActor = this._box;
        } else if (splitWs && splitUtil) {
            this._box.add_child(this._wsIsland);
            this._box.add_child(this._appsIsland);
            this._box.add_child(this._foldersIsland);
            this._box.add_child(this._utilIsland);
            this._mainBlurActor = this._appsIsland;
        } else if (!splitWs && splitUtil) {
            this._mergedWrap.add_child(this._wsIsland);
            this._mergedWrap.add_child(this._wsSep);
            this._mergedWrap.add_child(this._appsIsland);
            this._box.add_child(this._mergedWrap);
            this._box.add_child(this._foldersIsland);
            this._box.add_child(this._utilIsland);
            this._mainBlurActor = this._mergedWrap;
        } else {
            this._mergedWrap.add_child(this._appsIsland);
            this._mergedWrap.add_child(this._foldersSep);
            this._mergedWrap.add_child(this._foldersIsland);
            this._mergedWrap.add_child(this._sep);
            this._mergedWrap.add_child(this._utilIsland);
            this._box.add_child(this._wsIsland);
            this._box.add_child(this._mergedWrap);
            this._mainBlurActor = this._mergedWrap;
        }

        const hasFolders = (this._foldersBox?.get_n_children?.() ?? 0) > 0;
        this._foldersIsland.visible = hasFolders;
        this._foldersSep.visible = hasFolders && !splitUtil;

        this._applyUtilStyle();
        this._syncBlursVisibility();
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed)
                this._syncPosition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncDockItemsVisibility() {
        const showApps = this._settings.get_boolean('dock-show-apps');
        const showDl = this._settings.get_boolean('dock-show-downloads') && this._dlHasFiles;
        const showLd = this._settings.get_boolean('dock-show-landrop') && Boolean(this._lanDropBtn);
        const showPh = this._settings.get_boolean('dock-show-phone');
        const showTr = this._settings.get_boolean('dock-show-trash');
        const showGem = this._settings.get_boolean('dock-show-gemini') && Boolean(this._geminiBtn);
        const showShelf = this._settings.get_boolean('drop-shelf-enabled') && Boolean(this._shelfBtn);
        const hasStacks = (this._customStacksBox?.get_n_children() ?? 0) > 0;
        const showWs = this._settings.get_boolean('dock-show-workspaces') &&
            (global.workspace_manager.n_workspaces > 0);
        const layout = this._utilLayoutMode();
        const keepGem = this._keepGeminiOutside();
        const otherUtils = showShelf || hasStacks || showDl || showLd || showPh || showTr;
        const foldableAny = keepGem ? otherUtils : (showGem || otherUtils);
        const liquid = this._settings.get_boolean('dock-util-liquid-glass');

        this._syncGeminiPlacement();

        if (this._wsIsland) this._wsIsland.visible = showWs;
        if (this._wsSep) this._wsSep.visible = showWs && !this._isSplitWorkspaces();
        if (this._appsGridBtn) this._appsGridBtn.visible = showApps;
        if (this._geminiBtn) this._geminiBtn.visible = showGem;
        if (this._geminiDiv) this._geminiDiv.visible = liquid && showGem && keepGem && otherUtils;
        if (this._shelfBtn) this._shelfBtn.visible = showShelf;
        if (this._customStacksBox) this._customStacksBox.visible = hasStacks;
        if (this._downloadsBtn) this._downloadsBtn.visible = showDl;
        if (this._lanDropBtn) this._lanDropBtn.visible = showLd;
        if (this._phoneBtn) this._phoneBtn.visible = showPh;
        if (this._trashBtn) this._trashBtn.visible = showTr;

        if (layout === 'expanded') {
            if (this._utilPileBtn) this._utilPileBtn.visible = false;
            if (this._utilTray) this._utilTray.visible = foldableAny;
        } else if (layout === 'fan') {
            if (this._utilPileBtn) this._utilPileBtn.visible = foldableAny;
            if (this._utilTray) this._utilTray.visible = Boolean(this._utilFanPop) && foldableAny;
        } else {
            // 'deck', 'grid2x2', 'contextual'
            if (this._utilPileBtn) this._utilPileBtn.visible = foldableAny && !this._utilExpanded;
            if (this._utilTray) this._utilTray.visible = foldableAny && this._utilExpanded;
        }

        const anyApplet = showGem || otherUtils;
        if (this._sep) this._sep.visible = anyApplet && !this._isSplitIslands();
        if (this._utilIsland) this._utilIsland.visible = anyApplet;
        this._refreshUtilPileVisual();
        this._syncBlursVisibility();
    }

    _makeDockBtn(iconName, tipText, onClick, onRightClick = null, iconSize = null) {
        const sz = this._iconSize();
        const isz = iconSize ?? Math.round(sz * 0.68);
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: isz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const wrap = new St.Bin({
            style_class: 'sd-dock-sys-wrap',
            width: sz,
            height: sz,
            child: icon,
        });
        wrap.set_pivot_point(0.5, 0.85);
        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        col.add_child(wrap);
        const dots = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-dots',
        });
        dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        col.add_child(dots);
        const btn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            child: col,
        });
        btn._dockWrap = wrap;
        btn._dockIcon = icon;
        btn._magTarget = wrap;
        btn._tipText = tipText;
        btn.connect('enter-event', () => {
            this._showTooltip(btn, btn._tipText);
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            if (b === 3 && onRightClick) {
                this._hideTooltip();
                onRightClick(btn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('clicked', () => {
            this._hideTooltip();
            onClick(btn);
        });
        return btn;
    }

    _buildDockApplets() {
        const sz = this._iconSize();

        // 0) Gemini IA na ilha de Stacks (ícone branco no tema dos Stacks; colorido no hover/ativo)
        const gem = this._getGemini?.() ?? null;
        const style = this._settings?.get_string('dock-util-style') || 'squircles';
        const sysSz = Math.round(sz * (style === 'minimal' ? 0.68 : 0.56));
        let insertIdx = 0;
        if (gem) {
            const gemStack = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-gemini',
                width: sz,
                height: sz,
            });
            gemStack.set_pivot_point(0.5, 0.85);
            this._geminiWrap = gemStack;
            this._geminiHover = false;
            this._geminiActive = false;
            this._geminiIcon = new St.Icon({
                gicon: gem.giconSymbolic,
                icon_size: sysSz,
                style_class: 'sd-dock-sys-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const syncGeminiIconColor = () => {
                if (this._destroyed || !this._geminiIcon) return;
                const colored = this._geminiHover || this._geminiActive;
                this._geminiIcon.gicon = colored ? gem.gicon : gem.giconSymbolic;
            };
            this._geminiDot = new St.Widget({
                style_class: 'sd-gemini-ready-dot',
                visible: false,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
                translation_x: 2,
                translation_y: -2,
            });
            gemStack.add_child(this._geminiIcon);
            gemStack.add_child(this._geminiDot);

            const gemCol = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-app-col',
            });
            gemCol.add_child(gemStack);
            const gemDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
            gemDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
            gemCol.add_child(gemDots);

            this._geminiBtn = new St.Button({
                style_class: 'sd-dock-item',
                can_focus: true,
                child: gemCol,
            });
            this._geminiBtn._magTarget = gemStack;
            this._geminiBtn._tipText = 'Gemini';
            this._geminiBtn.connect('enter-event', () => {
                this._geminiHover = true;
                syncGeminiIconColor();
                this._showTooltip(this._geminiBtn, 'Gemini');
                return Clutter.EVENT_PROPAGATE;
            });
            this._geminiBtn.connect('leave-event', () => {
                this._geminiHover = false;
                syncGeminiIconColor();
                this._hideTooltip();
                return Clutter.EVENT_PROPAGATE;
            });
            this._geminiBtn.connect('button-press-event', (_a, ev) => {
                if (ev.get_button() === 3) {
                    this._hideTooltip();
                    this._openGeminiStyleMenu(this._geminiBtn);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            this._geminiBtn.connect('clicked', () => {
                this._hideTooltip();
                this._closePopover();
                this._closePreview();
                this._getGemini?.()?.toggle(this._geminiBtn);
            });
            this._utilIsland.insert_child_at_index(this._geminiBtn, 0);

            // Micro-divisória 1px separando IA (Gemini) dos utilitários (Ideia #5)
            this._geminiDiv = new St.Widget({
                style_class: 'sd-dock-util-div',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._utilIsland.insert_child_at_index(this._geminiDiv, 1);

            this._geminiListener = st => {
                if (this._destroyed) return;
                this._geminiActive = Boolean(st.open || st.busy);
                syncGeminiIconColor();
                if (this._geminiDot) this._geminiDot.visible = Boolean(st.unread);
                if (st.busy) {
                    if (!this._geminiPulseId) {
                        let up = true;
                        this._geminiPulseId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 620, () => {
                            if (this._destroyed || !this._geminiIcon?.get_stage()) {
                                this._geminiPulseId = 0;
                                return GLib.SOURCE_REMOVE;
                            }
                            this._geminiIcon.set_pivot_point(0.5, 0.5);
                            this._geminiIcon.ease({
                                opacity: up ? 140 : 255,
                                scale_x: up ? 1.15 : 1,
                                scale_y: up ? 1.15 : 1,
                                duration: 560,
                                mode: Clutter.AnimationMode.EASE_IN_OUT_QUAD,
                            });
                            up = !up;
                            return GLib.SOURCE_CONTINUE;
                        });
                    }
                } else if (this._geminiPulseId) {
                    GLib.source_remove(this._geminiPulseId);
                    this._geminiPulseId = 0;
                    if (this._geminiIcon?.get_stage()) {
                        this._geminiIcon.remove_all_transitions();
                        this._geminiIcon.set({opacity: 255, scale_x: 1, scale_y: 1});
                    }
                }
            };
            gem.addListener(this._geminiListener);
        }

        // 0.5) Ícone fixo da Prateleira (Drop Shelf) na Dock — aceita arraste direto de arquivos
        this._shelfCount = 0;
        const shelfStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-shelf',
            width: sz,
            height: sz,
        });
        shelfStack.set_pivot_point(0.5, 0.85);
        this._shelfWrap = shelfStack;
        this._shelfIcon = new St.Icon({
            icon_name: 'folder-documents-symbolic',
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._shelfBadge = new St.Label({
            text: '',
            style_class: 'sd-dock-badge sd-dock-badge-cyan',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: 4,
            translation_y: -3,
        });
        shelfStack.add_child(this._shelfIcon);
        shelfStack.add_child(this._shelfBadge);
        const shelfCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        shelfCol.add_child(shelfStack);
        const shelfDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        shelfDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        shelfCol.add_child(shelfDots);
        this._shelfBtn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            visible: this._settings.get_boolean('drop-shelf-enabled'),
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            child: shelfCol,
        });
        this._shelfBtn._magTarget = shelfStack;
        this._shelfBtn.connect('enter-event', () => {
            this._showTooltip(this._shelfBtn, 'Prateleira');
            return Clutter.EVENT_PROPAGATE;
        });
        this._shelfBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._shelfBtn.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 2) {
                this._hideTooltip();
                this._shelfRef?.clear?.();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._shelfBtn.connect('clicked', () => {
            this._hideTooltip();
            this._closePopover();
            this._shelfRef?.toggle?.(this._shelfBtn);
        });
        this._appletsBox.insert_child_at_index(this._shelfBtn, 0);

        // 1) Stacks — Pasta Downloads (leque no hover + progresso azul + clique do meio abre pasta)
        const dlOuter = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: sz,
            height: sz,
        });
        dlOuter.set_pivot_point(0.5, 0.85);
        this._dlOuter = dlOuter;
        this._dlFan = createStackFanCanvas(sz);
        const dlStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-downloads',
            width: sz,
            height: sz,
        });
        this._dlWrap = dlStack;
        this._dlRing = new St.DrawingArea({
            width: sz,
            height: sz,
            reactive: false,
            visible: false,
        });
        this._dlRing.connect('repaint', a => this._drawDlRing(a));
        this._dlIcon = new St.Icon({
            icon_name: resolveStackIcon(this._settings, DOWNLOADS_STACK_KEY),
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._dlCountLbl = new St.Label({
            text: '',
            style_class: 'sd-dock-dl-count',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        dlStack.add_child(this._dlRing);
        dlStack.add_child(this._dlIcon);
        dlStack.add_child(this._dlCountLbl);
        dlOuter.add_child(this._dlFan);
        dlOuter.add_child(dlStack);

        const dlCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        dlCol.add_child(dlOuter);
        const dlDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        dlDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        dlCol.add_child(dlDots);

        this._downloadsBtn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            child: dlCol,
        });
        this._downloadsBtn._magTarget = dlOuter;
        this._downloadsBtn._tipText = 'Downloads';
        this._downloadsBtn.connect('enter-event', () => {
            this._dlFan?.setFanHover(true);
            this._showTooltip(this._downloadsBtn, 'Downloads');
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('leave-event', () => {
            this._dlFan?.setFanHover(false);
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            if (b === 2) {
                this._hideTooltip();
                this._closePopover();
                const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
                    GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
                this._openUri(Gio.File.new_for_path(dlPath).get_uri());
                return Clutter.EVENT_STOP;
            }
            if (b === 3) {
                this._hideTooltip();
                this._openDownloadsStackMenu(this._downloadsBtn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._downloadsBtn.connect('clicked', () => {
            this._hideTooltip();
            this._openDownloadsStack(this._downloadsBtn);
        });
        this._appletsBox.add_child(this._downloadsBtn);

        // 1b) Stack / Drop Zone Transferência LAN (Fedora ↔ Fedora)
        const ldWrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-downloads',
            width: sz,
            height: sz,
        });
        ldWrap.set_pivot_point(0.5, 0.85);
        this._lanDropWrap = ldWrap;
        const ldIcon = new St.Icon({
            icon_name: 'send-to-symbolic',
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._lanDropDot = new St.Widget({
            style_class: 'sd-util-live-dot sd-util-dot-green',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: -3,
            translation_y: 3,
        });
        ldWrap.add_child(ldIcon);
        ldWrap.add_child(this._lanDropDot);

        const ldCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        ldCol.add_child(ldWrap);
        const ldDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        ldDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        ldCol.add_child(ldDots);

        this._lanDropBtn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            child: ldCol,
        });
        this._lanDropBtn._dockWrap = ldWrap;
        this._lanDropBtn._dockIcon = ldIcon;
        this._lanDropBtn._magTarget = ldWrap;
        this._lanDropBtn._tipText = 'Transferência LAN';
        this._lanDropBtn.connect('enter-event', () => {
            const st = this._readLanDropStatusSync();
            const n = (st?.peers ?? []).length;
            this._showTooltip(this._lanDropBtn, n > 0 ? `Transferência LAN (${n} PC${n > 1 ? 's' : ''})` : 'Transferência LAN');
            return Clutter.EVENT_PROPAGATE;
        });
        this._lanDropBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._lanDropBtn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            if (b === 2) {
                this._hideTooltip();
                this._closePopover();
                const st = this._readLanDropStatusSync();
                const dir = st?.save_dir || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads', 'ShellDeck Drop']);
                try { GLib.mkdir_with_parents(dir, 0o755); } catch (_e) {}
                this._openUri(Gio.File.new_for_path(dir).get_uri());
                return Clutter.EVENT_STOP;
            }
            if (b === 3) {
                this._hideTooltip();
                this._closePopover();
                global._shelldeck?.toggleLanDrop?.();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._lanDropBtn.connect('clicked', () => {
            this._hideTooltip();
            this._openLanDropStack(this._lanDropBtn);
        });
        this._appletsBox.add_child(this._lanDropBtn);
        this._watchLanDropDock();

        // 2) Drop Zone do Celular / S26 Ultra (ponto online + barra fina de bateria + clique meio DeX)
        const phoneStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-phone',
            width: sz,
            height: sz,
        });
        phoneStack.set_pivot_point(0.5, 0.85);
        this._phoneWrap = phoneStack;
        const phoneIcon = new St.Icon({
            icon_name: 'phone-symbolic',
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._phoneDot = new St.Widget({
            style_class: 'sd-util-live-dot sd-util-dot-green',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: -3,
            translation_y: 3,
        });
        this._phoneBatCanvas = new St.DrawingArea({
            width: sz,
            height: sz,
            reactive: false,
            visible: false,
        });
        this._phoneBatCanvas.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const pct = Math.max(0, Math.min(100, this._s26State?.battery ?? 0));
            const bw = Math.round(w * 0.56);
            const bh = 3;
            const bx = Math.round((w - bw) / 2);
            const by = h - 7;
            cr.setSourceRGBA(1, 1, 1, 0.16);
            cr.rectangle(bx, by, bw, bh);
            cr.fill();
            const fillW = Math.max(2, Math.round(bw * (pct / 100)));
            if (pct <= 20) cr.setSourceRGBA(1.0, 0.27, 0.23, 0.96);
            else if (pct <= 40) cr.setSourceRGBA(1.0, 0.62, 0.04, 0.96);
            else cr.setSourceRGBA(0.19, 0.82, 0.35, 0.96);
            cr.rectangle(bx, by, fillW, bh);
            cr.fill();
            cr.$dispose();
        });
        phoneStack.add_child(phoneIcon);
        phoneStack.add_child(this._phoneBatCanvas);
        phoneStack.add_child(this._phoneDot);

        const phoneCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        phoneCol.add_child(phoneStack);
        const phoneDots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        phoneDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        phoneCol.add_child(phoneDots);

        this._phoneBtn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            child: phoneCol,
        });
        this._phoneBtn._dockWrap = phoneStack;
        this._phoneBtn._dockIcon = phoneIcon;
        this._phoneBtn._magTarget = phoneStack;
        this._phoneBtn.connect('enter-event', () => {
            const s = this._s26State ?? {connected: false, battery: -1};
            const devName = global._shelldeck?.galaxy?.state?.s26?.name;
            this._showTooltip(this._phoneBtn, s.connected ? (devName || 'Smartphone') : 'Celular');
            return Clutter.EVENT_PROPAGATE;
        });
        this._phoneBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._phoneBtn.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() === 2) {
                this._hideTooltip();
                this._closePopover();
                const hub = global._shelldeck?.galaxy;
                if (hub?.launchDex) hub.launchDex();
                else this._openPhonePopover(this._phoneBtn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._phoneBtn.connect('clicked', () => {
            this._hideTooltip();
            this._openPhonePopover(this._phoneBtn);
        });
        this._appletsBox.add_child(this._phoneBtn);

        // 3) Lixeira Inteligente (discreta quando vazia, acesa com badge quando tem itens, clique meio esvazia)
        const trashStack = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-trash sd-dock-trash-empty',
            width: sz,
            height: sz,
        });
        trashStack.set_pivot_point(0.5, 0.85);
        this._trashWrap = trashStack;
        this._trashIcon = new St.Icon({
            icon_name: 'user-trash-symbolic',
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._trashBadge = new St.Label({
            text: '',
            style_class: 'sd-dock-badge sd-dock-badge-light',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: 4,
            translation_y: -3,
        });
        trashStack.add_child(this._trashIcon);
        trashStack.add_child(this._trashBadge);

        const trashCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        trashCol.add_child(trashStack);
        const trashDots = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-dots',
        });
        trashDots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        trashCol.add_child(trashDots);

        this._trashBtn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            child: trashCol,
        });
        this._trashBtn._magTarget = trashStack;
        this._trashBtn._tipText = 'Lixeira';
        this._trashBtn.connect('enter-event', () => {
            this._showTooltip(this._trashBtn, 'Lixeira');
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            if (b === 2 || b === 3) {
                this._hideTooltip();
                this._openTrashMenu(this._trashBtn);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._trashBtn.connect('clicked', () => {
            this._hideTooltip();
            this._closePopover();
            this._openUri('trash:///');
        });
        this._appletsBox.add_child(this._trashBtn);
    }

    // ── Pilha Compacta da Ilha de Utilitários (Baralho, Pasta 2×2, Leque, Contextual + Scroll rápido) ──
    _utilLayoutMode() {
        return this._settings?.get_string('dock-util-layout') || 'deck';
    }

    _keepGeminiOutside() {
        return this._utilLayoutMode() === 'expanded' ||
            (this._settings?.get_boolean('dock-util-keep-gemini') ?? true);
    }

    _syncGeminiPlacement() {
        if (!this._geminiBtn || !this._utilIsland || !this._utilTray)
            return;
        const keepOut = this._keepGeminiOutside();
        const curParent = this._geminiBtn.get_parent();
        if (keepOut) {
            if (curParent !== this._utilIsland) {
                curParent?.remove_child(this._geminiBtn);
                this._utilIsland.insert_child_at_index(this._geminiBtn, 0);
            }
            if (this._geminiDiv && this._geminiDiv.get_parent() !== this._utilIsland) {
                this._geminiDiv.get_parent()?.remove_child(this._geminiDiv);
                this._utilIsland.insert_child_at_index(this._geminiDiv, 1);
            }
        } else {
            if (curParent !== this._utilTray) {
                curParent?.remove_child(this._geminiBtn);
                this._utilTray.insert_child_at_index(this._geminiBtn, 0);
            }
        }
    }

    _buildUtilPileButton() {
        const sz = this._iconSize();
        const style = this._settings?.get_string('dock-util-style') || 'squircles';
        const sysSz = Math.round(sz * (style === 'minimal' ? 0.68 : 0.56));

        const outer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: sz,
            height: sz,
        });
        outer.set_pivot_point(0.5, 0.85);
        this._utilPileOuter = outer;

        this._utilPileCanvas = createUtilPileCanvas(sz);
        outer.add_child(this._utilPileCanvas);

        const wrap = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-pile',
            width: sz,
            height: sz,
        });
        wrap.set_pivot_point(0.5, 0.5);
        this._utilPileWrap = wrap;

        this._utilPileIcon = new St.Icon({
            icon_name: 'view-paged-symbolic',
            icon_size: sysSz,
            style_class: 'sd-dock-sys-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        wrap.add_child(this._utilPileIcon);

        // Mini-grade 2×2 estilo Pasta iOS (visível no modo 'grid2x2')
        const cell = Math.max(12, Math.floor((sz - 14) / 2));
        const miniIc = Math.max(9, Math.round(cell * 0.68));
        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-util-pile-grid',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const defIcons = [
            'folder-documents-symbolic',
            'folder-symbolic',
            'folder-download-symbolic',
            'user-trash-symbolic',
        ];
        this._utilPileMiniCells = [];
        for (let r = 0; r < 2; r++) {
            const row = new St.BoxLayout({style_class: 'sd-util-pile-grid-row'});
            for (let c = 0; c < 2; c++) {
                const idx = r * 2 + c;
                const ic = new St.Icon({
                    icon_name: defIcons[idx],
                    icon_size: miniIc,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const box = new St.Bin({
                    style_class: 'sd-util-pile-mini',
                    width: cell,
                    height: cell,
                    child: ic,
                });
                this._utilPileMiniCells.push({box, icon: ic});
                row.add_child(box);
            }
            grid.add_child(row);
        }
        this._utilPileGrid = grid;
        wrap.add_child(grid);

        this._utilPileDot = new St.Widget({
            style_class: 'sd-util-live-dot sd-util-dot-amber',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: -3,
            translation_y: 3,
        });
        wrap.add_child(this._utilPileDot);

        this._utilPileBadge = new St.Label({
            text: '',
            style_class: 'sd-dock-badge sd-dock-badge-cyan',
            visible: false,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
            translation_x: 4,
            translation_y: -3,
        });
        wrap.add_child(this._utilPileBadge);

        outer.add_child(wrap);

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });
        col.add_child(outer);
        const dots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
        dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
        col.add_child(dots);

        const btn = new St.Button({
            style_class: 'sd-dock-item',
            can_focus: true,
            visible: false,
            child: col,
        });
        btn._magTarget = outer;

        btn.connect('enter-event', () => {
            this._utilPileCanvas?.setPileHover(true);
            this._cancelUtilCollapse();
            const active = this._getActivePileItem();
            this._showTooltip(btn, active?.name || 'Utilitários');
            if (this._utilExpandTimer) GLib.source_remove(this._utilExpandTimer);
            this._utilExpandTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 90, () => {
                this._utilExpandTimer = 0;
                if (!this._destroyed && btn.hover)
                    this._expandUtilStack();
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            this._utilPileCanvas?.setPileHover(false);
            if (this._utilExpandTimer) {
                GLib.source_remove(this._utilExpandTimer);
                this._utilExpandTimer = 0;
            }
            this._hideTooltip();
            this._scheduleUtilCollapse(360);
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('scroll-event', (_a, ev) => {
            const items = this._getFoldableUtilItems();
            if (!items.length)
                return Clutter.EVENT_PROPAGATE;
            const dir = ev.get_scroll_direction();
            let step = 0;
            if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) step = -1;
            else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) step = 1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = ev.get_scroll_delta();
                if (Math.abs(dy) > 0.05) step = dy > 0 ? 1 : -1;
            }
            if (!step) return Clutter.EVENT_PROPAGATE;
            if (this._utilExpandTimer) {
                GLib.source_remove(this._utilExpandTimer);
                this._utilExpandTimer = 0;
            }
            if (this._utilScrollIdx < 0)
                this._utilScrollIdx = step > 0 ? 0 : items.length - 1;
            else
                this._utilScrollIdx = (this._utilScrollIdx + step + items.length) % items.length;
            this._refreshUtilPileVisual(true);
            const cur = items[this._utilScrollIdx];
            if (cur)
                this._showTooltip(btn, cur.name);
            if (this._utilScrollResetTimer) GLib.source_remove(this._utilScrollResetTimer);
            this._utilScrollResetTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 10, () => {
                this._utilScrollResetTimer = 0;
                this._utilScrollIdx = -1;
                if (!this._destroyed) this._refreshUtilPileVisual(false);
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_STOP;
        });
        btn.connect('clicked', () => {
            this._hideTooltip();
            if (this._utilExpandTimer) {
                GLib.source_remove(this._utilExpandTimer);
                this._utilExpandTimer = 0;
            }
            const active = this._getActivePileItem();
            if (active && (this._utilScrollIdx >= 0 || this._utilLayoutMode() === 'contextual')) {
                active.activate(btn);
                return;
            }
            if (this._utilLayoutMode() === 'fan') {
                if (this._utilFanPop) this._closeUtilFan();
                else this._openUtilFan();
            } else {
                this._expandUtilStack();
            }
        });

        this._utilPileBtn = btn;
        const trayIdx = this._utilIsland.get_children().indexOf(this._utilTray);
        this._utilIsland.insert_child_at_index(btn, trayIdx >= 0 ? trayIdx : this._utilIsland.get_n_children());
    }

    _getFoldableUtilItems() {
        const items = [];
        if (!this._keepGeminiOutside() && this._settings.get_boolean('dock-show-gemini') && this._geminiBtn) {
            const gem = this._getGemini?.();
            items.push({
                id: 'gemini',
                name: 'Gemini',
                gicon: gem?.giconSymbolic ?? null,
                iconName: 'starred-symbolic',
                btn: this._geminiBtn,
                activate: anchor => { this._closePopover(); this._getGemini?.()?.toggle(anchor); },
            });
        }
        if (this._settings.get_boolean('drop-shelf-enabled') && this._shelfBtn) {
            items.push({
                id: 'shelf',
                name: 'Prateleira',
                iconName: 'folder-documents-symbolic',
                btn: this._shelfBtn,
                activate: anchor => { this._closePopover(); this._shelfRef?.toggle?.(anchor); },
            });
        }
        for (const c of this._customStacksBox?.get_children?.() ?? []) {
            if (!c._stackPath) continue;
            items.push({
                id: `stack:${c._stackPath}`,
                name: c._stackName || 'Pasta',
                iconName: c._dockIcon?.icon_name || 'folder-symbolic',
                btn: c,
                dirty: (c._stackMeta?.dirtyCount ?? 0) > 0,
                activate: anchor => this._openFolderStack(anchor, c._stackPath, c._stackName || 'Pasta', c._stackRaw),
            });
        }
        if (this._settings.get_boolean('dock-show-downloads') && this._dlHasFiles && this._downloadsBtn) {
            items.push({
                id: 'downloads',
                name: 'Downloads',
                iconName: this._dlIcon?.icon_name || 'folder-download-symbolic',
                btn: this._downloadsBtn,
                activate: anchor => this._openDownloadsStack(anchor),
            });
        }
        if (this._settings.get_boolean('dock-show-landrop') && this._lanDropBtn) {
            items.push({
                id: 'landrop',
                name: 'Transferência LAN',
                iconName: 'send-to-symbolic',
                btn: this._lanDropBtn,
                activate: anchor => this._openLanDropStack(anchor),
            });
        }
        if (this._settings.get_boolean('dock-show-phone') && this._phoneBtn) {
            const devName = global._shelldeck?.galaxy?.state?.s26?.name;
            items.push({
                id: 'phone',
                name: this._s26State?.connected ? (devName || 'Smartphone') : 'Celular',
                iconName: 'phone-symbolic',
                btn: this._phoneBtn,
                activate: anchor => this._openPhonePopover(anchor),
            });
        }
        if (this._settings.get_boolean('dock-show-trash') && this._trashBtn) {
            items.push({
                id: 'trash',
                name: 'Lixeira',
                iconName: (this._trashCount ?? 0) > 0 ? 'user-trash-full-symbolic' : 'user-trash-symbolic',
                btn: this._trashBtn,
                activate: () => { this._closePopover(); this._openUri('trash:///'); },
            });
        }
        return items;
    }

    _getActivePileItem() {
        const items = this._getFoldableUtilItems();
        if (!items.length) return null;
        if (this._utilScrollIdx >= 0 && this._utilScrollIdx < items.length)
            return items[this._utilScrollIdx];
        if (this._utilLayoutMode() === 'contextual') {
            if ((this._dlPartials?.size ?? 0) > 0)
                return items.find(i => i.id === 'downloads') ?? items[0];
            if ((this._shelfCount ?? 0) > 0)
                return items.find(i => i.id === 'shelf') ?? items[0];
            const dirtyStack = items.find(i => i.dirty);
            if (dirtyStack)
                return dirtyStack;
            if ((this._trashCount ?? 0) > 0)
                return items.find(i => i.id === 'trash') ?? items[0];
            return items[0];
        }
        return null;
    }

    _refreshUtilPileVisual(popAnim = false) {
        if (this._destroyed || !this._utilPileBtn) return;
        const mode = this._utilLayoutMode();
        const items = this._getFoldableUtilItems();
        if (this._utilScrollIdx >= items.length)
            this._utilScrollIdx = -1;
        const active = this._getActivePileItem();
        const showGrid = mode === 'grid2x2' && this._utilScrollIdx < 0;

        if (this._utilPileCanvas)
            this._utilPileCanvas.visible = !showGrid;
        if (this._utilPileGrid)
            this._utilPileGrid.visible = showGrid;
        if (this._utilPileIcon)
            this._utilPileIcon.visible = !showGrid;

        if (showGrid) {
            const picks = items.slice(0, 4);
            for (let i = 0; i < this._utilPileMiniCells.length; i++) {
                const cell = this._utilPileMiniCells[i];
                const it = picks[i];
                cell.box.visible = Boolean(it);
                if (!it) continue;
                if (it.gicon) cell.icon.gicon = it.gicon;
                else { cell.icon.gicon = null; cell.icon.icon_name = it.iconName; }
                cell.box.remove_style_class_name('sd-util-pile-mini-active');
                cell.box.remove_style_class_name('sd-util-pile-mini-warn');
                if ((it.id === 'downloads' && (this._dlPartials?.size ?? 0) > 0) ||
                    (it.id === 'shelf' && (this._shelfCount ?? 0) > 0))
                    cell.box.add_style_class_name('sd-util-pile-mini-active');
                else if (it.dirty)
                    cell.box.add_style_class_name('sd-util-pile-mini-warn');
            }
        } else if (this._utilPileIcon) {
            if (active?.gicon) {
                this._utilPileIcon.gicon = active.gicon;
            } else {
                this._utilPileIcon.gicon = null;
                this._utilPileIcon.icon_name = active?.iconName || 'view-paged-symbolic';
            }
        }

        // Badge numérico (prioridade: downloads ativos → prateleira → lixeira no modo contextual)
        const dlAct = this._dlPartials?.size ?? 0;
        const shCnt = this._shelfCount ?? 0;
        const trCnt = this._trashCount ?? 0;
        let badgeTxt = '';
        let badgeCls = 'sd-dock-badge sd-dock-badge-cyan';
        if (dlAct > 0) {
            badgeTxt = String(dlAct);
        } else if (shCnt > 0) {
            badgeTxt = shCnt > 99 ? '99+' : String(shCnt);
        } else if (active?.id === 'trash' && trCnt > 0) {
            badgeTxt = trCnt > 99 ? '99+' : String(trCnt);
            badgeCls = 'sd-dock-badge sd-dock-badge-light';
        }
        if (this._utilPileBadge) {
            this._utilPileBadge.visible = Boolean(badgeTxt);
            if (badgeTxt) {
                this._utilPileBadge.style_class = badgeCls;
                this._utilPileBadge.text = badgeTxt;
            }
        }

        // Micro-ponto de status (quando não há badge numérico)
        const hasDirty = items.some(i => i.dirty);
        const s26On = Boolean(this._s26State?.connected);
        if (this._utilPileDot) {
            if (!badgeTxt && hasDirty) {
                this._utilPileDot.style_class = 'sd-util-live-dot sd-util-dot-amber';
                this._utilPileDot.visible = true;
            } else if (!badgeTxt && s26On) {
                this._utilPileDot.style_class = 'sd-util-live-dot sd-util-dot-green';
                this._utilPileDot.visible = true;
            } else {
                this._utilPileDot.visible = false;
            }
        }

        if (popAnim && this._utilPileWrap) {
            this._utilPileWrap.remove_all_transitions();
            this._utilPileWrap.set({scale_x: 0.84, scale_y: 0.84});
            this._utilPileWrap.ease({
                scale_x: 1,
                scale_y: 1,
                duration: 170,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }
    }

    _applyUtilLayout() {
        if (this._destroyed) return;
        this._cancelUtilCollapse();
        if (this._utilExpandTimer) { GLib.source_remove(this._utilExpandTimer); this._utilExpandTimer = 0; }
        this._closeUtilFan(true);
        this._utilExpanded = false;
        this._utilAnchorX = null;
        this._utilScrollIdx = -1;
        this._syncDockItemsVisibility();
        this._layout();
    }

    _visibleTrayButtons() {
        const list = [];
        for (const ch of this._utilTray?.get_children?.() ?? []) {
            if (!ch.visible) continue;
            if (ch === this._customStacksBox) {
                for (const st of ch.get_children()) {
                    if (st.visible) list.push(st);
                }
            } else {
                list.push(ch);
            }
        }
        return list;
    }

    expandUtilForDrag() {
        if (this._destroyed) return;
        const mode = this._utilLayoutMode();
        if (mode === 'expanded') return;
        this._cancelUtilCollapse();
        if (mode === 'fan')
            this._openUtilFan();
        else
            this._expandUtilStack();
    }

    _expandUtilStack() {
        if (this._destroyed) return;
        const mode = this._utilLayoutMode();
        if (mode === 'expanded') return;
        this._cancelUtilCollapse();
        if (mode === 'fan') {
            this._openUtilFan();
            return;
        }
        if (this._utilExpanded) return;

        // Ancora a borda esquerda atual para a dock expandir SOMENTE para a direita sem fugir do ponteiro!
        if (this._dockRect)
            this._utilAnchorX = this._dockRect.x;
        this._utilExpanded = true;
        this._hideTooltip();
        this._syncDockItemsVisibility();

        const btns = this._visibleTrayButtons();
        btns.forEach((b, i) => {
            b.remove_all_transitions();
            b.set_pivot_point(0.5, 0.75);
            b.set({
                opacity: 0,
                translation_x: -Math.min(72, 18 * (i + 1)),
                scale_x: 0.72,
                scale_y: 0.72,
            });
            b.ease({
                opacity: 255,
                translation_x: 0,
                scale_x: 1,
                scale_y: 1,
                delay: i * 26,
                duration: 210,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        });

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed) this._syncPosition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _canCollapseUtilNow() {
        if (this._utilIslandHover || this._utilFanHover || this._popover || this._dndActive || this._dlFlying)
            return false;
        if (this._shelfRef?._wrap?.visible)
            return false;
        return true;
    }

    _cancelUtilCollapse() {
        if (this._utilCollapseTimer) {
            GLib.source_remove(this._utilCollapseTimer);
            this._utilCollapseTimer = 0;
        }
    }

    _scheduleUtilCollapse(delayMs = 380) {
        if (this._destroyed || this._utilLayoutMode() === 'expanded')
            return;
        if (!this._utilExpanded && !this._utilFanPop)
            return;
        this._cancelUtilCollapse();
        this._utilCollapseTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._utilCollapseTimer = 0;
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            if (!this._canCollapseUtilNow())
                return GLib.SOURCE_REMOVE;
            this._collapseUtilStack();
            return GLib.SOURCE_REMOVE;
        });
    }

    _collapseUtilStack(immediate = false) {
        this._cancelUtilCollapse();
        if (this._utilFanPop) {
            this._closeUtilFan(immediate);
            return;
        }
        if (!this._utilExpanded) return;
        this._utilExpanded = false;
        this._utilAnchorX = null;
        for (const b of this._visibleTrayButtons()) {
            b.remove_all_transitions();
            b.set({opacity: 255, translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1});
        }
        this._syncDockItemsVisibility();
        if (!immediate)
            this._refreshUtilPileVisual(true);
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed) this._syncPosition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _openUtilFan() {
        if (this._destroyed || this._utilFanPop || !this._utilPileBtn || !this._utilTray)
            return;
        this._hideTooltip();
        const style = this._settings?.get_string('dock-util-style') || 'squircles';
        const liquid = this._settings?.get_boolean('dock-util-liquid-glass');

        const pop = new St.BoxLayout({
            style_class: `sd-dock sd-util-fan-pop sd-util-style-${style}${liquid ? ' sd-dock-liquid' : ''}`,
            reactive: true,
        });
        pop.set_pivot_point(0.5, 1.0);
        pop.connect('enter-event', () => {
            this._utilFanHover = true;
            this._cancelUtilCollapse();
            return Clutter.EVENT_PROPAGATE;
        });
        pop.connect('leave-event', () => {
            this._utilFanHover = false;
            this._scheduleUtilCollapse(340);
            return Clutter.EVENT_PROPAGATE;
        });

        this._utilTray.get_parent()?.remove_child(this._utilTray);
        this._utilTray.visible = true;
        pop.add_child(this._utilTray);

        this._utilFanPop = pop;
        Main.layoutManager.addChrome(pop, {affectsStruts: false, trackFullscreen: false});
        this._utilFanBlur = new RoundedBlur(pop, 22);
        pop.connectObject('notify::allocation', () => this._positionUtilFan(), pop);

        pop.set({opacity: 0, scale_x: 0.88, scale_y: 0.88, translation_y: 12});
        pop.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            translation_y: 0,
            duration: 210,
            mode: Clutter.AnimationMode.EASE_OUT_BACK,
        });

        const btns = this._visibleTrayButtons();
        const mid = (btns.length - 1) / 2;
        btns.forEach((b, i) => {
            const norm = mid > 0 ? (i - mid) / mid : 0;
            const arcY = Math.round(norm * norm * 5);
            b.remove_all_transitions();
            b.set_pivot_point(0.5, 0.85);
            b.set({opacity: 0, translation_y: 16, scale_x: 0.78, scale_y: 0.78});
            b.ease({
                opacity: 255,
                translation_y: arcY,
                scale_x: 1,
                scale_y: 1,
                delay: i * 24,
                duration: 210,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        });

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed) this._positionUtilFan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _positionUtilFan() {
        const pop = this._utilFanPop;
        if (!pop || !this._utilPileBtn?.get_stage() || !pop.get_stage())
            return;
        const [ax, ay] = this._utilPileBtn.get_transformed_position();
        const [aw] = this._utilPileBtn.get_transformed_size();
        const [, pw] = pop.get_preferred_width(-1);
        const [, ph] = pop.get_preferred_height(-1);
        const w = Math.round(pop.width || pw);
        const h = Math.round(pop.height || ph);
        if (w < 1 || h < 1) return;
        const mon = Main.layoutManager.primaryMonitor;
        let x = Math.round(ax + aw / 2 - w / 2);
        let y = Math.round(ay - h - 14);
        if (mon) {
            x = Math.max(mon.x + 12, Math.min(x, mon.x + mon.width - w - 12));
            y = Math.max(mon.y + (Main.panel.height || 32) + 8, y);
        }
        pop.set_position(x, y);
        this._utilFanBlur?.layout(x, y, w, h);
    }

    _closeUtilFan(immediate = false) {
        const pop = this._utilFanPop;
        if (!pop) return;
        this._utilFanPop = null;
        this._utilFanHover = false;

        const finish = () => {
            if (this._utilTray && this._utilTray.get_parent() === pop) {
                pop.remove_child(this._utilTray);
                for (const b of this._visibleTrayButtons()) {
                    b.remove_all_transitions();
                    b.set({opacity: 255, translation_x: 0, translation_y: 0, scale_x: 1, scale_y: 1});
                }
                this._utilTray.visible = false;
                if (this._utilIsland && !this._utilTray.get_parent())
                    this._utilIsland.add_child(this._utilTray);
            }
            try { this._utilFanBlur?.destroy(); } catch (_e) {}
            this._utilFanBlur = null;
            try { Main.layoutManager.removeChrome(pop); } catch (_e) {}
            try { pop.destroy(); } catch (_e) {}
            if (!this._destroyed)
                this._syncDockItemsVisibility();
        };

        if (immediate || this._destroyed) {
            finish();
            return;
        }
        pop.ease({
            opacity: 0,
            scale_x: 0.90,
            scale_y: 0.90,
            translation_y: 10,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: finish,
        });
    }

    // ── Seletor rápido de Workspaces (animação opcional via dock-ws-animation) ──
    _onWorkspaceSwitched(dir, newIdx) {
        this._closePopover();
        this._closePreview();
        this._utilAnchorX = null;
        const animate = this._settings.get_boolean('dock-ws-animation');
        this._rebuildWorkspaces(animate ? dir : 0);
        this._pendingWsSlideDir = animate ? dir : 0;
        this._scheduleRebuild();

        if (!animate || dir === 0 || Main.layoutManager.primaryMonitor?.inFullscreen) {
            this._scheduleHideCheck(120);
            return;
        }

        const wasHidden = this._hidden;
        if (wasHidden)
            this._setHidden(false);

        const activeProfile = getWorkspaceProfile(this._settings, newIdx);
        const profColor = getProfileMeta(activeProfile).color || '#d8e4f5';

        if (this._box) {
            this._box.remove_all_transitions();
            this._box.translation_x = dir * 12;
            this._box.ease({
                translation_x: 0,
                duration: 320,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (!this._destroyed && this._box?.visible)
                this._playWsSweep(dir, profColor);
            return GLib.SOURCE_REMOVE;
        });
        this._scheduleHideCheck(wasHidden ? 950 : 250);
    }

    _hexToRgb(hex) {
        const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
        if (!m) return [0.39, 0.82, 1.0];
        return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255];
    }

    _stopWsSweep() {
        if (this._wsSweepId) {
            GLib.source_remove(this._wsSweepId);
            this._wsSweepId = 0;
        }
        if (this._wsSweep) {
            try { Main.layoutManager.removeChrome(this._wsSweep); } catch (_e) {}
            this._wsSweep.destroy();
            this._wsSweep = null;
        }
    }

    _playWsSweep(dir, colorHex) {
        this._stopWsSweep();
        const dr = this._dockRect;
        if (!dr || dr.w < 20 || dr.h < 10)
            return;
        const [r, g, b] = this._hexToRgb(colorHex);
        let t = 0;
        const canvas = new St.DrawingArea({
            width: dr.w,
            height: dr.h,
            reactive: false,
        });
        canvas.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const rad = Math.min(22, h / 2);
            cr.newSubPath();
            cr.arc(w - rad, rad, rad, -Math.PI / 2, 0);
            cr.arc(w - rad, h - rad, rad, 0, Math.PI / 2);
            cr.arc(rad, h - rad, rad, Math.PI / 2, Math.PI);
            cr.arc(rad, rad, rad, Math.PI, (3 * Math.PI) / 2);
            cr.closePath();
            cr.clip();

            const fade = Math.sin(Math.min(1, t) * Math.PI);
            const bandW = Math.max(110, w * 0.42);
            const pos = dir >= 0
                ? -bandW + t * (w + bandW * 2)
                : (w + bandW) - t * (w + bandW * 2);

            const grad = new Cairo.LinearGradient(pos - bandW / 2, 0, pos + bandW / 2, 0);
            grad.addColorStopRGBA(0, r, g, b, 0);
            grad.addColorStopRGBA(0.5, r, g, b, 0.34 * fade);
            grad.addColorStopRGBA(1, r, g, b, 0);
            cr.setSource(grad);
            cr.rectangle(0, 0, w, h);
            cr.fill();

            // Filete luminoso fino no topo da dock acompanhando o movimento
            const lineGrad = new Cairo.LinearGradient(pos - bandW * 0.4, 0, pos + bandW * 0.4, 0);
            lineGrad.addColorStopRGBA(0, r, g, b, 0);
            lineGrad.addColorStopRGBA(0.5, r, g, b, 0.85 * fade);
            lineGrad.addColorStopRGBA(1, r, g, b, 0);
            cr.setSource(lineGrad);
            cr.rectangle(0, 0, w, 2.5);
            cr.fill();

            cr.$dispose();
        });
        canvas.set_position(dr.x, dr.y);
        Main.layoutManager.addTopChrome(canvas, {affectsStruts: false, trackFullscreen: false});
        this._wsSweep = canvas;
        this._wsSweepId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            t += 0.062;
            if (t >= 1 || this._destroyed || this._wsSweep !== canvas) {
                this._stopWsSweep();
                return GLib.SOURCE_REMOVE;
            }
            if (this._dockRect)
                canvas.set_position(this._dockRect.x, this._dockRect.y);
            canvas.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _rebuildWorkspaces(animDir = 0) {
        if (this._destroyed || !this._wsBox?.get_stage())
            return;
        this._wsBox.destroy_all_children();
        const show = this._settings.get_boolean('dock-show-workspaces');
        const wm = global.workspace_manager;
        const n = wm.n_workspaces;
        const activeIdx = wm.get_active_workspace_index();

        if (!show || n < 1) {
            if (this._wsIsland) this._wsIsland.visible = false;
            if (this._wsSep) this._wsSep.visible = false;
            this._syncBlursVisibility();
            return;
        }
        if (this._wsIsland) this._wsIsland.visible = true;
        if (this._wsSep) this._wsSep.visible = !this._isSplitWorkspaces();
        this._syncBlursVisibility();

        for (let i = 0; i < n; i++) {
            const profId = getWorkspaceProfile(this._settings, i);
            const meta = getProfileMeta(profId);
            const isActive = i === activeIdx;

            const inner = new St.BoxLayout({
                style_class: 'sd-dock-ws-inner',
                y_align: Clutter.ActorAlign.CENTER,
            });
            inner.add_child(new St.Label({
                text: isActive ? meta.label : String(i + 1),
                style_class: isActive ? 'sd-dock-ws-lbl sd-dock-ws-lbl-active' : 'sd-dock-ws-lbl',
                y_align: Clutter.ActorAlign.CENTER,
            }));

            const pill = new St.Button({
                style_class: `sd-dock-ws-pill${isActive ? ' sd-dock-ws-pill-active' : ''}`,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: inner,
            });
            const idx = i;
            pill._wsIdx = idx;
            pill._wsMeta = meta;
            const tip = meta.label;
            pill.connect('enter-event', () => {
                this._showTooltip(pill, tip);
                return Clutter.EVENT_PROPAGATE;
            });
            pill.connect('leave-event', () => {
                this._hideTooltip();
                return Clutter.EVENT_PROPAGATE;
            });
            pill.connect('clicked', () => {
                this._hideTooltip();
                this._closePopover();
                this._closePreview();
                wm.get_workspace_by_index(idx)?.activate(global.get_current_time());
            });
            this._wsBox.add_child(pill);

            if (isActive && animDir !== 0) {
                pill.set_pivot_point(0.5, 0.5);
                pill.set({
                    translation_x: animDir * 12,
                    scale_x: 0.86,
                    scale_y: 0.86,
                    opacity: 150,
                });
                pill.ease({
                    translation_x: 0,
                    scale_x: 1,
                    scale_y: 1,
                    opacity: 255,
                    duration: 280,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            }
        }

        this._syncPosition();
        this._scheduleSyncPosition();
    }

    // ── Stacks de Pastas Personalizados ──────────────────────────────────
    _expandPath(p) {
        if (!p) return '';
        const trimmed = p.trim();
        if (trimmed === '~') return GLib.get_home_dir();
        if (trimmed.startsWith('~/'))
            return GLib.build_filenamev([GLib.get_home_dir(), trimmed.slice(2)]);
        return trimmed;
    }

    _syncDownloadsStackIcon() {
        if (this._dlIcon && !this._destroyed)
            this._dlIcon.icon_name = resolveStackIcon(this._settings, DOWNLOADS_STACK_KEY);
    }

    _stackIconForPath(dirPath, rawPath = null) {
        return resolveStackIcon(this._settings, dirPath, rawPath);
    }

    _appendStackIconPicker(box, key, altKey = null) {
        const current = resolveStackIcon(this._settings, key, altKey);
        const hasCustom = !!getCustomStackIcon(this._settings, key, altKey);
        const defIcon = defaultStackIcon(key);

        const hdrRow = new St.BoxLayout({x_expand: true});
        hdrRow.add_child(new St.Label({
            text: 'Ícone da Stack',
            style_class: 'sd-stack-icon-hdr',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (hasCustom) {
            const resetBtn = new St.Button({
                label: 'Padrão',
                style_class: 'button sd-dl-act',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            resetBtn.connect('clicked', () => {
                saveStackIcon(this._settings, key, null, altKey);
                this._closePopover();
            });
            hdrRow.add_child(resetBtn);
        }
        box.add_child(hdrRow);

        const grid = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-stack-icon-grid',
        });
        const COLS = 6;
        for (let i = 0; i < STACK_ICONS.length; i += COLS) {
            const row = new St.BoxLayout({style_class: 'sd-stack-icon-row'});
            for (const [iconName] of STACK_ICONS.slice(i, i + COLS)) {
                const active = iconName === current;
                const b = new St.Button({
                    style_class: active ? 'sd-stack-icon-btn sd-stack-icon-btn-active' : 'sd-stack-icon-btn',
                    can_focus: true,
                    child: new St.Icon({
                        icon_name: iconName,
                        icon_size: 16,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    }),
                });
                b.connect('clicked', () => {
                    saveStackIcon(this._settings, key, iconName === defIcon ? null : iconName, altKey);
                    this._closePopover();
                });
                row.add_child(b);
            }
            grid.add_child(row);
        }
        box.add_child(grid);
    }

    _openDownloadsStackMenu(anchor) {
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.get_home_dir();
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: 'Downloads (Stack)', style_class: 'sd-dock-pop-title'}));
        const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
        row.add_child(new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 15}));
        row.add_child(new St.Label({text: 'Abrir pasta Downloads', y_align: Clutter.ActorAlign.CENTER}));
        const openBtn = new St.Button({style_class: 'button agenda-row', can_focus: true, x_expand: true, child: row});
        openBtn.connect('clicked', () => {
            this._closePopover();
            this._openUri(Gio.File.new_for_path(dlPath).get_uri());
        });
        box.add_child(openBtn);
        const addRow = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
        addRow.add_child(new St.Icon({icon_name: 'folder-new-symbolic', icon_size: 15}));
        addRow.add_child(new St.Label({text: 'Adicionar pasta às Stacks…', y_align: Clutter.ActorAlign.CENTER}));
        const addStackBtn = new St.Button({style_class: 'button agenda-row', can_focus: true, x_expand: true, child: addRow});
        addStackBtn.connect('clicked', () => {
            this._closePopover();
            this._openAddStackPopover(anchor);
        });
        box.add_child(addStackBtn);
        this._appendStackIconPicker(box, DOWNLOADS_STACK_KEY);
        this._openPopover(anchor, box);
    }

    _pickDirectoryViaPortal(title, onChosen) {
        try {
            const token = `sd_stack_${GLib.get_monotonic_time()}`;
            const sender = Gio.DBus.session.get_unique_name().slice(1).replace(/\./g, '_');
            const reqPath = `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
            let sigId = 0;
            const cleanup = () => {
                if (sigId) {
                    try { Gio.DBus.session.signal_unsubscribe(sigId); } catch (_e) {}
                    sigId = 0;
                }
            };
            sigId = Gio.DBus.session.signal_subscribe(
                'org.freedesktop.portal.Desktop',
                'org.freedesktop.portal.Request',
                'Response',
                reqPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (_c, _s, _p, _i, _sig, params) => {
                    cleanup();
                    if (this._destroyed) return;
                    try {
                        const [code, results] = params.deepUnpack();
                        if (code !== 0) return;
                        const uris = results?.uris?.deepUnpack?.() ?? [];
                        const first = uris[0];
                        if (!first) return;
                        const path = Gio.File.new_for_uri(first).get_path();
                        if (path && GLib.file_test(path, GLib.FileTest.IS_DIR))
                            onChosen(path);
                    } catch (_e) {}
                }
            );
            const opts = {
                handle_token: new GLib.Variant('s', token),
                directory: new GLib.Variant('b', true),
                modal: new GLib.Variant('b', true),
            };
            Gio.DBus.session.call(
                'org.freedesktop.portal.Desktop',
                '/org/freedesktop/portal/desktop',
                'org.freedesktop.portal.FileChooser',
                'OpenFile',
                new GLib.Variant('(ssa{sv})', ['', title, opts]),
                new GLib.VariantType('(o)'),
                Gio.DBusCallFlags.NONE,
                -1,
                null,
                (conn, res) => {
                    try { conn.call_finish(res); } catch (_e) { cleanup(); }
                }
            );
        } catch (_e) {}
    }

    _addStackFolder(fullPath, chosenIcon = null) {
        if (!fullPath || !GLib.file_test(fullPath, GLib.FileTest.IS_DIR))
            return;
        const cur = this._settings.get_strv('dock-custom-stacks') ?? [];
        const exists = cur.some(p => this._expandPath(p) === fullPath);
        if (chosenIcon && chosenIcon !== '__auto__')
            saveStackIcon(this._settings, fullPath, chosenIcon);
        if (!exists)
            this._settings.set_strv('dock-custom-stacks', [...cur, fullPath]);
        Main.notify('Dock · Stacks', `Pasta "${GLib.path_get_basename(fullPath)}" adicionada.`);
    }

    _openAddStackPopover(anchor) {
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dock-pop-list sd-add-stack-pop',
        });

        // Cabeçalho limpo
        const hdr = new St.BoxLayout({style_class: 'sd-add-stack-hdr', x_expand: true});
        hdr.add_child(new St.Icon({icon_name: 'folder-new-symbolic', icon_size: 16, style: 'color: #64d2ff;'}));
        const hdrCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        hdrCol.add_child(new St.Label({text: 'Adicionar pasta às Stacks', style_class: 'sd-dock-pop-title'}));
        hdrCol.add_child(new St.Label({text: 'Escolha o ícone e a pasta desejada', style_class: 'sd-dock-pop-sub'}));
        hdr.add_child(hdrCol);
        box.add_child(hdr);

        let selectedIcon = '__auto__';
        const iconBtns = [];

        // 1) Seletor visual de ícone simbólico (grade espaçada e homogênea)
        box.add_child(new St.Label({text: 'ÍCONE SIMBÓLICO', style_class: 'sd-add-stack-sec'}));
        const grid = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-stack-ico-grid'});
        const allChoices = [['__auto__', 'Automático'], ...STACK_ICONS];
        const cols = 6;
        const updateSelectedUi = () => {
            for (const [id, b] of iconBtns) {
                if (id === selectedIcon) b.add_style_class_name('sd-stack-ico-btn-on');
                else b.remove_style_class_name('sd-stack-ico-btn-on');
            }
        };
        for (let r = 0; r < allChoices.length; r += cols) {
            const row = new St.BoxLayout({style_class: 'sd-stack-ico-row', x_expand: true});
            row.layout_manager.homogeneous = true;
            const slice = allChoices.slice(r, r + cols);
            for (const [id, label] of slice) {
                const isAuto = id === '__auto__';
                const b = new St.Button({
                    style_class: `button sd-stack-ico-btn${id === selectedIcon ? ' sd-stack-ico-btn-on' : ''}`,
                    can_focus: true,
                    x_expand: true,
                    accessible_name: label,
                    child: isAuto
                        ? new St.Label({text: 'Auto', style: 'font-weight: 700; font-size: 10px;'})
                        : new St.Icon({icon_name: id, icon_size: 15}),
                });
                b.connect('clicked', () => {
                    selectedIcon = id;
                    updateSelectedUi();
                });
                iconBtns.push([id, b]);
                row.add_child(b);
            }
            for (let pad = slice.length; pad < cols; pad++)
                row.add_child(new St.Widget({x_expand: true, reactive: false}));
            grid.add_child(row);
        }
        box.add_child(grid);

        // 2) Escolher pasta (botão de destaque + grade 2 colunas de atalhos rápidos)
        box.add_child(new St.Label({text: 'PASTA', style_class: 'sd-add-stack-sec'}));
        const pickRow = new St.BoxLayout({style_class: 'sd-add-stack-pick-inner', x_align: Clutter.ActorAlign.CENTER});
        pickRow.add_child(new St.Icon({icon_name: 'folder-new-symbolic', icon_size: 15}));
        pickRow.add_child(new St.Label({text: 'Escolher qualquer pasta…', y_align: Clutter.ActorAlign.CENTER}));
        const pickBtn = new St.Button({
            style_class: 'button sd-add-stack-primary',
            can_focus: true,
            x_expand: true,
            child: pickRow,
        });
        pickBtn.connect('clicked', () => {
            const iconCopy = selectedIcon;
            this._closePopover();
            this._pickDirectoryViaPortal('Escolher pasta para a Dock (Stack)', path => {
                this._addStackFolder(path, iconCopy);
            });
        });
        box.add_child(pickBtn);

        const existing = new Set((this._settings.get_strv('dock-custom-stacks') ?? []).map(p => this._expandPath(p)));
        const home = GLib.get_home_dir();
        const candidates = [
            GLib.build_filenamev([home, 'Google Drive']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS) || GLib.build_filenamev([home, 'Documentos']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.build_filenamev([home, 'Imagens']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_MUSIC) || GLib.build_filenamev([home, 'Músicas']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS) || GLib.build_filenamev([home, 'Vídeos']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) || GLib.build_filenamev([home, 'Área de trabalho']),
            GLib.build_filenamev([home, 'Projetos']),
        ].filter((p, i, arr) => p && arr.indexOf(p) === i && !existing.has(p) && GLib.file_test(p, GLib.FileTest.IS_DIR));

        if (candidates.length) {
            const foldersGrid = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-add-stack-folders',
                x_expand: true,
            });
            for (let i = 0; i < candidates.length; i += 2) {
                const fRow = new St.BoxLayout({style_class: 'sd-add-stack-frow', x_expand: true});
                fRow.layout_manager.homogeneous = true;
                const slice = candidates.slice(i, i + 2);
                for (const p of slice) {
                    const name = GLib.path_get_basename(p);
                    const inner = new St.BoxLayout({style_class: 'sd-add-stack-finner', x_expand: true});
                    inner.add_child(new St.Icon({icon_name: resolveStackIcon(this._settings, p), icon_size: 15, style: 'color: rgba(255,255,255,0.82);'}));
                    const lbl = new St.Label({text: name, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    inner.add_child(lbl);
                    const b = new St.Button({
                        style_class: 'button sd-add-stack-fbtn',
                        can_focus: true,
                        x_expand: true,
                        x_align: Clutter.ActorAlign.FILL,
                        child: inner,
                    });
                    b.connect('clicked', () => {
                        this._closePopover();
                        this._addStackFolder(p, selectedIcon);
                    });
                    fRow.add_child(b);
                }
                if (slice.length === 1)
                    fRow.add_child(new St.Widget({x_expand: true, reactive: false}));
                foldersGrid.add_child(fRow);
            }
            box.add_child(foldersGrid);
        }

        this._openPopover(anchor, box);
    }

    _rebuildCustomStacks() {
        if (this._destroyed || !this._customStacksBox)
            return;
        this._customStacksBox.destroy_all_children();
        const rawList = this._settings.get_strv('dock-custom-stacks') ?? [];
        const seen = new Set();
        const sz = this._iconSize();
        const style = this._settings?.get_string('dock-util-style') || 'squircles';
        const sysSz = Math.round(sz * (style === 'minimal' ? 0.68 : 0.56));

        for (const raw of rawList) {
            const full = this._expandPath(raw);
            if (!full || seen.has(full) || !GLib.file_test(full, GLib.FileTest.IS_DIR))
                continue;
            seen.add(full);
            const name = GLib.path_get_basename(full) || 'Pasta';
            const iconName = this._stackIconForPath(full, raw);

            const outer = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                width: sz,
                height: sz,
            });
            outer.set_pivot_point(0.5, 0.85);
            const fan = createStackFanCanvas(sz);
            fan._fanAccent = [1.0, 0.72, 0.25];
            const tile = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'sd-dock-sys-wrap sd-util-tile sd-util-tone-projects',
                width: sz,
                height: sz,
            });
            const ic = new St.Icon({
                icon_name: iconName,
                icon_size: sysSz,
                style_class: 'sd-dock-sys-icon',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const gitDot = new St.Widget({
                style_class: 'sd-util-live-dot sd-util-dot-amber',
                visible: false,
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
                translation_x: -3,
                translation_y: 3,
            });
            tile.add_child(ic);
            tile.add_child(gitDot);
            outer.add_child(fan);
            outer.add_child(tile);

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-app-col',
            });
            col.add_child(outer);
            const dots = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style_class: 'sd-dock-dots'});
            dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
            col.add_child(dots);

            const btn = new St.Button({
                style_class: 'sd-dock-item',
                can_focus: true,
                button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
                child: col,
            });
            btn._dockWrap = tile;
            btn._dockIcon = ic;
            btn._magTarget = outer;
            btn._gitDot = gitDot;
            btn._stackPath = full;
            btn._stackRaw = raw;
            btn._stackName = name;
            btn._stackMeta = null;

            btn.connect('enter-event', () => {
                fan.setFanHover(true);
                this._showTooltip(btn, name);
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('leave-event', () => {
                fan.setFanHover(false);
                this._hideTooltip();
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('button-press-event', (_a, ev) => {
                const b = ev.get_button();
                if (b === 2) {
                    this._hideTooltip();
                    this._closePopover();
                    this._openUri(Gio.File.new_for_path(full).get_uri());
                    return Clutter.EVENT_STOP;
                }
                if (b === 3) {
                    this._hideTooltip();
                    this._openStackMenu(btn, raw, full, name);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('clicked', () => {
                this._hideTooltip();
                this._openFolderStack(btn, full, name);
            });
            this._customStacksBox.add_child(btn);
        }
        this._syncDockItemsVisibility();
        this._refreshCustomStacksMeta();
        this._syncPosition();
        this._scheduleSyncPosition();
    }

    _refreshCustomStacksMeta() {
        if (this._destroyed || !this._customStacksBox) return;
        for (const btn of this._customStacksBox.get_children()) {
            const p = btn._stackPath;
            if (!p) continue;
            scanStackMetaAsync(p).then(meta => {
                if (this._destroyed || !btn.get_stage()) return;
                btn._stackMeta = meta;
                if (btn._gitDot)
                    btn._gitDot.visible = meta.dirtyCount > 0;
            }).catch(() => {});
        }
    }

    _openStackMenu(anchor, rawPath, fullPath, name) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: name, style_class: 'sd-dock-pop-title'}));
        const addItem = (label, iconName, cb, cls = '') => {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 15}));
            row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: `button agenda-row ${cls}`.trim(), can_focus: true, x_expand: true, child: row});
            b.connect('clicked', () => { this._closePopover(); cb(); });
            box.add_child(b);
        };
        addItem('Abrir pasta', 'folder-open-symbolic', () => this._openUri(Gio.File.new_for_path(fullPath).get_uri()));
        addItem('Adicionar outra pasta às Stacks…', 'folder-new-symbolic', () => this._openAddStackPopover(anchor));
        this._appendStackIconPicker(box, fullPath, rawPath);
        addItem('Remover Stack da Dock', 'user-trash-symbolic', () => {
            saveStackIcon(this._settings, fullPath, null, rawPath);
            const cur = this._settings.get_strv('dock-custom-stacks').filter(p => p !== rawPath && this._expandPath(p) !== fullPath);
            this._settings.set_strv('dock-custom-stacks', cur);
        }, 'sd-dock-danger');
        this._openPopover(anchor, box);
    }

    _openFolderStack(anchor, dirPath, title) {
        const dir = Gio.File.new_for_path(dirPath);
        let gridMode = this._settings.get_boolean('dock-stack-grid');
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: gridMode ? 'sd-dock-pop-list sd-dock-stack sd-dock-stack-grid' : 'sd-dock-pop-list sd-dock-stack',
        });

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-dock-stack-hdr'});
        hdr.add_child(new St.Label({text: title, style_class: 'sd-dock-pop-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));

        const modeIcon = new St.Icon({
            icon_name: gridMode ? 'view-list-symbolic' : 'view-grid-symbolic',
            icon_size: 14,
        });
        const modeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Alternar Grade / Lista',
            child: modeIcon,
        });
        hdr.add_child(modeBtn);

        const openDirBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 15}),
        });
        openDirBtn.connect('clicked', () => {
            this._closePopover();
            this._openUri(dir.get_uri());
        });
        hdr.add_child(openDirBtn);
        box.add_child(hdr);

        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        list.add_child(new St.Label({text: 'Carregando...', style_class: 'casa-state'}));
        box.add_child(list);

        this._openPopover(anchor, box);

        let showMore = false;
        let cachedItems = [];
        const revealUri = uri => {
            this._closePopover();
            try {
                Gio.DBus.session.call(
                    'org.freedesktop.FileManager1',
                    '/org/freedesktop/FileManager1',
                    'org.freedesktop.FileManager1',
                    'ShowItems',
                    new GLib.Variant('(ass)', [[uri], '']),
                    null, Gio.DBusCallFlags.NONE, 3000, null,
                    (conn, r) => {
                        try { conn.call_finish(r); }
                        catch (_e) { this._openUri(dir.get_uri()); }
                    }
                );
            } catch (_e) {
                this._openUri(dir.get_uri());
            }
        };

        const render = () => {
            list.destroy_all_children();
            box.style_class = gridMode
                ? 'sd-dock-pop-list sd-dock-stack sd-dock-stack-grid'
                : 'sd-dock-pop-list sd-dock-stack';
            modeIcon.icon_name = gridMode ? 'view-list-symbolic' : 'view-grid-symbolic';
            if (!cachedItems.length) {
                list.add_child(new St.Label({text: 'Pasta vazia · Arraste arquivos aqui', style_class: 'casa-state'}));
                return;
            }
            const limit = showMore ? 12 : 6;
            if (gridMode) {
                list.add_child(buildStackGridView(dir, cachedItems, {
                    limit,
                    onOpen: uri => { this._closePopover(); this._openUri(uri); },
                    onReveal: uri => revealUri(uri),
                    onDragStart: () => this._closePopover(),
                }));
            } else {
                for (const info of cachedItems.slice(0, limit)) {
                    const name = info.get_name();
                    const child = dir.get_child(name);
                    const isDir = info.get_file_type() === Gio.FileType.DIRECTORY;
                    const meta = isDir ? 'Pasta' : formatBytes(info.get_size());

                    const wrap = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
                    const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                    row.add_child(new St.Icon({gicon: info.get_icon(), icon_size: 20, y_align: Clutter.ActorAlign.CENTER}));
                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                    col.add_child(new St.Label({
                        text: name.length > 26 ? `${name.slice(0, 25)}…` : name,
                        style_class: 'agenda-title',
                    }));
                    col.add_child(new St.Label({text: meta, style_class: 'agenda-when'}));
                    row.add_child(col);

                    const mainBtn = new St.Button({
                        style_class: 'sd-dl-main',
                        can_focus: true,
                        x_expand: true,
                        x_align: Clutter.ActorAlign.FILL,
                        child: row,
                    });
                    mainBtn.connect('clicked', () => {
                        if (mainBtn._sdDragged) {
                            mainBtn._sdDragged = false;
                            return;
                        }
                        this._closePopover();
                        this._openUri(child.get_uri());
                    });
                    if (child.get_path())
                        attachQuickLook(mainBtn, child.get_path());
                    if (!isDir) {
                        attachFileDrag(mainBtn, {
                            path: child.get_path(),
                            name,
                            gicon: info.get_icon(),
                            onDragStart: () => { closeQuickLook(); this._closePopover(); },
                        });
                    }
                    const fb = new St.Button({
                        style_class: 'button sd-dl-act',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                        child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 14}),
                    });
                    fb.connect('clicked', () => revealUri(child.get_uri()));
                    wrap.add_child(mainBtn);
                    wrap.add_child(fb);
                    list.add_child(wrap);
                }
            }
            if (!showMore && cachedItems.length > 6) {
                const moreBtn = new St.Button({
                    label: `+ Ver mais (${cachedItems.length - 6})`,
                    style_class: 'button casa-pill',
                    can_focus: true,
                    x_expand: true,
                });
                moreBtn.connect('clicked', () => { showMore = true; render(); });
                list.add_child(moreBtn);
            }
        };

        modeBtn.connect('clicked', () => {
            gridMode = !gridMode;
            this._settings.set_boolean('dock-stack-grid', gridMode);
            render();
        });

        dir.enumerate_children_async(
            'standard::name,standard::size,standard::icon,standard::type,time::modified,standard::is-hidden',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(60, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close(null);
                            if (this._destroyed || !this._popover || !list.get_stage())
                                return;
                            cachedItems = infos
                                .filter(i => !i.get_is_hidden())
                                .sort((a, b) => (b.get_modification_date_time()?.to_unix() ?? 0) -
                                    (a.get_modification_date_time()?.to_unix() ?? 0));
                            render();
                        } catch (_e2) {}
                    });
                } catch (_e) {}
            });
    }

    _copyFilesToFolder(paths, destDir, folderName) {
        let copied = 0;
        let failed = 0;
        const total = paths.length;
        const doneOne = () => {
            if (copied + failed < total) return;
            if (copied > 0)
                Main.notify('ShellDeck', `${copied} arquivo(s) copiado(s) para ${folderName}`);
            else if (failed > 0)
                Main.notify('ShellDeck', `Não foi possível copiar para ${folderName}`);
        };
        for (const p of paths) {
            const src = Gio.File.new_for_path(p);
            const base = GLib.path_get_basename(p);
            let targetPath = GLib.build_filenamev([destDir, base]);
            if (GLib.file_test(targetPath, GLib.FileTest.EXISTS)) {
                const dot = base.lastIndexOf('.');
                const stem = dot > 0 ? base.slice(0, dot) : base;
                const ext = dot > 0 ? base.slice(dot) : '';
                for (let n = 2; n < 1000; n++) {
                    const cand = GLib.build_filenamev([destDir, `${stem} (${n})${ext}`]);
                    if (!GLib.file_test(cand, GLib.FileTest.EXISTS)) {
                        targetPath = cand;
                        break;
                    }
                }
            }
            if (GLib.file_test(p, GLib.FileTest.IS_DIR)) {
                runCmdAsync(['cp', '-r', '--', p, targetPath], 0).then(() => {
                    copied++;
                    doneOne();
                }).catch(() => {
                    failed++;
                    doneOne();
                });
            } else {
                const dst = Gio.File.new_for_path(targetPath);
                src.copy_async(dst, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                    try {
                        f.copy_finish(res);
                        copied++;
                    } catch (_e) {
                        failed++;
                    }
                    doneOne();
                });
            }
        }
    }

    // ── Badges de Notificações por App ───────────────────────────────────
    _setupNotificationBadges() {
        const tray = Main.messageTray;
        if (!tray)
            return;
        for (const src of tray.getSources?.() ?? [])
            this._trackNotifSource(src);
        tray.connectObject(
            'source-added', (_t, src) => {
                this._trackNotifSource(src);
                this._refreshNotifBadges();
            },
            'source-removed', (_t, src) => {
                this._untrackNotifSource(src);
                this._refreshNotifBadges();
            },
            this);
        this._refreshNotifBadges();
    }

    _trackNotifSource(src) {
        if (!src || this._trackedSources.has(src))
            return;
        this._trackedSources.add(src);
        try {
            src.connectObject(
                'notify::count', () => this._refreshNotifBadges(),
                'destroy', () => {
                    this._trackedSources.delete(src);
                    this._refreshNotifBadges();
                },
                this);
        } catch (_e) {}
    }

    _untrackNotifSource(src) {
        if (!src || !this._trackedSources.has(src))
            return;
        this._trackedSources.delete(src);
        try { src.disconnectObject(this); } catch (_e) {}
    }

    _computeNotifCounts() {
        const map = new Map();
        const addCount = (key, n) => {
            if (!key || n <= 0) return;
            const k = key.toLowerCase();
            map.set(k, (map.get(k) ?? 0) + n);
        };
        const sources = Main.messageTray?.getSources?.() ?? [];
        for (const src of sources) {
            const n = src.count ?? src.notifications?.length ?? 0;
            if (n <= 0)
                continue;
            const appId = src.app?.get_id?.() || src._appId || '';
            if (appId) {
                addCount(appId, n);
                addCount(appId.replace(/\.desktop$/i, ''), n);
            }
            if (src.title)
                addCount(src.title, n);
        }
        return map;
    }

    _getAppNotifCount(app) {
        if (!this._settings?.get_boolean('dock-show-badges') || !app)
            return 0;
        const id = (app.get_id?.() || '').toLowerCase();
        const idShort = id.replace(/\.desktop$/i, '');
        const name = (app.get_name?.() || '').toLowerCase();
        const trayN = this._notifCounts.get(id) || this._notifCounts.get(idShort) || this._notifCounts.get(name) || 0;
        const uEntry = this._unityProgress?.getEntry(app);
        const unityN = uEntry?.countVisible && uEntry.count > 0 ? uEntry.count : 0;
        return Math.max(trayN, unityN);
    }

    _refreshNotifBadges() {
        if (this._destroyed)
            return;
        this._notifCounts = this._computeNotifCounts();
        if (!this._appsBox)
            return;
        for (const box of [this._appsBox, this._foldersBox]) {
            if (!box) continue;
            for (const btn of box.get_children()) {
                if (!btn._notifBadge)
                    continue;
                if (btn._dockApp) {
                    const n = this._getAppNotifCount(btn._dockApp);
                    btn._notifBadge.visible = n > 0;
                    if (n > 0)
                        btn._notifBadge.text = n > 99 ? '99+' : String(n);
                } else if (btn._appFolder) {
                    const n = this._getFolderNotifCount(btn._appFolder);
                    btn._notifBadge.visible = n > 0;
                    if (n > 0)
                        btn._notifBadge.text = n > 99 ? '99+' : String(n);
                }
            }
        }
    }

    _getFolderNotifCount(folder) {
        if (!folder?.apps?.length)
            return 0;
        let sum = 0;
        for (const id of folder.apps) {
            const app = this._appSys.lookup_app(id);
            if (app)
                sum += this._getAppNotifCount(app);
        }
        return sum;
    }

    // ── Ampliação Magnética Sutil & Bounce ao Abrir ──────────────────────
    _getDockItemButtons() {
        const out = [];
        if (this._appsGridBtn?.visible) out.push(this._appsGridBtn);
        if (this._appsBox) {
            for (const c of this._appsBox.get_children())
                if (c.visible && !c._isSeparator) out.push(c);
        }
        if (this._foldersBox) {
            for (const c of this._foldersBox.get_children())
                if (c.visible) out.push(c);
        }
        if (this._customStacksBox) {
            for (const c of this._customStacksBox.get_children())
                if (c.visible) out.push(c);
        }
        for (const b of [this._geminiBtn, this._shelfBtn, this._downloadsBtn, this._lanDropBtn, this._phoneBtn, this._trashBtn]) {
            if (b?.visible) out.push(b);
        }
        return out;
    }

    _onDockMotion(ev) {
        if (this._destroyed || this._dndActive || this._dockInternalDrag || this._overviewDragging)
            return;
        const lvl = this._settings.get_int('dock-magnify');
        if (lvl <= 0)
            return;
        // Nível 1 ("Sutil", padrão): ampliação bem discreta (1.15×) e elevação leve (5px)
        // Nível 2 ("Médio"): 1.26× e 10px
        const maxScale = lvl === 1 ? 1.15 : 1.26;
        const maxLift = lvl === 1 ? 5 : 10;
        const sigma = lvl === 1 ? 76 : 96;
        const [mx] = ev.get_coords();
        const denom = 2 * sigma * sigma;

        for (const btn of this._getDockItemButtons()) {
            const target = btn._magTarget;
            if (!target || btn._bouncing || !btn.visible || !btn.mapped)
                continue;
            const [bx] = btn.get_transformed_position();
            const [bw] = btn.get_transformed_size();
            if (!Number.isFinite(bx) || !Number.isFinite(bw) || bw < 1)
                continue;
            const dx = mx - (bx + bw / 2);
            const f = Math.exp(-(dx * dx) / denom);
            if (!Number.isFinite(f))
                continue;
            const s = 1 + (maxScale - 1) * f;
            target.remove_all_transitions();
            target.set_scale(s, s);
            target.translation_y = -maxLift * f;
        }
    }

    _resetMagnify() {
        if (this._destroyed || this._rebuildingApps)
            return;
        for (const btn of this._getDockItemButtons()) {
            const target = btn?._magTarget;
            if (!target || btn._bouncing || !target.get_stage?.())
                continue;
            try {
                target.ease({
                    scale_x: 1,
                    scale_y: 1,
                    translation_y: 0,
                    duration: 150,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } catch (_e) {}
        }
    }

    _bounceIcon(btn, appId = null, hops = null) {
        if (this._destroyed || !this._settings.get_boolean('dock-bounce'))
            return;
        const target = btn?._magTarget;
        if (!target || !target.get_stage())
            return;
        // 3 saltos elásticos suaves (~1.25s) com leve squash & stretch estilo macOS
        const seq = hops ?? [
            {y: -26, upMs: 245, downMs: 225, sxUp: 0.94, syUp: 1.07, sxLand: 1.06, syLand: 0.94},
            {y: -18, upMs: 215, downMs: 200, sxUp: 0.96, syUp: 1.04, sxLand: 1.03, syLand: 0.97},
            {y: -9,  upMs: 175, downMs: 170, sxUp: 0.98, syUp: 1.02, sxLand: 1.00, syLand: 1.00},
        ];
        if (appId && !hops) {
            const totalMs = seq.reduce((s, h) => s + h.upMs + h.downMs, 0);
            this._bounceUntil.set(appId, Date.now() + totalMs);
        }
        btn._bouncing = true;
        target.remove_all_transitions();

        const runStep = i => {
            if (this._destroyed || !target.get_stage() || i >= seq.length) {
                btn._bouncing = false;
                if (target.get_stage())
                    target.ease({scale_x: 1, scale_y: 1, translation_y: 0, duration: 90, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                return;
            }
            const h = seq[i];
            target.ease({
                translation_y: h.y,
                scale_x: h.sxUp,
                scale_y: h.syUp,
                duration: h.upMs,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    if (this._destroyed || !target.get_stage()) { btn._bouncing = false; return; }
                    target.ease({
                        translation_y: 0,
                        scale_x: h.sxLand,
                        scale_y: h.syLand,
                        duration: h.downMs,
                        mode: Clutter.AnimationMode.EASE_IN_QUAD,
                        onComplete: () => runStep(i + 1),
                    });
                },
            });
        };
        runStep(0);
    }

    // ── Scroll Inteligente (trocar janelas do app ou trocar workspace) ────
    _scrollDir(ev) {
        const dir = ev.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT)
            return -1;
        if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT)
            return 1;
        if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [dx, dy] = ev.get_scroll_delta();
            if (Math.abs(dy) > 0.18) return dy > 0 ? 1 : -1;
            if (Math.abs(dx) > 0.18) return dx > 0 ? 1 : -1;
        }
        return 0;
    }

    _onAppScroll(ev, app, wins, btn) {
        const d = this._scrollDir(ev);
        if (!d)
            return Clutter.EVENT_PROPAGATE;

        // Scroll sobre app com áudio ativo (quando tem 0–1 janela ou com Shift pressionado):
        // ajusta o volume individual daquele aplicativo no PipeWire
        const shiftHeld = (ev.get_state() & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const audioState = this._appAudio?.getAppAudioState(app);
        if (audioState?.hasAudio && (shiftHeld || !wins || wins.length <= 1)) {
            const now = Date.now();
            if (now - this._lastScrollMs < 70)
                return Clutter.EVENT_STOP;
            this._lastScrollMs = now;
            const delta = d < 0 ? 5 : -5;
            const res = this._appAudio.adjustAppVolume(app, delta);
            if (res) {
                btn?._overlayCanvas?.flashVolume(res.volumePct, res.muted);
                this._showTooltip(btn, `${app.get_name()} · ${res.muted ? 'Mudo' : `Volume ${res.volumePct}%`}`);
            }
            return Clutter.EVENT_STOP;
        }

        if (!wins || wins.length < 2)
            return Clutter.EVENT_PROPAGATE;
        const now = Date.now();
        if (now - this._lastScrollMs < 170)
            return Clutter.EVENT_STOP;
        this._lastScrollMs = now;
        const idx = wins.findIndex(w => w.has_focus());
        const nextIdx = idx < 0 ? 0 : (idx + d + wins.length) % wins.length;
        this._closePreview();
        Main.activateWindow(wins[nextIdx]);
        return Clutter.EVENT_STOP;
    }

    _syncUnityProgress() {
        if (this._destroyed || !this._appsBox)
            return;
        for (const btn of this._appsBox.get_children()) {
            if (!btn._dockApp || !btn._overlayCanvas)
                continue;
            const entry = this._unityProgress?.getEntry(btn._dockApp);
            btn._overlayCanvas.setProgress(Boolean(entry?.visible), entry?.progress ?? 0);
        }
    }

    _onDockScroll(ev) {
        const d = this._scrollDir(ev);
        if (!d)
            return Clutter.EVENT_PROPAGATE;
        const now = Date.now();
        if (now - this._lastScrollMs < 210)
            return Clutter.EVENT_STOP;
        this._lastScrollMs = now;
        const wm = global.workspace_manager;
        const cur = wm.get_active_workspace_index();
        const next = Math.max(0, Math.min(wm.n_workspaces - 1, cur + d));
        if (next !== cur) {
            this._closePopover();
            this._closePreview();
            wm.get_workspace_by_index(next)?.activate(global.get_current_time());
        }
        return Clutter.EVENT_STOP;
    }

    // ── Prévia ao Vivo de Janelas no Hover (Clutter.Clone) ───────────────
    _cancelPreviewShow() {
        if (this._previewShowId) {
            GLib.source_remove(this._previewShowId);
            this._previewShowId = 0;
        }
    }

    _cancelPreviewHide() {
        if (this._previewHideId) {
            GLib.source_remove(this._previewHideId);
            this._previewHideId = 0;
        }
    }

    _schedulePreviewShow(btn, app, wins) {
        this._cancelPreviewShow();
        this._cancelPreviewHide();
        if (!this._settings.get_boolean('dock-previews') || !wins.length || this._popover || this._dndActive)
            return;
        if (this._previewBox && this._previewApp === app)
            return;
        const delay = this._previewBox ? 110 : 280;
        this._previewShowId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._previewShowId = 0;
            if (!this._destroyed && btn.get_stage() && !this._popover && !this._dndActive)
                this._showWindowPreviews(btn, app, wins);
            return GLib.SOURCE_REMOVE;
        });
    }

    _schedulePreviewHide(delayMs = 240) {
        this._cancelPreviewShow();
        if (!this._previewBox)
            return;
        this._cancelPreviewHide();
        this._previewHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._previewHideId = 0;
            if (!this._previewHover)
                this._closePreview();
            return GLib.SOURCE_REMOVE;
        });
    }

    _positionPreview(anchor) {
        if (!this._previewBox || this._destroyed || !this._previewBox.get_stage() || !anchor?.get_stage())
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        const [, pw] = this._previewBox.get_preferred_width(-1);
        const [, ph] = this._previewBox.get_preferred_height(-1);
        const w = Math.round(this._previewBox.width || pw);
        const h = Math.round(this._previewBox.height || ph);
        let px = Math.round(ax + aw / 2 - w / 2);
        let py = Math.round(dy - h - 12);
        if (mon) {
            px = Math.max(mon.x + 12, Math.min(px, mon.x + mon.width - w - 12));
            py = Math.max(mon.y + Main.panel.height + 8, Math.min(py, mon.y + mon.height - h - 12));
        }
        this._previewBox.set_position(px, py);
    }

    _showWindowPreviews(anchor, app, wins) {
        this._closePreview();
        if (!wins?.length || this._destroyed || !anchor?.get_stage())
            return;
        this._hideTooltip();

        const pop = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dock-popover sd-dock-preview-pop',
            reactive: true,
        });
        const hdr = new St.BoxLayout({style_class: 'sd-dock-preview-hdr', x_expand: true});
        hdr.add_child(new St.Label({
            text: app.get_name(),
            style_class: 'sd-dock-pop-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const audioSt = this._appAudio?.getAppAudioState(app);
        if (audioSt?.hasAudio) {
            const muteHdrBtn = new St.Button({
                style_class: `sd-preview-hdr-btn${audioSt.muted ? ' muted' : ''}`,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: audioSt.muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic',
                    icon_size: 13,
                }),
            });
            muteHdrBtn.connect('clicked', () => {
                const res = this._appAudio.toggleAppMute(app);
                if (!res) return;
                muteHdrBtn.child.icon_name = res.muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
                if (res.muted) muteHdrBtn.add_style_class_name('muted');
                else muteHdrBtn.remove_style_class_name('muted');
                anchor?._overlayCanvas?.flashVolume(res.volumePct, res.muted);
            });
            hdr.add_child(muteHdrBtn);
        }
        if (wins.length >= 2) {
            const exposeBtn = new St.Button({
                style_class: 'sd-preview-hdr-btn',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: 'view-grid-symbolic', icon_size: 13}),
            });
            exposeBtn.connect('clicked', () => {
                this._closePreview();
                this._appExpose?.open(app, wins);
            });
            hdr.add_child(exposeBtn);
        }
        if (wins.length > 5) {
            hdr.add_child(new St.Label({
                text: `+${wins.length - 5}`,
                style_class: 'sd-dock-preview-more',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        pop.add_child(hdr);

        const row = new St.BoxLayout({style_class: 'sd-dock-preview-row'});
        const THUMB_W = 192;
        const THUMB_H = 112;

        const shown = wins.slice(0, 5);
        for (const w of shown) {
            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: `sd-dock-preview-card${w.has_focus() ? ' sd-dock-preview-card-active' : ''}`,
                reactive: true,
            });

            const cardTop = new St.BoxLayout({style_class: 'sd-dock-preview-top', x_expand: true});
            const rawTitle = w.get_title() || app.get_name();
            cardTop.add_child(new St.Label({
                text: rawTitle.length > 22 ? `${rawTitle.slice(0, 21)}…` : rawTitle,
                style_class: 'sd-dock-preview-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const closeBtn = new St.Button({
                style_class: 'button sd-dock-preview-close',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            closeBtn.connect('clicked', () => {
                w.delete(global.get_current_time());
                card.destroy();
                if (row.get_n_children() === 0)
                    this._closePreview();
            });
            cardTop.add_child(closeBtn);
            card.add_child(cardTop);

            // Miniatura ao vivo via Clutter.Clone
            let thumbChild = null;
            try {
                const winActor = w.get_compositor_private?.();
                const [aw, ah] = winActor ? winActor.get_size() : [0, 0];
                if (winActor && aw > 0 && ah > 0) {
                    const scale = Math.min(THUMB_W / aw, THUMB_H / ah);
                    thumbChild = new Clutter.Clone({
                        source: winActor,
                        width: Math.max(1, Math.round(aw * scale)),
                        height: Math.max(1, Math.round(ah * scale)),
                    });
                }
            } catch (_e) { /* fallback para ícone abaixo */ }
            if (!thumbChild)
                thumbChild = app.create_icon_texture(52);

            const thumbBtn = new St.Button({
                style_class: 'sd-dock-preview-thumb',
                width: THUMB_W,
                height: THUMB_H,
                can_focus: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: thumbChild,
            });
            thumbBtn.connect('clicked', () => {
                this._closePreview();
                activateWindowReliably(w);
            });
            card.add_child(thumbBtn);

            // Micro-ações rápidas da janela (Fixar no topo, Edge Stash, Snap Esq/Dir)
            const actBar = new St.BoxLayout({style_class: 'sd-preview-act-bar', x_align: Clutter.ActorAlign.CENTER});
            const mkAct = (iconName, tip, cb) => {
                const b = new St.Button({
                    style_class: 'sd-preview-act-btn',
                    can_focus: true,
                    accessible_name: tip,
                    child: new St.Icon({icon_name: iconName, icon_size: 12}),
                });
                b.connect('clicked', () => {
                    this._closePreview();
                    cb();
                });
                return b;
            };
            actBar.add_child(mkAct('view-pin-symbolic', 'Fixar no topo', () =>
                global._shelldeck?.windowPinPip?.toggleWindowPin?.(w)));
            actBar.add_child(mkAct('go-last-symbolic', 'Guardar no Edge Stash', () =>
                global._shelldeck?.edgeStash?.stashWindow?.(w)));
            actBar.add_child(mkAct('object-flip-horizontal-symbolic', 'Snap esquerda', () =>
                snapWindowHalf(w, 'left')));
            actBar.add_child(mkAct('go-next-symbolic', 'Snap direita', () =>
                snapWindowHalf(w, 'right')));
            card.add_child(actBar);

            row.add_child(card);
        }
        pop.add_child(row);

        pop.connect('enter-event', () => {
            this._previewHover = true;
            this._cancelPreviewHide();
            return Clutter.EVENT_PROPAGATE;
        });
        pop.connect('leave-event', () => {
            this._previewHover = false;
            this._schedulePreviewHide(200);
            this._scheduleHideCheck(350);
            return Clutter.EVENT_PROPAGATE;
        });

        this._previewBox = pop;
        this._previewApp = app;
        pop.connectObject('notify::allocation', () => this._positionPreview(anchor), pop);
        Main.layoutManager.addChrome(pop, {affectsStruts: false, trackFullscreen: false});
        pop.set({opacity: 0, translation_y: 6});

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._previewBox !== pop || this._destroyed || !pop.get_stage())
                return GLib.SOURCE_REMOVE;
            this._positionPreview(anchor);
            pop.ease({opacity: 255, translation_y: 0, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }

    _closePreview() {
        this._cancelPreviewShow();
        this._cancelPreviewHide();
        this._previewHover = false;
        this._previewApp = null;
        if (!this._previewBox)
            return;
        try { Main.layoutManager.removeChrome(this._previewBox); } catch (_e) {}
        this._previewBox.destroy();
        this._previewBox = null;
    }

    // ── Apps Fixados por Workspace (unificados com as Pastas de Workspace) ──
    _getWsFavIds(wsIdx) {
        const fallback = this._favs.getFavorites().map(a => a.get_id());
        return getWorkspaceAppIds(this._settings, wsIdx, fallback);
    }

    _setWsFavIds(wsIdx, ids) {
        setWorkspaceAppIds(this._settings, wsIdx, ids);
    }

    _isAppPinned(appId) {
        if (!this._settings.get_boolean('dock-per-workspace'))
            return this._favs.isFavorite(appId);
        const wsIdx = global.workspace_manager.get_active_workspace_index();
        return this._getWsFavIds(wsIdx).includes(appId);
    }

    _toggleAppPin(appId) {
        if (!this._settings.get_boolean('dock-per-workspace')) {
            if (this._favs.isFavorite(appId))
                this._favs.removeFavorite(appId);
            else
                this._favs.addFavorite(appId);
            return;
        }
        const wsIdx = global.workspace_manager.get_active_workspace_index();
        const cur = this._getWsFavIds(wsIdx);
        if (cur.includes(appId))
            this._setWsFavIds(wsIdx, cur.filter(id => id !== appId));
        else
            this._setWsFavIds(wsIdx, [...cur, appId]);
    }

    _scheduleRebuild() {
        if (this._rebuildId || this._destroyed)
            return;
        this._rebuildId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._rebuildId = 0;
            if (!this._destroyed)
                this._rebuildApps();
            return GLib.SOURCE_REMOVE;
        });
    }

    _getLiveAppWins(app) {
        if (!app)
            return {allWins: [], wins: []};
        const perWs = this._settings.get_boolean('dock-per-workspace');
        const activeWs = global.workspace_manager.get_active_workspace();
        const allWins = app.get_windows().filter(w => !w.is_skip_taskbar());
        const wins = perWs
            ? allWins.filter(w => w.get_workspace() === activeWs || w.is_on_all_workspaces())
            : allWins;
        return {allWins, wins, perWs};
    }

    _refreshFocusAndDots() {
        if (this._destroyed || !this._appsBox?.get_stage() || this._rebuildingApps)
            return;
        const focusedApp = this._tracker.focus_app;
        const perWs = this._settings.get_boolean('dock-per-workspace');
        for (const btn of this._appsBox.get_children()) {
            const app = btn._dockApp;
            if (!app) continue;
            const {wins} = this._getLiveAppWins(app);
            const isRunning = wins.length > 0;
            const isFocused = app === focusedApp && (!perWs || isRunning);
            if (isFocused)
                btn.add_style_class_name('sd-dock-item-focused');
            else
                btn.remove_style_class_name('sd-dock-item-focused');

            const dots = btn._dotsBox;
            if (dots) {
                const count = Math.min(wins.length, 3);
                if (btn._lastDotCount !== count || btn._lastDotFocused !== isFocused) {
                    btn._lastDotCount = count;
                    btn._lastDotFocused = isFocused;
                    dots.destroy_all_children();
                    for (let i = 0; i < count; i++) {
                        dots.add_child(new St.Widget({
                            style_class: `sd-dock-dot${isFocused ? ' sd-dock-dot-active' : ''}`,
                        }));
                    }
                    if (!isRunning)
                        dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
                }
            }
        }
        if (this._foldersBox) {
            for (const btn of this._foldersBox.get_children()) {
                const folder = btn._appFolder;
                if (!folder) continue;
                const winCount = this._countFolderWorkspaceWindows(folder);
                if (winCount > 0)
                    btn.add_style_class_name('sd-dock-item-focused');
                else
                    btn.remove_style_class_name('sd-dock-item-focused');

                const dots = btn._dotsBox;
                const dotCount = Math.min(winCount, 3);
                if (dots && btn._lastFolderDotCount !== dotCount) {
                    btn._lastFolderDotCount = dotCount;
                    dots.destroy_all_children();
                    const activeDotStyle = `background-color: ${folder.color}; box-shadow: 0 0 8px ${folder.color};`;
                    const idleDotStyle = `background-color: ${folder.color}; opacity: 0.45;`;
                    for (let i = 0; i < dotCount; i++) {
                        const dot = new St.Widget({style_class: 'sd-dock-dot sd-dock-dot-active'});
                        dot.set_style(activeDotStyle);
                        dots.add_child(dot);
                    }
                    if (dotCount === 0) {
                        const ctxDot = new St.Widget({style_class: 'sd-dock-dot'});
                        ctxDot.set_style(idleDotStyle);
                        dots.add_child(ctxDot);
                    }
                }
            }
        }
    }

    _rebuildApps() {
        if (this._destroyed || !this._appsBox?.get_stage())
            return;
        if (this._dockInternalDrag) {
            this._pendingRebuildAfterDrag = true;
            return;
        }
        this._pendingRebuildAfterDrag = false;
        this._rebuildingApps = true;
        try {
            this._appsBox.destroy_all_children();
            this._foldersBox?.destroy_all_children();
        } finally {
            this._rebuildingApps = false;
        }

        const perWs = this._settings.get_boolean('dock-per-workspace');
        const activeWs = global.workspace_manager.get_active_workspace();
        const activeWsIdx = global.workspace_manager.get_active_workspace_index();
        const fallbackFavIds = this._favs.getFavorites().map(a => a.get_id());

        // Com favoritos por workspace ativos, mostra as 2 pastas dinâmicas dos outros workspaces;
        // com favoritos globais (perWs desligado), mostra todas as 3 pastas para nenhuma sumir.
        const folders = perWs
            ? getDynamicWorkspaceFolders(this._settings, activeWsIdx, fallbackFavIds)
            : getAllWorkspaceFolders(this._settings, fallbackFavIds);

        let favs;
        if (perWs) {
            favs = this._getWsFavIds(activeWsIdx)
                .map(id => this._appSys.lookup_app(id))
                .filter(Boolean);
        } else {
            favs = this._favs.getFavorites();
        }

        const favSet = new Set(favs);
        const isInternalHelper = a => {
            const id = a.get_id?.() ?? '';
            if (id.includes('br.brunogama.shelldeck.GeminiWeb'))
                return true;
            const wins = a.get_windows?.() ?? [];
            return wins.length > 0 && wins.every(w =>
                w.get_gtk_application_id?.() === 'br.brunogama.shelldeck.GeminiWeb' ||
                w.get_wm_class?.() === 'br.brunogama.shelldeck.GeminiWeb');
        };
        const running = this._appSys.get_running().filter(a => {
            if (favSet.has(a) || isInternalHelper(a)) return false;
            if (!perWs) return true;
            return a.get_windows().some(w => !w.is_skip_taskbar() &&
                (w.get_workspace() === activeWs || w.is_on_all_workspaces()));
        });
        const all = [...favs, ...running];
        const focusedApp = this._tracker.focus_app;
        const sz = this._iconSize();

        // ── Ilha dedicada de Pastas de Apps / Pastas de Contexto (entre Favoritos e Stacks) ──
        const activeProfile = getWorkspaceProfile(this._settings);
        if (this._foldersBox) {
            for (const folder of folders) {
                const folderBtn = this._makeAppFolderButton(folder, sz, activeProfile, focusedApp);
                this._foldersBox.add_child(folderBtn);
            }
            const hasFolders = folders.length > 0;
            if (this._foldersIsland)
                this._foldersIsland.visible = hasFolders;
            if (this._foldersSep)
                this._foldersSep.visible = hasFolders && !this._isSplitIslands();
            this._syncBlursVisibility();
        }

        for (const app of all) {
            const allWins = app.get_windows().filter(w => !w.is_skip_taskbar());
            const wins = perWs
                ? allWins.filter(w => w.get_workspace() === activeWs || w.is_on_all_workspaces())
                : allWins;
            const isRunning = wins.length > 0;
            const isFocused = app === focusedApp && (!perWs || isRunning);

            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-app-col',
            });

            // Ícone + badge de notificações sobreposto
            const iconWrap = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                style_class: 'sd-dock-sys-wrap',
                width: sz,
                height: sz,
            });
            iconWrap.set_pivot_point(0.5, 0.85);
            const icon = app.create_icon_texture(sz);
            icon.x_align = Clutter.ActorAlign.CENTER;
            icon.y_align = Clutter.ActorAlign.CENTER;
            const notifCount = this._getAppNotifCount(app);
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
            const overlayCanvas = createIconOverlayCanvas(sz);
            const uEntry = this._unityProgress?.getEntry(app);
            if (uEntry?.visible)
                overlayCanvas.setProgress(true, uEntry.progress);
            iconWrap.add_child(icon);
            iconWrap.add_child(overlayCanvas);
            iconWrap.add_child(notifBadge);
            col.add_child(iconWrap);

            // Pontos indicadores de janela aberta
            const dots = new St.BoxLayout({
                x_align: Clutter.ActorAlign.CENTER,
                style_class: 'sd-dock-dots',
            });
            const count = Math.min(wins.length, 3);
            for (let i = 0; i < count; i++) {
                dots.add_child(new St.Widget({
                    style_class: `sd-dock-dot${isFocused ? ' sd-dock-dot-active' : ''}`,
                }));
            }
            if (!isRunning)
                dots.add_child(new St.Widget({style_class: 'sd-dock-dot-spacer'}));
            col.add_child(dots);

            const btn = new St.Button({
                style_class: `sd-dock-item${isFocused ? ' sd-dock-item-focused' : ''}`,
                can_focus: true,
                child: col,
            });
            btn._dockApp = app;
            btn._dotsBox = dots;
            btn._lastDotCount = count;
            btn._lastDotFocused = isFocused;
            btn._magTarget = iconWrap;
            btn._overlayCanvas = overlayCanvas;
            btn._notifBadge = notifBadge;
            btn._isPinned = favSet.has(app);

            // Permite arrastar ícones da própria dock para reordenar ou fixar em outra área de trabalho
            btn._delegate = {
                app,
                isDockItem: true,
                getDragActor: () => app.create_icon_texture(sz),
                getDragActorSource: () => iconWrap,
            };
            btn._draggable = DND.makeDraggable(btn, {
                manualMode: false,
                dragActorOpacity: 220,
            });
            btn._draggable.connect('drag-begin', () => {
                this._dockInternalDrag = true;
                this._draggedDockBtn = btn;
                btn.opacity = 75;
                this._hideTooltip();
                this._closePreview();
                this._closePopover();
                this._resetMagnify();
                this._setHidden(false);
                this._showPinDropCatcher();
            });
            btn._draggable.connect('drag-end', () => {
                this._dockInternalDrag = false;
                if (this._draggedDockBtn === btn)
                    this._draggedDockBtn = null;
                if (btn.get_stage())
                    btn.opacity = 255;
                this._hidePinDropCatcher();
                this._clearPinHover();
                if (this._pendingRebuildAfterDrag) {
                    this._pendingRebuildAfterDrag = false;
                    this._scheduleRebuild();
                }
                this._scheduleHideCheck(300);
            });
            btn._draggable.connect('drag-cancelled', () => {
                this._dockInternalDrag = false;
                if (this._draggedDockBtn === btn)
                    this._draggedDockBtn = null;
                if (btn.get_stage())
                    btn.opacity = 255;
                this._hidePinDropCatcher();
                this._clearPinHover();
                if (this._pendingRebuildAfterDrag) {
                    this._pendingRebuildAfterDrag = false;
                    this._scheduleRebuild();
                }
                this._scheduleHideCheck(300);
            });

            btn.connect('enter-event', () => {
                if (!this._previewBox)
                    this._showTooltip(btn, app.get_name());
                const {wins: liveWins} = this._getLiveAppWins(app);
                if (liveWins.length > 0)
                    this._schedulePreviewShow(btn, app, liveWins);
                else
                    this._schedulePreviewHide(180);
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('leave-event', () => {
                this._hideTooltip();
                this._schedulePreviewHide(240);
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('scroll-event', (_a, ev) => {
                const {wins: liveWins} = this._getLiveAppWins(app);
                return this._onAppScroll(ev, app, liveWins, btn);
            });
            btn.connect('button-press-event', (_a, ev) => {
                const b = ev.get_button();
                const {wins: liveWins} = this._getLiveAppWins(app);
                if (b === 1 && (ev.get_state() & Clutter.ModifierType.MOD1_MASK) !== 0 && liveWins.length >= 2) {
                    this._hideTooltip();
                    this._closePreview();
                    this._closePopover();
                    this._appExpose?.open(app, liveWins);
                    return Clutter.EVENT_STOP;
                }
                if (b === 2) {
                    this._hideTooltip();
                    this._closePreview();
                    this._bounceIcon(btn, app.get_id());
                    app.open_new_window(-1);
                    return Clutter.EVENT_STOP;
                }
                if (b === 3) {
                    this._hideTooltip();
                    this._closePreview();
                    this._openAppMenu(btn, app, liveWins);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            btn.connect('clicked', () => {
                this._hideTooltip();
                this._closePopover();
                this._closePreview();
                const {allWins: liveAllWins, wins: liveWins, perWs: livePerWs} = this._getLiveAppWins(app);
                if (!liveWins.length) {
                    this._bounceIcon(btn, app.get_id());
                    if (livePerWs && liveAllWins.length > 0)
                        app.open_new_window(-1);
                    else
                        app.activate();
                } else if (liveWins.length === 1) {
                    const w = liveWins[0];
                    if (w.has_focus() && !w.minimized)
                        w.minimize();
                    else
                        activateWindowReliably(w);
                } else {
                    // Alterna entre as janelas abertas do app
                    const idx = liveWins.findIndex(w => w.has_focus());
                    const next = liveWins[(idx + 1) % liveWins.length];
                    activateWindowReliably(next);
                }
            });
            this._appsBox.add_child(btn);

            // Continua o bounce se o app acabou de ser lançado antes deste rebuild
            const rem = (this._bounceUntil.get(app.get_id()) ?? 0) - Date.now();
            if (rem > 680) {
                this._bounceIcon(btn, app.get_id(), [
                    {y: -22, upMs: 225, downMs: 205, sxUp: 0.95, syUp: 1.05, sxLand: 1.04, syLand: 0.96},
                    {y: -11, upMs: 180, downMs: 170, sxUp: 0.98, syUp: 1.02, sxLand: 1.00, syLand: 1.00},
                ]);
            } else if (rem > 220) {
                this._bounceIcon(btn, app.get_id(), [
                    {y: -14, upMs: 190, downMs: 180, sxUp: 0.97, syUp: 1.03, sxLand: 1.00, syLand: 1.00},
                ]);
            }
        }

        // Animação direcional elegante e escalonada dos ícones + morph das 2 pastas ao trocar de workspace
        if (this._pendingWsSlideDir) {
            const dir = this._pendingWsSlideDir;
            this._pendingWsSlideDir = 0;
            let animOk = true;
            try {
                const st = St.Settings.get();
                animOk = st.enable_animations &&
                    !(St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
            } catch (_e) {}

            if (animOk) {
                const appChildren = this._appsBox.get_children();
                const ordered = dir > 0 ? appChildren : [...appChildren].reverse();
                ordered.forEach((child, idx) => {
                    child.remove_all_transitions();
                    child.set_pivot_point(0.5, 0.75);
                    child.set({
                        translation_x: dir * 24,
                        scale_x: 0.86,
                        scale_y: 0.86,
                        opacity: 0,
                    });
                    child.ease({
                        translation_x: 0,
                        scale_x: 1.0,
                        scale_y: 1.0,
                        opacity: 255,
                        delay: Math.min(idx * 18, 130),
                        duration: 270,
                        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    });
                });

                if (this._foldersBox) {
                    const folderChildren = this._foldersBox.get_children();
                    folderChildren.forEach((child, idx) => {
                        child.remove_all_transitions();
                        child.set_pivot_point(0.5, 0.8);
                        child.set({
                            translation_y: 8,
                            scale_x: 0.82,
                            scale_y: 0.82,
                            opacity: 0,
                        });
                        child.ease({
                            translation_y: 0,
                            scale_x: 1.0,
                            scale_y: 1.0,
                            opacity: 255,
                            delay: 40 + idx * 35,
                            duration: 290,
                            mode: Clutter.AnimationMode.EASE_OUT_BACK,
                        });
                    });
                }
            }
        }

        this._syncPosition();
        this._scheduleSyncPosition();
    }

    // ── Popovers da Dock (Apps, Downloads Stack, Lixeira) ────────────────
    _positionPopover(anchor) {
        if (!this._popover || this._destroyed || !this._popover.get_stage())
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        const [, pw] = this._popover.get_preferred_width(-1);
        const [, ph] = this._popover.get_preferred_height(-1);
        const w = Math.round(this._popover.width || pw);
        const h = Math.round(this._popover.height || ph);
        let px = Math.round(ax + aw / 2 - w / 2);
        let py = Math.round(dy - h - 10);
        if (mon) {
            px = Math.max(mon.x + 12, Math.min(px, mon.x + mon.width - w - 12));
            py = Math.max(mon.y + Main.panel.height + 8, Math.min(py, mon.y + mon.height - h - 12));
        }
        this._popover.set_position(px, py);
    }

    _openPopover(anchor, content) {
        this._closePreview();
        this._closePopover();
        this._popover = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-dock-popover',
            reactive: true,
        });
        this._popover.add_child(content);
        this._popover.connectObject('notify::allocation', () => this._positionPopover(anchor), this._popover);
        Main.layoutManager.addChrome(this._popover, {affectsStruts: false, trackFullscreen: false});

        // Captura clique fora e Esc inclusive sobre janelas Wayland (como um PopupMenu nativo)
        try {
            this._popGrab = Main.pushModal(this._popover, {actionMode: Shell.ActionMode.POPUP});
            this._popCapId = this._popover.connect('captured-event', (_a, ev) => {
                const t = ev.type();
                if (t === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                    this._closePopover();
                    return Clutter.EVENT_STOP;
                }
                if (t === Clutter.EventType.BUTTON_PRESS) {
                    const [mx, my] = ev.get_coords();
                    const [px, py] = this._popover.get_transformed_position();
                    const [pw, ph] = this._popover.get_transformed_size();
                    if (mx < px || mx > px + pw || my < py || my > py + ph) {
                        this._closePopover();
                        return Clutter.EVENT_STOP;
                    }
                }
                return Clutter.EVENT_PROPAGATE;
            });
        } catch (_e) {
            this._popGrab = null;
        }

        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._positionPopover(anchor);
            return GLib.SOURCE_REMOVE;
        });
    }

    _closePopover() {
        closeQuickLook();
        if (this._dlPopPollId) {
            GLib.source_remove(this._dlPopPollId);
            this._dlPopPollId = 0;
        }
        if (this._dlPopAnimId) {
            GLib.source_remove(this._dlPopAnimId);
            this._dlPopAnimId = 0;
        }
        this._dlPopBars = [];
        if (this._popCapId && this._popover) {
            try { this._popover.disconnect(this._popCapId); } catch (_e) {}
            this._popCapId = 0;
        }
        if (this._popGrab) {
            try { Main.popModal(this._popGrab); } catch (_e) {}
            this._popGrab = null;
        }
        if (!this._popover)
            return;
        Main.layoutManager.removeChrome(this._popover);
        this._popover.destroy();
        this._popover = null;
        this._scheduleUtilCollapse(420);
        this._scheduleHideCheck(200);
    }

    _openAppMenu(anchor, app, wins) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: app.get_name(), style_class: 'sd-dock-pop-title'}));

        const addItem = (label, iconName, cb) => {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 15}));
            row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'button agenda-row', can_focus: true, x_expand: true, child: row});
            b.connect('clicked', () => {
                this._closePopover();
                cb();
            });
            box.add_child(b);
        };

        for (const w of wins.slice(0, 5)) {
            const title = (w.get_title() || app.get_name()).slice(0, 34);
            addItem(title, 'focus-windows-symbolic', () => Main.activateWindow(w));
        }
        addItem('Nova janela', 'window-new-symbolic', () => {
            this._bounceIcon(anchor, app.get_id());
            app.open_new_window(-1);
        });

        const id = app.get_id();
        const perWs = this._settings.get_boolean('dock-per-workspace');
        const isFav = this._isAppPinned(id);
        const pinLabel = perWs
            ? (isFav ? 'Desafixar desta área' : 'Fixar nesta área')
            : (isFav ? 'Desafixar da dock' : 'Fixar na dock');
        addItem(pinLabel, 'view-pin-symbolic', () => this._toggleAppPin(id));

        // ── Mover/enviar para outra área de trabalho (pastas dinâmicas) ──
        const activeWsIdx = global.workspace_manager.get_active_workspace_index();
        const fallbackFavIds = this._favs.getFavorites().map(a => a.get_id());
        const folders = perWs
            ? getDynamicWorkspaceFolders(this._settings, activeWsIdx, fallbackFavIds)
            : getAllWorkspaceFolders(this._settings, fallbackFavIds);
        for (const folder of folders) {
            if (folder.apps.includes(id))
                continue;
            const moveLabel = perWs
                ? `Mover para "${folder.name}"`
                : `Adicionar à pasta "${folder.name}"`;
            const moveSub = perWs
                ? 'Movido para a outra área de trabalho'
                : 'Adicionado à pasta';
            addItem(moveLabel, 'folder-symbolic', () => {
                addAppToFolder(this._settings, folder.id, id, fallbackFavIds);
                if (perWs && this._isAppPinned(id))
                    this._toggleAppPin(id);
                global._shelldeck?.livePill?.flash?.(
                    'folder-symbolic',
                    `${app.get_name()} → ${folder.name}`,
                    moveSub,
                    folder.color || '#64d2ff',
                    3
                );
            });
        }

        if (wins.length) {
            addItem(wins.length > 1 ? `Fechar todas (${wins.length})` : 'Fechar', 'window-close-symbolic', () => {
                for (const w of wins)
                    w.delete(global.get_current_time());
            });
        }

        this._openPopover(anchor, box);
    }

    _drawDlProgressBlock(area, dlState) {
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

        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        const prog = Math.max(0.08, Math.min(1, dlState?.prog ?? 0.25));
        const fillW = w * prog;
        const grad = new Cairo.LinearGradient(0, 0, Math.max(1, fillW), 0);
        grad.addColorStopRGBA(0, 0.10, 0.25, 0.74, 0.78);
        grad.addColorStopRGBA(0.62, 0.18, 0.39, 0.94, 0.88);
        grad.addColorStopRGBA(1, 0.30, 0.54, 1.0, 0.95);
        cr.setSource(grad);
        cr.rectangle(0, 0, fillW, h);
        cr.fill();

        const waveW = Math.max(56, w * 0.40);
        const waveX = (this._dlAnimPhase * (fillW + waveW * 2)) - waveW;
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

        if (fillW > 4 && fillW < w - 2) {
            const edge = new Cairo.LinearGradient(fillW - 10, 0, fillW + 2, 0);
            edge.addColorStopRGBA(0, 0.55, 0.78, 1.0, 0);
            edge.addColorStopRGBA(1, 0.75, 0.90, 1.0, 0.72);
            cr.setSource(edge);
            cr.rectangle(fillW - 10, 0, 12, h);
            cr.fill();
        }
        cr.restore();

        clipRound();
        cr.setSourceRGBA(0.32, 0.56, 1.0, 0.48);
        cr.setLineWidth(1.2);
        cr.stroke();
        cr.$dispose();
    }

    _openDownloadsStack(anchor) {
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        const dir = Gio.File.new_for_path(dlPath);
        let gridMode = this._settings.get_boolean('dock-stack-grid');
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: gridMode ? 'sd-dock-pop-list sd-dock-stack sd-dock-stack-grid' : 'sd-dock-pop-list sd-dock-stack',
        });

        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-dock-stack-hdr'});
        hdr.add_child(new St.Label({text: 'Downloads', style_class: 'sd-dock-pop-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        const modeIcon = new St.Icon({
            icon_name: gridMode ? 'view-list-symbolic' : 'view-grid-symbolic',
            icon_size: 14,
        });
        const modeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Alternar Grade / Lista',
            child: modeIcon,
        });
        hdr.add_child(modeBtn);
        const openDirBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 15}),
        });
        openDirBtn.connect('clicked', () => {
            this._closePopover();
            this._openUri(dir.get_uri());
        });
        hdr.add_child(openDirBtn);
        box.add_child(hdr);

        const list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'agenda-list'});
        list.add_child(new St.Label({text: 'Carregando...', style_class: 'casa-state'}));
        box.add_child(list);

        this._openPopover(anchor, box);

        let showMore = false;
        let lastRenderList = null;
        modeBtn.connect('clicked', () => {
            gridMode = !gridMode;
            this._settings.set_boolean('dock-stack-grid', gridMode);
            lastRenderList?.();
        });
        const popState = new Map(); // rawName -> {t0, prog, target, prevSize, prevT, speed}
        this._dlPopBars = [];

        const refreshStack = () => {
            if (this._destroyed || !this._popover || !list.get_stage())
                return;
            dir.enumerate_children_async(
                'standard::name,standard::size,standard::icon,standard::type,time::modified,standard::is-hidden',
                Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                    try {
                        const en = d.enumerate_children_finish(res);
                        en.next_files_async(60, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                            try {
                                const infos = e.next_files_finish(r2) ?? [];
                                e.close(null);
                                if (this._destroyed || !this._popover || !list.get_stage())
                                    return;
                                const now = Date.now();
                                const all = infos
                                    .filter(i => !i.get_is_hidden() || PARTIAL_DL.test(i.get_name()))
                                    .sort((a, b) => (b.get_modification_date_time()?.to_unix() ?? 0) -
                                        (a.get_modification_date_time()?.to_unix() ?? 0));
                                const actives = all.filter(i => PARTIAL_DL.test(i.get_name()));
                                const activeClean = new Set(actives.map(i =>
                                    i.get_name().replace(PARTIAL_DL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')));
                                const done = all.filter(i => !PARTIAL_DL.test(i.get_name()) &&
                                    !(i.get_size() === 0 && activeClean.has(i.get_name())));

                                for (const a of actives) {
                                    const raw = a.get_name();
                                    const bytes = a.get_size();
                                    let st = popState.get(raw);
                                    if (!st) {
                                        st = {t0: now, prog: 0.14, target: 0.16, prevSize: bytes, prevT: now, speed: 0};
                                        popState.set(raw, st);
                                    } else {
                                        const dt = (now - st.prevT) / 1000;
                                        if (dt > 0.2) {
                                            st.speed = Math.max(0, (bytes - st.prevSize) / dt);
                                            st.prevSize = bytes;
                                            st.prevT = now;
                                        }
                                    }
                                    const elapsedSec = (now - st.t0) / 1000;
                                    const tgt = Math.min(0.94, 0.14 + 0.72 * (1 - Math.exp(-bytes / 12_000_000)) + Math.min(0.16, elapsedSec * 0.008));
                                    st.target = Math.max(st.target, tgt);
                                }

                                const addFileRow = (info, isActive = false) => {
                                    const rawName = info.get_name();
                                    const shown = isActive
                                        ? rawName.replace(PARTIAL_DL, '').replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')
                                        : rawName;
                                    const size = formatBytes(info.get_size());
                                    const child = dir.get_child(rawName);

                                    const revealInFolder = uri => {
                                        this._closePopover();
                                        try {
                                            Gio.DBus.session.call(
                                                'org.freedesktop.FileManager1',
                                                '/org/freedesktop/FileManager1',
                                                'org.freedesktop.FileManager1',
                                                'ShowItems',
                                                new GLib.Variant('(ass)', [[uri], '']),
                                                null, Gio.DBusCallFlags.NONE, 3000, null,
                                                (conn, r) => {
                                                    try { conn.call_finish(r); }
                                                    catch (_e) { this._openUri(dir.get_uri()); }
                                                }
                                            );
                                        } catch (_e) {
                                            this._openUri(dir.get_uri());
                                        }
                                    };

                                    const makeFolderBtn = uri => {
                                        const fb = new St.Button({
                                            style_class: 'button sd-dl-act',
                                            can_focus: true,
                                            y_align: Clutter.ActorAlign.CENTER,
                                            child: new St.Icon({icon_name: 'folder-open-symbolic', icon_size: 14}),
                                        });
                                        fb.connect('clicked', () => revealInFolder(uri));
                                        return fb;
                                    };

                                    if (isActive) {
                                        const st = popState.get(rawName);
                                        const card = new St.Widget({
                                            layout_manager: new Clutter.BinLayout(),
                                            style_class: 'sd-dl-block-wrap',
                                            x_expand: true,
                                        });
                                        const bg = new St.DrawingArea({x_expand: true, y_expand: true});
                                        bg.connect('repaint', a => this._drawDlProgressBlock(a, st));
                                        card.add_child(bg);

                                        const fg = new St.BoxLayout({style_class: 'sd-dl-block-fg', x_expand: true});
                                        fg.add_child(new St.Icon({gicon: info.get_icon(), icon_size: 20, y_align: Clutter.ActorAlign.CENTER}));
                                        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                                        col.add_child(new St.Label({
                                            text: shown.length > 26 ? `${shown.slice(0, 25)}…` : shown,
                                            style_class: 'agenda-title',
                                        }));
                                        const spd = st?.speed >= 1024 ? ` · ${formatBytes(Math.round(st.speed))}/s` : '';
                                        col.add_child(new St.Label({
                                            text: `Baixando · ${size}${spd}`,
                                            style_class: 'sd-dl-block-meta',
                                        }));
                                        fg.add_child(col);
                                        fg.add_child(makeFolderBtn(child.get_uri()));
                                        card.add_child(fg);
                                        this._dlPopBars.push({area: bg, state: st});
                                        list.add_child(card);
                                        return;
                                    }

                                    const wrap = new St.BoxLayout({style_class: 'agenda-row sd-dl-row', x_expand: true});
                                    const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner', x_expand: true});
                                    row.add_child(new St.Icon({gicon: info.get_icon(), icon_size: 20, y_align: Clutter.ActorAlign.CENTER}));
                                    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                                    col.add_child(new St.Label({
                                        text: shown.length > 26 ? `${shown.slice(0, 25)}…` : shown,
                                        style_class: 'agenda-title',
                                    }));
                                    col.add_child(new St.Label({text: size, style_class: 'agenda-when'}));
                                    row.add_child(col);
                                    const mainBtn = new St.Button({
                                        style_class: 'sd-dl-main',
                                        can_focus: true,
                                        x_expand: true,
                                        x_align: Clutter.ActorAlign.FILL,
                                        child: row,
                                    });
                                    mainBtn.connect('clicked', () => {
                                        if (mainBtn._sdDragged) {
                                            mainBtn._sdDragged = false;
                                            return;
                                        }
                                        this._closePopover();
                                        this._openUri(child.get_uri());
                                    });
                                    if (child.get_path())
                                        attachQuickLook(mainBtn, child.get_path());
                                    attachFileDrag(mainBtn, {
                                        path: child.get_path(),
                                        name: shown,
                                        gicon: info.get_icon(),
                                        onDragStart: () => { closeQuickLook(); this._closePopover(); },
                                    });
                                    wrap.add_child(mainBtn);
                                    wrap.add_child(makeFolderBtn(child.get_uri()));
                                    list.add_child(wrap);
                                };

                                const renderDoneItems = (subset, lim) => {
                                    if (gridMode) {
                                        list.add_child(buildStackGridView(dir, subset, {
                                            limit: lim,
                                            onOpen: uri => { this._closePopover(); this._openUri(uri); },
                                            onReveal: uri => {
                                                this._closePopover();
                                                try {
                                                    Gio.DBus.session.call(
                                                        'org.freedesktop.FileManager1',
                                                        '/org/freedesktop/FileManager1',
                                                        'org.freedesktop.FileManager1',
                                                        'ShowItems',
                                                        new GLib.Variant('(ass)', [[uri], '']),
                                                        null, Gio.DBusCallFlags.NONE, 3000, null,
                                                        (conn, r) => {
                                                            try { conn.call_finish(r); }
                                                            catch (_e) { this._openUri(dir.get_uri()); }
                                                        }
                                                    );
                                                } catch (_e) {
                                                    this._openUri(dir.get_uri());
                                                }
                                            },
                                            onDragStart: () => this._closePopover(),
                                        }));
                                    } else {
                                        for (const f of subset.slice(0, lim))
                                            addFileRow(f, false);
                                    }
                                };

                                const renderList = () => {
                                    list.destroy_all_children();
                                    this._dlPopBars = [];
                                    box.style_class = gridMode
                                        ? 'sd-dock-pop-list sd-dock-stack sd-dock-stack-grid'
                                        : 'sd-dock-pop-list sd-dock-stack';
                                    modeIcon.icon_name = gridMode ? 'view-list-symbolic' : 'view-grid-symbolic';
                                    if (!actives.length && !done.length) {
                                        list.add_child(new St.Label({text: 'Pasta Downloads vazia', style_class: 'casa-state'}));
                                        return;
                                    }
                                    if (actives.length) {
                                        for (const a of actives)
                                            addFileRow(a, true);
                                        if (done.length) {
                                            if (!showMore) {
                                                const moreBtn = new St.Button({
                                                    label: `+ Ver baixados (${done.length})`,
                                                    style_class: 'button casa-pill',
                                                    can_focus: true,
                                                    x_expand: true,
                                                });
                                                moreBtn.connect('clicked', () => { showMore = true; renderList(); });
                                                list.add_child(moreBtn);
                                            } else {
                                                renderDoneItems(done, 9);
                                            }
                                        }
                                    } else {
                                        const limit = showMore ? 12 : 6;
                                        renderDoneItems(done, limit);
                                        if (!showMore && done.length > 6) {
                                            const moreBtn = new St.Button({
                                                label: `+ Ver mais (${done.length - 6})`,
                                                style_class: 'button casa-pill',
                                                can_focus: true,
                                                x_expand: true,
                                            });
                                            moreBtn.connect('clicked', () => { showMore = true; renderList(); });
                                            list.add_child(moreBtn);
                                        }
                                    }
                                };
                                lastRenderList = renderList;
                                renderList();

                                // Anima os blocos azul royal em 30 FPS e atualiza tamanhos a cada 1s enquanto houver download ativo
                                if (actives.length && !this._dlPopAnimId) {
                                    this._dlPopAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                                        if (this._destroyed || !this._popover || !this._dlPopBars?.length) {
                                            this._dlPopAnimId = 0;
                                            return GLib.SOURCE_REMOVE;
                                        }
                                        for (const b of this._dlPopBars) {
                                            if (b.state)
                                                b.state.prog += (b.state.target - b.state.prog) * 0.12;
                                            if (b.area.get_stage())
                                                b.area.queue_repaint();
                                        }
                                        return GLib.SOURCE_CONTINUE;
                                    });
                                }
                                if (actives.length && !this._dlPopPollId) {
                                    this._dlPopPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                                        if (this._destroyed || !this._popover) {
                                            this._dlPopPollId = 0;
                                            return GLib.SOURCE_REMOVE;
                                        }
                                        refreshStack();
                                        return GLib.SOURCE_CONTINUE;
                                    });
                                } else if (!actives.length && this._dlPopPollId) {
                                    GLib.source_remove(this._dlPopPollId);
                                    this._dlPopPollId = 0;
                                }
                            } catch (_err) { /* ok */ }
                        });
                    } catch (_err) { /* ok */ }
                });
        };

        refreshStack();
    }

    _lanDropHelperPath() {
        try {
            const p = Gio.File.new_for_uri(import.meta.url).get_parent()?.get_child('shelldeck_drop.py')?.get_path();
            if (p && GLib.file_test(p, GLib.FileTest.EXISTS))
                return p;
        } catch (_e) {}
        return GLib.build_filenamev([
            GLib.get_home_dir(), '.local', 'share', 'gnome-shell', 'extensions',
            'meny@brunogama', 'lib', 'shelldeck_drop.py',
        ]);
    }

    _readLanDropStatusSync() {
        try {
            const p = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'drop', 'status.json']);
            const [ok, bytes] = GLib.file_get_contents(p);
            if (ok)
                return JSON.parse(new TextDecoder().decode(bytes));
        } catch (_e) {}
        return {};
    }

    _watchLanDropDock() {
        const update = () => {
            if (this._destroyed || !this._lanDropDot)
                return;
            const st = this._readLanDropStatusSync();
            const peers = st?.peers ?? [];
            const active = st?.active ?? [];
            this._lanDropDot.visible = Boolean(st?.running) && (peers.length > 0 || active.length > 0);
        };
        try {
            const dirPath = GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'drop']);
            GLib.mkdir_with_parents(dirPath, 0o755);
            this._lanDropMon = Gio.File.new_for_path(dirPath).monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._lanDropMon.connect('changed', (_m, file) => {
                if (!this._destroyed && file?.get_basename?.() === 'status.json')
                    update();
            });
        } catch (_e) {}
        update();
    }

    _sendFilesLanDrop(paths) {
        if (!paths?.length)
            return;
        const helper = this._lanDropHelperPath();
        const st = this._readLanDropStatusSync();
        const peers = st?.peers ?? [];
        const args = peers.length === 1
            ? ['python3', helper, 'send', peers[0].id || peers[0].ip, ...paths]
            : ['python3', helper, 'pick', ...paths];
        try {
            Gio.Subprocess.new(args, Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notify('Transferência LAN', e.message);
        }
    }

    _openLanDropStack(anchor) {
        const st = this._readLanDropStatusSync();
        const helper = this._lanDropHelperPath();
        const peers = st?.peers ?? [];
        const recent = (st?.recent ?? []).filter(r => r.direction === 'receive' && r.status === 'ok').slice(0, 5);
        const saveDir = st?.save_dir || GLib.build_filenamev([GLib.get_home_dir(), 'Downloads', 'ShellDeck Drop']);

        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        const title = peers.length > 0
            ? `Transferência LAN · ${peers.length} PC${peers.length > 1 ? 's' : ''} online`
            : 'Transferência LAN (Fedora ↔ Fedora)';
        box.add_child(new St.Label({text: title, style_class: 'sd-dock-pop-title'}));

        const addRow = (label, iconName, cb, highlight = false) => {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 14}));
            const lbl = new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(lbl);
            const b = new St.Button({
                style_class: `button agenda-row${highlight ? ' sd-sp-tile-on' : ''}`,
                can_focus: true,
                x_expand: true,
                child: row,
            });
            b.connect('clicked', () => { this._closePopover(); cb(); });
            box.add_child(b);
        };

        if (peers.length > 0) {
            for (const peer of peers) {
                addRow(`Enviar para ${peer.name} (${peer.ip})`, 'computer-symbolic', () => {
                    const app = Main.panel.statusArea['meny-landrop'];
                    if (app?._pickAndSendToPeer)
                        app._pickAndSendToPeer(peer, false);
                    else
                        global._shelldeck?.toggleLanDrop?.();
                }, true);
            }
        } else {
            addRow('Buscar PCs Fedora na rede…', 'view-refresh-symbolic', () => {
                try { Gio.Subprocess.new(['python3', helper, st?.running ? 'discover' : 'setup'], Gio.SubprocessFlags.NONE); } catch (_e) {}
            });
        }

        if (recent.length > 0) {
            box.add_child(new St.Widget({style_class: 'sd-dock-pop-sep'}));
            for (const r of recent) {
                addRow(`↓ ${r.label}`, 'document-open-symbolic', () => {
                    const target = r.path && GLib.file_test(r.path, GLib.FileTest.EXISTS) ? r.path : saveDir;
                    this._openUri(Gio.File.new_for_path(target).get_uri());
                });
            }
        }

        box.add_child(new St.Widget({style_class: 'sd-dock-pop-sep'}));
        addRow('Abrir pasta de recebidos', 'folder-open-symbolic', () => {
            try { GLib.mkdir_with_parents(saveDir, 0o755); } catch (_e) {}
            this._openUri(Gio.File.new_for_path(saveDir).get_uri());
        });
        addRow('Abrir painel completo', 'send-to-symbolic', () => {
            global._shelldeck?.toggleLanDrop?.();
        });

        this._openPopover(anchor, box);
    }

    _openPhonePopover(anchor) {
        this._closePopover();
        const cel = this._onOpenPhone?.() ?? null;
        if (cel?.toggleAt) {
            cel.toggleAt(anchor, St.Side.BOTTOM);
            return;
        }
        if (cel?.menu) {
            cel.menu.toggle();
            return;
        }
        this._openPhoneFallback();
    }

    _openGeminiStyleMenu(anchor) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: 'Gemini · Estilo de animação', style_class: 'sd-dock-pop-title'}));
        const curStyle = this._settings.get_string('gemini-anim-style') || 'pixel';

        const addRow = (label, iconName, cb, active = false) => {
            const row = new St.BoxLayout({style_class: 'sd-sp-tile-inner'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 14}));
            row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: `button agenda-row${active ? ' sd-sp-tile-on' : ''}`,
                can_focus: true,
                x_expand: true,
                child: row,
            });
            b.connect('clicked', () => { this._closePopover(); cb(); });
            box.add_child(b);
        };

        for (const [id, title] of GEMINI_ANIM_STYLES) {
            const active = id === curStyle;
            addRow(active ? `${title} ✓` : title, 'starred-symbolic', () => {
                this._settings.set_string('gemini-anim-style', id);
                this._getGemini?.()?.open(this._geminiBtn);
            }, active);
        }
        addRow('Nova conversa', 'edit-clear-all-symbolic', () => this._getGemini?.()?.clearChat());
        addRow('Abrir gemini.google.com', 'web-browser-symbolic', () => this._getGemini?.()?.openWeb());
        this._openPopover(anchor, box);
    }

    _openTrashMenu(anchor) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({
            text: this._trashCount ? `Lixeira (${this._trashCount})` : 'Lixeira vazia',
            style_class: 'sd-dock-pop-title',
        }));

        const openBtn = new St.Button({
            label: 'Abrir Lixeira',
            style_class: 'button agenda-row',
            can_focus: true,
            x_expand: true,
        });
        openBtn.connect('clicked', () => {
            this._closePopover();
            this._openUri('trash:///');
        });
        box.add_child(openBtn);

        if (this._trashCount > 0) {
            let armed = false;
            const emptyBtn = new St.Button({
                label: `Esvaziar Lixeira (${this._trashCount})`,
                style_class: 'button agenda-row sd-dock-danger',
                can_focus: true,
                x_expand: true,
            });
            emptyBtn.connect('clicked', () => {
                if (!armed) {
                    armed = true;
                    emptyBtn.label = `Confirmar esvaziar (${this._trashCount})?`;
                    return;
                }
                this._closePopover();
                this._emptyTrash();
            });
            box.add_child(emptyBtn);
        }
        this._openPopover(anchor, box);
    }

    // ── Monitoramento animado de Downloads na Dock (Firefox/Chrome/Edge) ──
    _setupDownloadsMonitor() {
        const dlPath = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ||
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);
        this._dlDir = Gio.File.new_for_path(dlPath);
        try {
            this._dlMon = this._dlDir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._dlMon.connect('changed', () => this._scheduleDlScan());
        } catch (_e) {}
        this._scanDownloads(true);
    }

    _scheduleDlScan() {
        if (this._dlScanId || this._dlPollId || this._destroyed)
            return;
        this._dlScanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._dlScanId = 0;
            this._scanDownloads(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scanDownloads(first = false) {
        if (this._destroyed || !this._dlDir)
            return;
        this._dlDir.enumerate_children_async('standard::name,standard::icon,standard::size,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    en.next_files_async(120, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            e.close(null);
                            if (this._destroyed) return;
                            const now = Date.now();
                            const partials = new Set();
                            const curFiles = new Set();
                            let visibleCount = 0;
                            let newlyStarted = null;
                            let newlyCompleted = null;
                            for (const info of infos) {
                                const name = info.get_name();
                                if (!name.startsWith('.') || PARTIAL_DL.test(name))
                                    visibleCount++;
                                const mtime = (info.get_modification_date_time()?.to_unix() ?? 0) * 1000;
                                const size = info.get_size?.() ?? 0;
                                if (PARTIAL_DL.test(name)) {
                                    // Expira .part abandonados (>15 min sem modificação) sem cortar downloads grandes/pausados
                                    if (now - mtime < 15 * 60 * 1000) {
                                        partials.add(name);
                                        if (!first && !this._dlPartials.has(name) && now - mtime < 25_000) {
                                            const clean = name.replace(PARTIAL_DL, '')
                                                .replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')
                                                .replace(/\.[A-Za-z0-9_-]{8}$/, '');
                                            if (!newlyStarted || mtime > newlyStarted.mtime)
                                                newlyStarted = {name, clean, icon: info.get_icon(), mtime};
                                        }
                                    }
                                } else if (!name.startsWith('.')) {
                                    curFiles.add(name);
                                    const prev = this._dlKnownMtimes.get(name);
                                    const replaced = prev && mtime > prev.mtime && size > 0;
                                    if (!first && size > 0 && (!this._dlKnown.has(name) || replaced) && now - mtime < 15_000) {
                                        if (!newlyCompleted || mtime > newlyCompleted.mtime)
                                            newlyCompleted = {name, icon: info.get_icon(), mtime};
                                    }
                                    this._dlKnownMtimes.set(name, {mtime, size});
                                }
                            }
                            let hadFinishedPartial = false;
                            if (!first) {
                                for (const oldName of this._dlPartials) {
                                    if (!partials.has(oldName)) {
                                        hadFinishedPartial = true;
                                        const clean = oldName.replace(PARTIAL_DL, '')
                                            .replace(/\.[A-Za-z0-9_-]{8}(\.[^.]+)$/, '$1')
                                            .replace(/\.[A-Za-z0-9_-]{8}$/, '');
                                        GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                                            this._dlFlewFor.delete(clean);
                                            return GLib.SOURCE_REMOVE;
                                        });
                                    }
                                }
                            }
                            this._dlKnown = curFiles;
                            this._dlHasFiles = visibleCount > 0 || partials.size > 0;
                            this._syncDockItemsVisibility();

                            this._dlPartials = partials;
                            this._syncDockDlState();

                            // Voa direto até a Stack de Downloads na Dock no momento em que começa (funciona mesmo sem o applet da barra)
                            if (newlyStarted) {
                                this._dlFlewFor.add(newlyStarted.clean);
                                let flyIcon = newlyStarted.icon;
                                try {
                                    const [ctype] = Gio.content_type_guess(newlyStarted.clean, null);
                                    if (ctype)
                                        flyIcon = Gio.content_type_get_icon(ctype) ?? flyIcon;
                                } catch (_e3) {}
                                this.playDownloadFly(flyIcon);
                            } else if (newlyCompleted && !hadFinishedPartial && !this._dlFlewFor.has(newlyCompleted.name)) {
                                this.playDownloadFly(newlyCompleted.icon);
                            }
                        } catch (_e2) {}
                    });
                } catch (_e) {}
            });
    }

    _syncDockDlState() {
        const n = this._dlPartials.size;
        if (this._dlRing) this._dlRing.visible = n > 0;
        if (this._dlIcon) this._dlIcon.visible = n === 0;
        if (this._dlCountLbl) {
            this._dlCountLbl.visible = n > 0;
            this._dlCountLbl.text = String(n);
        }
        if (this._downloadsBtn)
            this._downloadsBtn._tipText = 'Downloads';
        this._refreshUtilPileVisual();
        if (n > 0) {
            if (!this._dlPollId) {
                this._dlPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                    if (this._destroyed || !this._dlPartials.size) {
                        this._dlPollId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._scanDownloads(false);
                    return GLib.SOURCE_CONTINUE;
                });
            }
            if (!this._dlAnimId) {
                this._dlAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
                    if (this._destroyed || !this._dlPartials.size) {
                        this._dlAnimId = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    this._dlAnimPhase = (this._dlAnimPhase + 0.03) % 1;
                    this._dlRing?.queue_repaint();
                    return GLib.SOURCE_CONTINUE;
                });
            }
        } else {
            if (this._dlAnimId) {
                GLib.source_remove(this._dlAnimId);
                this._dlAnimId = 0;
            }
        }
    }

    _drawDlRing(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2, cy = h / 2, r = Math.min(w, h) / 2 - 4;
        // halo translúcido interno
        const bg = new Cairo.RadialGradient(cx, cy, 2, cx, cy, r);
        bg.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.22);
        bg.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0.04);
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSource(bg);
        cr.fill();
        // trilha
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(2.6);
        cr.stroke();
        // arco luminoso girando (ciano → lilás)
        const start = this._dlAnimPhase * Math.PI * 2 - Math.PI / 2;
        const grad = new Cairo.LinearGradient(0, 0, w, h);
        grad.addColorStopRGBA(0, 0.22, 0.91, 1.0, 1);
        grad.addColorStopRGBA(1, 0.68, 0.38, 1.0, 1);
        cr.arc(cx, cy, r, start, start + Math.PI * 1.25);
        cr.setSource(grad);
        cr.setLineWidth(3.0);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.stroke();
        cr.$dispose();
    }

    playDownloadFly(gicon) {
        if (this._destroyed || !this._downloadsBtn || !this._settings.get_boolean('dock-show-downloads'))
            return false;
        const now = Date.now();
        if (now - this._lastDlFlyAt < 1400)
            return true;
        this._lastDlFlyAt = now;
        this._dlHasFiles = true;
        this._syncDockItemsVisibility();
        this._layout();
        this._playDownloadLandAnim(gicon);
        return true;
    }

    // Animação "Voo Magnético": cápsula luminosa com o ícone do arquivo sai da janela ativa
    // (navegador) e mergulha até o botão de Downloads na Dock com bounce + onda verde-ciano!
    _playDownloadLandAnim(gicon, _fileName = '') {
        if (this._destroyed || !this._downloadsBtn)
            return;
        if (this._dlFlyStartId) {
            GLib.source_remove(this._dlFlyStartId);
            this._dlFlyStartId = 0;
        }
        this._dlFlying = true;
        this._setHidden(false);

        // Se os stacks estiverem empilhados na ilha, desempilha suavemente para revelar o botão de Downloads
        const layout = this._utilLayoutMode();
        if (layout !== 'expanded' && layout !== 'fan' && !this._utilExpanded) {
            this._dlFlyExpanded = true;
            try { this._expandUtilStack?.(); } catch (_e) {}
        }
        this._syncDockItemsVisibility();
        this._layout();

        const finishFly = (collapseMs = 1600) => {
            this._dlFlying = false;
            if (this._destroyed) return;
            if (this._dlFlyExpanded) {
                this._dlFlyExpanded = false;
                this._scheduleUtilCollapse(collapseMs);
            }
            this._scheduleHideCheck(collapseMs);
        };

        const pickMappedTarget = () => {
            const candidates = [this._downloadsBtn, this._utilPileBtn, this._utilIsland];
            for (const actor of candidates) {
                if (!actor || !actor.get_stage() || !actor.mapped) continue;
                const [ax, ay] = actor.get_transformed_position();
                const [aw, ah] = actor.get_transformed_size();
                if (aw > 4 && ah > 4)
                    return {actor, ax, ay, aw, ah};
            }
            return null;
        };

        this._dlFlyStartId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._dlFlyStartId = 0;
            if (this._destroyed || !this._downloadsBtn?.get_stage()) {
                finishFly(600);
                return GLib.SOURCE_REMOVE;
            }
            const mon = Main.layoutManager.primaryMonitor;
            let startX = mon ? Math.round(mon.x + mon.width / 2) : 640;
            let startY = mon ? Math.round(mon.y + mon.height * 0.38) : 340;
            const win = global.display.get_focus_window();
            if (win && win.get_monitor() === Main.layoutManager.primaryIndex) {
                const r = win.get_frame_rect();
                startX = Math.round(r.x + r.width / 2);
                startY = Math.round(r.y + Math.min(r.height * 0.38, 260));
            }

            const orbSize = 56;
            const orb = new St.Bin({
                style_class: 'sd-dock-dl-orb',
                width: orbSize,
                height: orbSize,
                reactive: false,
                child: new St.Icon({
                    gicon: gicon ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
                    icon_size: 30,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
            orb.set_pivot_point(0.5, 0.5);
            orb.set_position(startX - orbSize / 2, startY - orbSize / 2);
            orb.set({opacity: 0, scale_x: 0.35, scale_y: 0.35});
            Main.layoutManager.addTopChrome(orb, {affectsStruts: false, trackFullscreen: false});

            // Fase 1: materializa bem visível na janela ativa (enquanto a dock termina de subir e desempilhar)
            orb.ease({
                opacity: 255,
                scale_x: 1.12,
                scale_y: 1.12,
                duration: 280,
                mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => {
                    if (this._destroyed || !orb.get_stage()) {
                        try { Main.layoutManager.removeChrome(orb); } catch (_e) {}
                        orb.destroy();
                        finishFly(600);
                        return;
                    }
                    // Usa .mapped (não .visible) para ler a coordenada real do botão de Downloads na tela!
                    const hit = pickMappedTarget();
                    const boxTy = this._box?.translation_y ?? 0;
                    let endX, endY, dlTarget;
                    if (hit) {
                        dlTarget = hit.actor;
                        endX = Math.round(hit.ax + hit.aw / 2);
                        endY = Math.round(hit.ay - boxTy + hit.ah / 2);
                    } else if (mon) {
                        dlTarget = this._utilIsland ?? this._downloadsBtn;
                        endX = Math.round(mon.x + mon.width / 2);
                        endY = Math.round(mon.y + mon.height - 44);
                    } else {
                        try { Main.layoutManager.removeChrome(orb); } catch (_e) {}
                        orb.destroy();
                        finishFly(600);
                        return;
                    }

                    // Fase 2: mergulha suavemente até o botão de Downloads na Dock
                    orb.ease({
                        x: endX - orbSize / 2,
                        y: endY - orbSize / 2,
                        scale_x: 0.34,
                        scale_y: 0.34,
                        opacity: 205,
                        duration: 680,
                        mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                        onComplete: () => {
                            try { Main.layoutManager.removeChrome(orb); } catch (_e) {}
                            orb.destroy();
                            if (this._destroyed) {
                                this._dlFlying = false;
                                return;
                            }
                            // Fase 3: bounce elástico no ícone + onda verde-ciano acima da Dock!
                            const bounceWrap = dlTarget === this._downloadsBtn ? this._dlWrap : this._utilPileWrap;
                            bounceWrap?.set_pivot_point(0.5, 0.5);
                            bounceWrap?.ease({
                                scale_x: 1.34, scale_y: 1.34, duration: 150,
                                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                                onComplete: () => bounceWrap?.ease({
                                    scale_x: 1, scale_y: 1, duration: 260,
                                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                                    onComplete: () => bounceWrap?.set_pivot_point(0.5, 0.85),
                                }),
                            });
                            if (dlTarget?.mapped)
                                this._playHuaweiBurst(dlTarget);
                            finishFly(1600);
                        },
                    });
                },
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    // ── Monitoramento da Lixeira Inteligente ─────────────────────────────
    _setupTrashMonitor() {
        this._trashFile = Gio.File.new_for_uri('trash:///');
        try {
            this._trashMon = this._trashFile.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._trashMon.connect('changed', () => this._refreshTrash());
        } catch (_e) { /* ok */ }
        this._refreshTrash();
    }

    _refreshTrash() {
        if (this._destroyed)
            return;
        this._trashFile.query_info_async('trash::item-count', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    const info = f.query_info_finish(res);
                    if (this._destroyed)
                        return;
                    const count = info.get_attribute_uint32('trash::item-count');
                    this._trashCount = count;
                    this._trashIcon.icon_name = count > 0 ? 'user-trash-full-symbolic' : 'user-trash-symbolic';
                    this._trashBadge.visible = count > 0;
                    this._trashBadge.text = count > 99 ? '99+' : String(count);
                    if (this._trashWrap) {
                        if (count > 0) this._trashWrap.remove_style_class_name('sd-dock-trash-empty');
                        else this._trashWrap.add_style_class_name('sd-dock-trash-empty');
                    }
                    this._trashBtn._tipText = 'Lixeira';
                    this._refreshUtilPileVisual();
                } catch (_e) { /* ok */ }
            });
    }

    _emptyTrash() {
        this._trashFile.enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (d, res) => {
                let en;
                try {
                    en = d.enumerate_children_finish(res);
                } catch (_e) {
                    return;
                }
                const names = [];
                const nextBatch = () => {
                    en.next_files_async(200, GLib.PRIORITY_DEFAULT, null, (e, r2) => {
                        try {
                            const infos = e.next_files_finish(r2) ?? [];
                            if (infos.length > 0 && !this._destroyed) {
                                for (const info of infos)
                                    names.push(info.get_name());
                                nextBatch();
                                return;
                            }
                            try { e.close(null); } catch (_ec) {}
                            if (this._destroyed || !names.length)
                                return;
                            let pending = names.length;
                            let deleted = 0;
                            for (const name of names) {
                                const child = this._trashFile.get_child(name);
                                child.delete_async(GLib.PRIORITY_DEFAULT, null, (c, r3) => {
                                    try {
                                        c.delete_finish(r3);
                                        deleted++;
                                    } catch (_e3) {}
                                    if (--pending === 0 && !this._destroyed) {
                                        this._refreshTrash();
                                        this._notifyTrash(
                                            deleted > 0 ? 'Lixeira esvaziada' : 'Lixeira',
                                            deleted > 0
                                                ? `${deleted} ${deleted === 1 ? 'item removido' : 'itens removidos'}`
                                                : 'Não foi possível esvaziar a Lixeira',
                                            deleted > 0 ? 'user-trash-symbolic' : 'dialog-warning-symbolic'
                                        );
                                    }
                                });
                            }
                        } catch (_e2) {
                            try { e.close(null); } catch (_ec) {}
                        }
                    });
                };
                nextBatch();
            });
    }

    _notifyTrash(title, body, iconName = 'user-trash-symbolic') {
        if (this._destroyed)
            return;
        try {
            if (!this._trashNotifSource) {
                this._trashNotifSource = new MessageTray.Source({
                    title: 'Lixeira',
                    iconName: 'user-trash-symbolic',
                });
                this._trashNotifSource.connect('destroy', () => {
                    this._trashNotifSource = null;
                });
                Main.messageTray.add(this._trashNotifSource);
            }
            const n = new MessageTray.Notification({
                source: this._trashNotifSource,
                title,
                body,
                iconName,
                urgency: MessageTray.Urgency.NORMAL,
            });
            this._trashNotifSource.addNotification(n);
        } catch (_e) {
            Main.notify(title, body);
        }
    }

    // ── Arrastar ícones de aplicativos para fixar/reordenar na Dock (área atual ou escolhida) ──
    _extractDraggedApp(source) {
        if (!source)
            return null;
        if (source.app?.get_id)
            return source.app;
        if (source._app?.get_id)
            return source._app;
        if (source._delegate?.app?.get_id)
            return source._delegate.app;
        if (typeof source.id === 'string' && source.id.endsWith('.desktop'))
            return this._appSys.lookup_app(source.id);
        return null;
    }

    _hitWorkspacePill(stageX, stageY) {
        if (!this._wsBox?.visible)
            return null;
        let best = null;
        let bestDist = Infinity;
        for (const pill of this._wsBox.get_children()) {
            if (!pill.visible || pill._wsIdx === undefined)
                continue;
            const [px, py] = pill.get_transformed_position();
            const [pw, ph] = pill.get_transformed_size();
            if (stageX >= px - 8 && stageX <= px + pw + 8 && stageY >= py - 26 && stageY <= py + ph + 32) {
                const dist = Math.abs(stageX - (px + pw / 2));
                if (dist < bestDist) {
                    bestDist = dist;
                    best = pill;
                }
            }
        }
        return best;
    }

    _hitAppFolder(stageX, stageY) {
        if (!this._foldersBox?.visible || !this._foldersIsland?.visible)
            return null;
        let best = null;
        let bestDist = Infinity;
        for (const child of this._foldersBox.get_children()) {
            if (!child.visible || !child._appFolder)
                continue;
            const [fx, fy] = child.get_transformed_position();
            const [fw, fh] = child.get_transformed_size();
            if (stageX >= fx - 8 && stageX <= fx + fw + 8 && stageY >= fy - 26 && stageY <= fy + fh + 32) {
                const dist = Math.abs(stageX - (fx + fw / 2));
                if (dist < bestDist) {
                    bestDist = dist;
                    best = child;
                }
            }
        }
        return best;
    }

    _countFolderWorkspaceWindows(folder) {
        if (!folder || typeof folder.wsIdx !== 'number')
            return 0;
        const ws = global.workspace_manager.get_workspace_by_index(folder.wsIdx);
        if (!ws)
            return 0;
        return (ws.list_windows?.() ?? []).filter(w =>
            w && !w.is_skip_taskbar() &&
            !w.is_on_all_workspaces() &&
            w.get_window_type?.() === Meta.WindowType.NORMAL &&
            w.get_gtk_application_id?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
            w.get_wm_class?.() !== 'br.brunogama.shelldeck.GeminiWeb'
        ).length;
    }

    _playFolderLaunchEffect(folderBtn, app, folder, {stageX = null, stageY = null} = {}) {
        if (this._destroyed || !folderBtn?.get_stage())
            return;
        const target = folderBtn._magTarget ?? folderBtn;
        const [bx, by] = target.get_transformed_position();
        const [bw, bh] = target.get_transformed_size();
        const cx = bx + bw / 2;
        const cy = by + bh / 2;
        const color = folder?.color || '#64d2ff';

        // 1. Ícone fantasma voando suavemente até a pasta destino
        if (app) {
            const ghostSz = Math.max(28, Math.round(bw * 0.72));
            const ghost = app.create_icon_texture(ghostSz);
            const startX = (typeof stageX === 'number' ? stageX : cx) - ghostSz / 2;
            const startY = (typeof stageY === 'number' ? stageY : (cy - 68)) - ghostSz / 2;
            ghost.set_pivot_point(0.5, 0.5);
            ghost.set_position(startX, startY);
            ghost.opacity = 240;
            Main.uiGroup.add_child(ghost);
            ghost.ease({
                x: cx - ghostSz / 2,
                y: cy - ghostSz / 2,
                scale_x: 0.32,
                scale_y: 0.32,
                opacity: 0,
                duration: 340,
                mode: Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
                onComplete: () => {
                    try { ghost.destroy(); } catch (_e) {}
                },
            });
        }

        // 2. Halo colorido pulsante + bounce na pasta destino
        const halo = new St.Widget({
            reactive: false,
            x: bx - 4,
            y: by - 4,
            width: bw + 8,
            height: bh + 8,
            style: `border-radius: ${Math.round((bw + 8) * 0.28)}px; border: 2px solid ${color}; background-color: transparent; box-shadow: 0 0 18px ${color};`,
        });
        halo.set_pivot_point(0.5, 0.5);
        halo.set({scale_x: 0.85, scale_y: 0.85, opacity: 230});
        Main.uiGroup.add_child(halo);
        halo.ease({
            scale_x: 1.32,
            scale_y: 1.32,
            opacity: 0,
            duration: 520,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => {
                try { halo.destroy(); } catch (_e) {}
            },
        });

        target.remove_all_transitions();
        target.set_pivot_point(0.5, 0.85);
        target.ease({
            scale_x: 1.14,
            scale_y: 1.14,
            translation_y: -5,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!target.get_stage())
                    return;
                target.ease({
                    scale_x: 1.0,
                    scale_y: 1.0,
                    translation_y: 0,
                    duration: 240,
                    mode: Clutter.AnimationMode.EASE_OUT_BACK,
                });
            },
        });
    }

    _pulseFolderArrived(folder) {
        if (this._destroyed || !this._foldersBox?.get_stage() || !folder)
            return;
        const freshBtn = this._foldersBox.get_children().find(c =>
            c._appFolder?.id === folder.id || (folder.profile && c._appFolder?.profile === folder.profile));
        if (freshBtn?.get_stage())
            this._playFolderLaunchEffect(freshBtn, null, folder);
        if (this._arrivedRebuildId) {
            GLib.source_remove(this._arrivedRebuildId);
            this._arrivedRebuildId = 0;
        }
        this._arrivedRebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 380, () => {
            this._arrivedRebuildId = 0;
            if (!this._destroyed)
                this._scheduleRebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _makeAppFolderButton(folder, sz, activeProfile, focusedApp) {
        const wsWinCount = this._countFolderWorkspaceWindows(folder);
        const isActiveCtx = Boolean(folder.profile && folder.profile === activeProfile);
        const notifCount = this._getFolderNotifCount(folder);

        const col = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-app-col',
        });

        const squircle = buildFolderSquircle(folder, this._appSys, sz, {
            isActiveContext: isActiveCtx || wsWinCount > 0,
            notifCount,
        });
        col.add_child(squircle);

        const dots = new St.BoxLayout({
            x_align: Clutter.ActorAlign.CENTER,
            style_class: 'sd-dock-dots',
        });
        const dotCount = Math.min(wsWinCount, 3);
        const activeDotStyle = `background-color: ${folder.color}; box-shadow: 0 0 8px ${folder.color};`;
        const idleDotStyle = `background-color: ${folder.color}; opacity: 0.45;`;
        for (let i = 0; i < dotCount; i++) {
            const dot = new St.Widget({
                style_class: 'sd-dock-dot sd-dock-dot-active',
            });
            dot.set_style(activeDotStyle);
            dots.add_child(dot);
        }
        if (dotCount === 0) {
            const ctxDot = new St.Widget({
                style_class: 'sd-dock-dot',
            });
            ctxDot.set_style(idleDotStyle);
            dots.add_child(ctxDot);
        }
        col.add_child(dots);

        const btn = new St.Button({
            style_class: `sd-dock-item sd-app-folder-btn${wsWinCount > 0 ? ' sd-dock-item-focused' : ''}`,
            can_focus: true,
            child: col,
        });
        btn._appFolder = folder;
        btn._magTarget = squircle;
        btn._dotsBox = dots;
        btn._lastFolderDotCount = dotCount;
        btn._notifBadge = squircle._notifBadge;

        btn.connect('enter-event', () => {
            const liveWinCount = this._countFolderWorkspaceWindows(folder);
            const appCount = (folder.apps ?? []).filter(id => Boolean(this._appSys.lookup_app(id))).length;
            let statusTxt;
            if (liveWinCount > 0)
                statusTxt = ` · ${liveWinCount} janela${liveWinCount > 1 ? 's' : ''} aberta${liveWinCount > 1 ? 's' : ''}`;
            else if (appCount === 0)
                statusTxt = ' · Pasta vazia';
            else
                statusTxt = ` · ${appCount} app${appCount > 1 ? 's' : ''} · Sem janelas`;
            this._showTooltip(btn, `${folder.name}${statusTxt}`);
            this._schedulePreviewHide(150);
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            this._hideTooltip();
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('button-press-event', (_a, ev) => {
            const b = ev.get_button();
            const state = ev.get_state?.() ?? 0;
            if (b === 2 || (b === 1 && (state & Clutter.ModifierType.SHIFT_MASK))) {
                this._hideTooltip();
                this._closePopover();
                if (folder.profile)
                    switchToProfileWorkspace(this._settings, folder.profile);
                else
                    activateFolderContext(this._settings, folder, this._appSys, {mode: 'bring'});
                return Clutter.EVENT_STOP;
            }
            if (b === 3) {
                this._hideTooltip();
                this._closePreview();
                this._openFolderContextMenu(btn, folder);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('clicked', () => this._openAppFolderPopover(btn, folder));

        return btn;
    }

    _openAppFolderPopover(btn, targetFolder) {
        this._hideTooltip();
        this._closePreview();
        const content = buildFolderPopoverContent({
            settings: this._settings,
            folder: targetFolder,
            appSys: this._appSys,
            tracker: this._tracker,
            onClose: () => this._closePopover(),
            onBounce: appId => this._bounceIcon(btn, appId),
            onBackgroundLaunch: (app, f, pos) => this._playFolderLaunchEffect(btn, app, f, pos),
            onBackgroundArrived: f => this._pulseFolderArrived(f),
            onDragStateChange: dragging => {
                this._dockInternalDrag = Boolean(dragging);
                if (dragging) {
                    this._hideTooltip();
                    this._closePreview();
                    this._resetMagnify();
                    this._setHidden(false);
                    this._showPinDropCatcher();
                } else {
                    this._hidePinDropCatcher();
                    this._clearPinHover();
                    if (this._pendingRebuildAfterDrag) {
                        this._pendingRebuildAfterDrag = false;
                        this._scheduleRebuild();
                    }
                    this._scheduleHideCheck(300);
                }
            },
            onReopen: updated => {
                this._closePopover();
                if (!updated || this._destroyed)
                    return;
                if (this._reopenFolderIdleId) {
                    GLib.source_remove(this._reopenFolderIdleId);
                    this._reopenFolderIdleId = 0;
                }
                this._reopenFolderIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._reopenFolderIdleId = 0;
                    if (this._destroyed || !this._foldersBox?.get_stage())
                        return GLib.SOURCE_REMOVE;
                    const freshBtn = this._foldersBox.get_children().find(c =>
                        c._appFolder?.id === updated.id || (updated.profile && c._appFolder?.profile === updated.profile));
                    if (freshBtn?.get_stage())
                        this._openAppFolderPopover(freshBtn, freshBtn._appFolder);
                    return GLib.SOURCE_REMOVE;
                });
            },
        });
        this._openPopover(btn, content);
    }

    _openFolderContextMenu(anchor, folder) {
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-dock-pop-list'});
        box.add_child(new St.Label({text: folder.name, style_class: 'sd-dock-pop-title'}));
        const addItem = (label, iconName, cb, danger = false) => {
            const b = new St.Button({style_class: `sd-dock-pop-item${danger ? ' sd-dock-danger' : ''}`, x_expand: true});
            const row = new St.BoxLayout({style: 'spacing: 8px;'});
            row.add_child(new St.Icon({icon_name: iconName, icon_size: 16}));
            row.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            b.set_child(row);
            b.connect('clicked', () => {
                this._closePopover();
                cb();
            });
            box.add_child(b);
        };
        addItem(`Ir para ${folder.name}`, 'go-next-symbolic', () => {
            if (folder.profile)
                switchToProfileWorkspace(this._settings, folder.profile);
            else
                activateFolderContext(this._settings, folder, this._appSys, {mode: 'bring'});
        });
        addItem('Ativar contexto e focar', 'media-playback-start-symbolic', () =>
            activateFolderContext(this._settings, folder, this._appSys, {mode: 'bring'}));
        addItem('Isolar (minimizar outros apps)', 'view-fullscreen-symbolic', () =>
            activateFolderContext(this._settings, folder, this._appSys, {mode: 'isolate'}));
        if (hasIsolatedWindows()) {
            addItem('Desfazer isolamento', 'view-restore-symbolic', () =>
                restoreIsolatedWindows());
        }
        addItem('Abrir todos os apps', 'window-new-symbolic', () =>
            activateFolderContext(this._settings, folder, this._appSys, {mode: 'launch-all'}));
        this._openPopover(anchor, box);
    }

    _computePinSlot(stageX, draggedAppId = null) {
        const children = this._appsBox?.get_children?.() ?? [];
        const allPinned = children.filter(b => b._isPinned && b.visible);
        const pinnedBtns = draggedAppId
            ? allPinned.filter(b => b._dockApp?.get_id?.() !== draggedAppId)
            : allPinned;
        if (!pinnedBtns.length) {
            const [ax] = (this._appsBox ?? this._box).get_transformed_position();
            return {index: 0, lineX: Math.round(ax), beforeAppId: null, atEnd: true};
        }
        const prevIdx = this._pinSlotIndex;
        for (let i = 0; i < pinnedBtns.length; i++) {
            const btn = pinnedBtns[i];
            const [rawX] = btn.get_transformed_position();
            const [bw] = btn.get_transformed_size();
            const bx = rawX - (btn.translation_x || 0);
            const mid = bx + bw / 2;
            // Pequena histerese para evitar troca nervosa da posição ao soltar o ícone
            const hyst = Math.max(4, Math.round(bw * 0.16));
            const threshold = prevIdx === i
                ? mid + hyst
                : (prevIdx === i + 1 ? mid - hyst : mid);
            if (stageX < threshold)
                return {index: i, lineX: Math.round(bx - 2), beforeAppId: btn._dockApp?.get_id?.() ?? null, atEnd: false};
        }
        const last = pinnedBtns[pinnedBtns.length - 1];
        const [rawLx] = last.get_transformed_position();
        const [lw] = last.get_transformed_size();
        const lx = rawLx - (last.translation_x || 0);
        return {index: pinnedBtns.length, lineX: Math.round(lx + lw + 2), beforeAppId: null, atEnd: true};
    }

    _applyPinSlotShift(slotIndex, draggedAppId = null) {
        if (!this._appsBox?.get_stage())
            return;
        const allPinned = this._appsBox.get_children().filter(b => b._isPinned && b.visible);
        const pinnedBtns = draggedAppId
            ? allPinned.filter(b => b._dockApp?.get_id?.() !== draggedAppId)
            : allPinned;
        for (let i = 0; i < pinnedBtns.length; i++) {
            const btn = pinnedBtns[i];
            const targetX = i < slotIndex ? -7 : 7;
            if (btn._sdPinShiftTarget === targetX)
                continue;
            btn._sdPinShiftTarget = targetX;
            btn.ease({
                translation_x: targetX,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    _resetPinSlotShift() {
        this._pinSlotIndex = null;
        if (!this._appsBox?.get_stage())
            return;
        for (const btn of this._appsBox.get_children()) {
            if (btn._sdPinShiftTarget !== undefined && btn._sdPinShiftTarget !== 0) {
                btn._sdPinShiftTarget = 0;
                btn.ease({
                    translation_x: 0,
                    duration: 140,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        }
    }

    _pinAppAtPos(appId, insertIdx, targetWsIdx = null, beforeAppId = null, atEnd = false) {
        if (!appId)
            return;
        const activeWs = global.workspace_manager.get_active_workspace_index();
        const perWs = this._settings.get_boolean('dock-per-workspace');

        if (perWs || (targetWsIdx !== null && targetWsIdx !== activeWs)) {
            // Se o usuário soltou em uma pílula de workspace específica, garante modo por workspace
            const ws = targetWsIdx ?? activeWs;
            if (!perWs)
                this._settings.set_boolean('dock-per-workspace', true);
            const rawCur = this._getWsFavIds(ws);
            if (beforeAppId === appId && rawCur.includes(appId))
                return;
            const cur = rawCur.filter(id => id !== appId);
            let pos;
            if (atEnd) {
                pos = cur.length;
            } else if (beforeAppId) {
                const realIdx = cur.indexOf(beforeAppId);
                pos = realIdx >= 0 ? realIdx : cur.length;
            } else {
                const oldIdx = rawCur.indexOf(appId);
                const adj = (oldIdx !== -1 && oldIdx < insertIdx) ? insertIdx - 1 : insertIdx;
                pos = Math.max(0, Math.min(cur.length, adj));
            }
            cur.splice(pos, 0, appId);
            if (ws === activeWs)
                this._bounceUntil.set(appId, Date.now() + 900);
            this._setWsFavIds(ws, cur);
            if (ws !== activeWs) {
                const app = this._appSys.lookup_app(appId);
                const meta = getProfileMeta(getWorkspaceProfile(this._settings, ws));
                Main.notify('ShellDeck', `${app?.get_name() ?? 'App'} fixado em ${meta.label} (Área ${ws + 1})`);
            }
            return;
        }

        const favs = global.settings?.get_strv?.('favorite-apps') ?? this._favs.getFavorites().map(a => a.get_id());
        if (beforeAppId === appId && favs.includes(appId))
            return;
        const withoutSelf = favs.filter(id => id !== appId);
        let targetPos;
        if (atEnd) {
            targetPos = withoutSelf.length;
        } else if (beforeAppId) {
            const realIdx = withoutSelf.indexOf(beforeAppId);
            targetPos = realIdx >= 0 ? realIdx : withoutSelf.length;
        } else {
            targetPos = Math.max(0, Math.min(withoutSelf.length, insertIdx));
        }
        this._bounceUntil.set(appId, Date.now() + 900);
        try {
            const nextFavs = [...withoutSelf];
            nextFavs.splice(targetPos, 0, appId);
            global.settings.set_strv('favorite-apps', nextFavs);
        } catch (_e) {
            if (this._favs.isFavorite(appId)) {
                this._favs.moveFavoriteToPos(appId, Math.min(targetPos, Math.max(0, favs.length - 1)));
            } else {
                this._favs.addFavoriteAtPos(appId, Math.min(targetPos, favs.length));
            }
        }
    }

    _showPinLine(lineX) {
        if (!this._box?.get_stage())
            return;
        const sz = this._iconSize();
        const [, dy] = this._box.get_transformed_position();
        const [, dh] = this._box.get_transformed_size();
        const lineY = Math.round(dy + (dh - sz) / 2 - 2);
        if (!this._pinLine) {
            this._pinLine = new St.Widget({
                style_class: 'sd-dock-pin-line',
                width: 4,
                height: sz,
                reactive: false,
            });
            Main.layoutManager.addTopChrome(this._pinLine, {affectsStruts: false, trackFullscreen: false});
            try { Shell.util_set_hidden_from_pick(this._pinLine, true); } catch (_e) {}
        }
        this._pinLine.set_size(4, sz);
        this._pinLine.set_position(lineX - 2, lineY);
        this._pinLine.visible = true;
    }

    _getDockDropZone() {
        if (!this._box?.get_stage())
            return null;
        const [dx, dy] = this._box.get_transformed_position();
        const [dw, dh] = this._box.get_transformed_size();
        if (dw <= 0 || dh <= 0)
            return null;
        const mon = Main.layoutManager.primaryMonitor;
        const padX = 24;
        const padTop = 30;
        const x = Math.round(dx - padX);
        const y = Math.round(dy - padTop);
        const w = Math.round(dw + padX * 2);
        const bottom = mon ? (mon.y + mon.height) : Math.round(dy + dh + 40);
        const h = Math.max(Math.round(dh + padTop + 24), bottom - y);
        return {x, y, w, h};
    }

    _showPinDropCatcher() {
        if (this._destroyed || !this._box?.get_stage() || !this._box._delegate)
            return;
        const zone = this._getDockDropZone();
        if (!zone)
            return;
        if (!this._pinDropCatcher) {
            const catcher = new St.Widget({
                reactive: true,
                opacity: 0,
            });
            catcher._delegate = this._box._delegate;
            Main.layoutManager.addChrome(catcher, {
                affectsStruts: false,
                trackFullscreen: false,
            });
            try {
                const parent = this._box.get_parent();
                if (parent && catcher.get_parent() === parent)
                    parent.set_child_below_sibling(catcher, this._box);
            } catch (_e) {}
            this._pinDropCatcher = catcher;
        }
        this._pinDropCatcher.set_position(zone.x, zone.y);
        this._pinDropCatcher.set_size(zone.w, zone.h);
        this._pinDropCatcher.visible = true;
    }

    _hidePinDropCatcher() {
        if (this._pinCatcherIdleId) {
            GLib.source_remove(this._pinCatcherIdleId);
            this._pinCatcherIdleId = 0;
        }
        if (!this._pinDropCatcher)
            return;
        try { this._pinDropCatcher._delegate = null; } catch (_e) {}
        try { Main.layoutManager.removeChrome(this._pinDropCatcher); } catch (_e) {}
        try { this._pinDropCatcher.destroy(); } catch (_e) {}
        this._pinDropCatcher = null;
    }

    _scheduleHidePinDropCatcher() {
        if (this._pinDropCatcher)
            this._pinDropCatcher.visible = false;
        if (this._pinCatcherIdleId)
            return;
        this._pinCatcherIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pinCatcherIdleId = 0;
            this._hidePinDropCatcher();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearPinHover() {
        if (this._pinLeaveId) {
            GLib.source_remove(this._pinLeaveId);
            this._pinLeaveId = 0;
        }
        this._resetPinSlotShift();
        if (this._pinLine) {
            try { Main.layoutManager.removeChrome(this._pinLine); } catch (_e) {}
            this._pinLine.destroy();
            this._pinLine = null;
        }
        if (this._pinHoverPill) {
            try { this._pinHoverPill.remove_style_class_name('sd-dock-ws-drop'); } catch (_e) {}
            this._pinHoverPill = null;
        }
        if (this._pinHoverFolder) {
            try { this._pinHoverFolder.remove_style_class_name('sd-dock-folder-drop'); } catch (_e) {}
            this._pinHoverFolder = null;
        }
        this._appsIsland?.remove_style_class_name('sd-dock-pin-hover');
        this._pinHintKey = null;
        if (!this._dragHover)
            this._hideDropFx();
    }

    _setupAppPinDnd() {
        if (!this._box)
            return;
        if (this._appPinDragMonitor) {
            try { DND.removeDragMonitor(this._appPinDragMonitor); } catch (_e) {}
            this._appPinDragMonitor = null;
        }
        this._appPinDragMonitor = {
            dragMotion: dragEvent => {
                if (this._destroyed)
                    return DND.DragMotionResult.CONTINUE;
                const app = this._extractDraggedApp(dragEvent.source);
                if (!app)
                    return DND.DragMotionResult.CONTINUE;
                // Revela a dock automaticamente quando um app é arrastado perto da borda inferior
                const mon = Main.layoutManager.primaryMonitor;
                if (mon && dragEvent.y >= mon.y + mon.height - 160) {
                    this._setHidden(false);
                    if (this._overviewDragging || this._dockInternalDrag)
                        this._showPinDropCatcher();
                }
                const zone = this._getDockDropZone();
                if (!zone ||
                    dragEvent.x < zone.x || dragEvent.x > zone.x + zone.w ||
                    dragEvent.y < zone.y || dragEvent.y > zone.y + zone.h) {
                    if (this._pinLine || this._pinHoverPill || this._pinHoverFolder || this._pinHintKey)
                        this._clearPinHover();
                }
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._appPinDragMonitor);

        this._box._delegate = {
            handleDragOver: (source, _actor, _x, _y, _time) => {
                const app = this._extractDraggedApp(source);
                if (!app)
                    return DND.DragMotionResult.CONTINUE;
                const [stageX, stageY] = global.get_pointer();
                const wsPill = this._hitWorkspacePill(stageX, stageY);
                const activeWs = global.workspace_manager.get_active_workspace_index();

                if (this._pinHoverPill && this._pinHoverPill !== wsPill) {
                    try { this._pinHoverPill.remove_style_class_name('sd-dock-ws-drop'); } catch (_e) {}
                    this._pinHoverPill = null;
                }

                const folderBtn = this._hitAppFolder(stageX, stageY);
                if (this._pinHoverFolder && this._pinHoverFolder !== folderBtn) {
                    try { this._pinHoverFolder.remove_style_class_name('sd-dock-folder-drop'); } catch (_e) {}
                    this._pinHoverFolder = null;
                }

                if (folderBtn) {
                    this._resetPinSlotShift();
                    if (this._pinLine) this._pinLine.visible = false;
                    this._appsIsland?.remove_style_class_name('sd-dock-pin-hover');
                    folderBtn.add_style_class_name('sd-dock-folder-drop');
                    this._pinHoverFolder = folderBtn;
                    const f = folderBtn._appFolder;
                    const key = `folder:${f.id}:${app.get_id()}`;
                    if (this._pinHintKey !== key) {
                        this._pinHintKey = key;
                        this._showDropHint(folderBtn, `Solte para adicionar em ${f.name}`, f.color || '#64d2ff', 'folder-symbolic');
                    }
                    return DND.DragMotionResult.COPY_DROP;
                }

                if (wsPill) {
                    this._resetPinSlotShift();
                    if (this._pinLine) this._pinLine.visible = false;
                    this._appsIsland?.remove_style_class_name('sd-dock-pin-hover');
                    wsPill.add_style_class_name('sd-dock-ws-drop');
                    this._pinHoverPill = wsPill;
                    const meta = wsPill._wsMeta ?? getProfileMeta(getWorkspaceProfile(this._settings, wsPill._wsIdx));
                    const key = `ws:${wsPill._wsIdx}:${app.get_id()}`;
                    if (this._pinHintKey !== key) {
                        this._pinHintKey = key;
                        this._showDropHint(wsPill, `Solte para fixar em ${meta.label} (Área ${wsPill._wsIdx + 1})`, meta.color, 'view-pin-symbolic');
                    }
                    return DND.DragMotionResult.COPY_DROP;
                }

                this._appsIsland?.add_style_class_name('sd-dock-pin-hover');
                const id = app.get_id();
                const slot = this._computePinSlot(stageX, id);
                this._pinSlotIndex = slot.index;
                this._applyPinSlotShift(slot.index, id);
                this._showPinLine(slot.lineX);

                const alreadyPinned = this._isAppPinned(id) && !source?.isFolderItem;
                const perWs = this._settings.get_boolean('dock-per-workspace');
                const meta = getProfileMeta(getWorkspaceProfile(this._settings, activeWs));
                const hintTxt = alreadyPinned
                    ? `Mover ${app.get_name()}`
                    : (perWs ? `Solte para fixar em ${meta.label}` : `Solte para fixar ${app.get_name()}`);
                const key = `apps:${alreadyPinned}:${activeWs}:${id}`;
                if (this._pinHintKey !== key) {
                    this._pinHintKey = key;
                    this._showDropHint(this._appsIsland ?? this._box, hintTxt, perWs ? meta.color : '#78aeed', 'view-pin-symbolic');
                }
                return alreadyPinned ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.COPY_DROP;
            },

            acceptDrop: (source, _actor, _x, _y, _time) => {
                const app = this._extractDraggedApp(source);
                if (!app)
                    return false;
                const [stageX, stageY] = global.get_pointer();
                const folderBtn = this._hitAppFolder(stageX, stageY);
                const wsPill = this._hitWorkspacePill(stageX, stageY);
                const id = app.get_id();
                const slot = (!folderBtn && !wsPill) ? this._computePinSlot(stageX, id) : null;
                this._scheduleHidePinDropCatcher();
                this._clearPinHover();

                if (folderBtn) {
                    const f = folderBtn._appFolder;
                    if (source?.isFolderItem && source.sourceFolderId && source.sourceFolderId !== f.id)
                        removeAppFromFolder(this._settings, source.sourceFolderId, id);
                    addAppToFolder(this._settings, f.id, id);
                    if (source?.isDockItem && this._isAppPinned(id))
                        this._toggleAppPin(id);
                    if (source?.isFolderItem) {
                        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            if (!this._destroyed)
                                this._closePopover();
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    global._shelldeck?.livePill?.flash?.(
                        'folder-symbolic',
                        `${app.get_name()} → ${f.name}`,
                        'Adicionado à pasta da Dock',
                        f.color || '#64d2ff',
                        3
                    );
                    return true;
                }

                if (wsPill) {
                    const targetWs = wsPill._wsIdx;
                    const endPos = this._getWsFavIds(targetWs).length;
                    this._pinAppAtPos(id, endPos, targetWs);
                    if (source?.isFolderItem) {
                        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                            if (!this._destroyed)
                                this._closePopover();
                            return GLib.SOURCE_REMOVE;
                        });
                    }
                    return true;
                }

                const activeWs = global.workspace_manager.get_active_workspace_index();
                this._pinAppAtPos(id, slot.index, activeWs, slot.beforeAppId, slot.atEnd);
                if (source?.isFolderItem) {
                    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        if (!this._destroyed)
                            this._closePopover();
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return true;
            },
        };
    }

    // ── Drag-and-Drop na Dock (Celular estilo Huawei HarmonyOS + Lixeira) ──
    _stopDndGuards() {
        if (this._dndWatchdogId) {
            GLib.source_remove(this._dndWatchdogId);
            this._dndWatchdogId = 0;
        }
        if (this._dndEscId) {
            try { global.stage.disconnect(this._dndEscId); } catch (_e) {}
            this._dndEscId = 0;
        }
    }

    _setupDnd() {
        const dnd = global.backend?.get_dnd?.();
        if (!dnd)
            return;
        this._dnd = dnd;
        dnd.connectObject(
            'dnd-enter', () => {
                this._stopDndGuards();
                this._dndActive = true;
                this._dndCancelled = false;
                this._dndFiles = null;
                this._dndFetching = false;
                this._dndPendingTarget = null;
                this._setHidden(false);
                // Detecta cancelamento via Esc durante o arraste para não disparar drop no dnd-leave
                this._dndEscId = global.stage.connect('captured-event', (_s, ev) => {
                    if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                        this._dndCancelled = true;
                        this._setDragHover(null);
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
                // Watchdog de segurança caso o compositor perca o dnd-leave
                this._dndWatchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
                    this._dndWatchdogId = 0;
                    if (!this._destroyed && this._dndActive) {
                        this._dndActive = false;
                        this._dndCancelled = true;
                        this._dndPendingTarget = null;
                        this._setDragHover(null);
                        this._stopDndGuards();
                    }
                    return GLib.SOURCE_REMOVE;
                });
            },
            'dnd-position-change', (_d, x, y) => {
                if (!this._dndActive || this._dndCancelled)
                    return;
                // Se arrastar um arquivo sobre a pilha recolhida, desempilha instantaneamente os destinos
                if (this._utilPileBtn?.visible && this._utilPileBtn.get_stage()) {
                    const [ax, ay] = this._utilPileBtn.get_transformed_position();
                    const [aw, ah] = this._utilPileBtn.get_transformed_size();
                    if (x >= ax - 14 && x <= ax + aw + 14 && y >= ay - 20 && y <= ay + ah + 14)
                        this.expandUtilForDrag();
                }
                const target = this._hitDndTarget(x, y);
                this._setDragHover(target);
                if (target?.type === 'app' && target.app)
                    this._checkSpringLoadedHover(target.app);
                else
                    this._cancelSpringHover();
            },
            'dnd-leave', () => {
                this._cancelSpringHover(true);
                const target = this._dragHover;
                const cancelled = this._dndCancelled;
                this._dndActive = false;
                this._dndCancelled = false;
                this._stopDndGuards();
                this._setDragHover(null);
                this._scheduleUtilCollapse(480);
                if (!target || cancelled) {
                    this._dndFiles = null;
                    this._dndPendingTarget = null;
                    return;
                }
                if (this._dndFiles?.length) {
                    const files = this._dndFiles;
                    this._dndFiles = null;
                    this._dispatchDrop(target, files);
                } else if (this._dndFetching) {
                    this._dndPendingTarget = target;
                }
            },
            this);
    }

    _cancelSpringHover(resetActivated = false) {
        if (this._springHoverId) {
            GLib.source_remove(this._springHoverId);
            this._springHoverId = 0;
        }
        this._springHoverAppId = null;
        if (resetActivated)
            this._springActivatedAppId = null;
    }

    _checkSpringLoadedHover(app) {
        const appId = app?.get_id?.();
        if (!appId) {
            this._cancelSpringHover();
            return;
        }
        if (appId === this._springHoverAppId || appId === this._springActivatedAppId)
            return;
        this._cancelSpringHover();
        const wins = app.get_windows().filter(w => !w.is_skip_taskbar());
        if (!wins.length)
            return;
        this._springHoverAppId = appId;
        this._springHoverId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 520, () => {
            this._springHoverId = 0;
            if (this._destroyed || !this._dndActive || this._springHoverAppId !== appId)
                return GLib.SOURCE_REMOVE;
            this._springActivatedAppId = appId;
            const liveWins = app.get_windows().filter(w => !w.is_skip_taskbar());
            if (liveWins.length) {
                liveWins.sort((a, b) => (b.get_user_time?.() ?? 0) - (a.get_user_time?.() ?? 0));
                const w = liveWins[0];
                try {
                    if (w.minimized) w.unminimize();
                    Main.activateWindow(w);
                } catch (_e) {}
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _readDndUris(sel, mime) {
        if (this._dndFiles || this._dndFetching)
            return;
        this._dndFetching = true;
        try {
            const stream = Gio.MemoryOutputStream.new_resizable();
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, mime, 65536, stream, null, (s, res) => {
                this._dndFetching = false;
                try {
                    s.transfer_finish(res);
                    stream.close(null);
                    const text = new TextDecoder().decode(stream.steal_as_bytes().get_data());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#') && l !== 'copy' && l !== 'cut')
                        .map(u => {
                            if (u.startsWith('file://')) {
                                try { return Gio.File.new_for_uri(u).get_path(); } catch (_e) { return null; }
                            }
                            return null;
                        })
                        .filter(p => p && GLib.file_test(p, GLib.FileTest.EXISTS));
                    this._dndFiles = paths;
                    if (this._dndPendingTarget && !this._destroyed) {
                        const tgt = this._dndPendingTarget;
                        this._dndPendingTarget = null;
                        if (paths.length)
                            this._dispatchDrop(tgt, paths);
                    }
                } catch (_e) {
                    this._dndFiles = [];
                }
            });
        } catch (_e) {
            this._dndFetching = false;
            this._dndFiles = [];
        }
    }

    _dispatchDrop(target, paths) {
        if (!paths?.length || this._destroyed || !target)
            return;
        if (target.type === 'shelf') {
            this._bounceIcon(this._shelfBtn);
            this._shelfRef?.addPaths?.(paths, {autoOpen: false});
            return;
        }
        if (target.type === 'landrop') {
            this._bounceIcon(this._lanDropBtn);
            this._sendFilesLanDrop(paths);
            return;
        }
        if (target.type === 'phone') {
            this._playHuaweiBurst(this._phoneBtn);
            if (this._onSendPhoneFiles)
                this._onSendPhoneFiles(paths, this._phoneBtn);
            else
                this._sendToPhoneTaildrop(paths);
        } else if (target.type === 'trash') {
            this._moveToTrash(paths);
        } else if (target.type === 'stack' && target.path) {
            this._bounceIcon(target.btn);
            this._copyFilesToFolder(paths, target.path, target.name || 'Pasta');
        } else if (target.type === 'dock-pin') {
            // Arrastou arquivo(s) .desktop do gerenciador de arquivos para fixar na dock da área atual
            let pinned = 0;
            const [sx] = global.get_pointer();
            const slot = this._computePinSlot(sx);
            for (const p of paths) {
                if (!p.endsWith('.desktop')) continue;
                const app = this._appSys.lookup_app(GLib.path_get_basename(p));
                if (app) {
                    const id = app.get_id();
                    const ws = global.workspace_manager.get_active_workspace_index();
                    this._pinAppAtPos(id, slot.index + pinned, ws, pinned === 0 ? slot.beforeAppId : null, slot.atEnd);
                    pinned++;
                }
            }
            if (pinned > 0)
                Main.notify('ShellDeck', `${pinned} aplicativo(s) fixado(s) na área atual`);
        } else if (target.type === 'app' && target.app) {
            // Se arrastar um .desktop sobre a área de apps, fixa na dock na posição sob o cursor
            if (paths.every(p => p.endsWith('.desktop'))) {
                const [sx] = global.get_pointer();
                const slot = this._computePinSlot(sx);
                let idx = 0;
                for (const p of paths) {
                    const app = this._appSys.lookup_app(GLib.path_get_basename(p));
                    if (app) {
                        const ws = global.workspace_manager.get_active_workspace_index();
                        this._pinAppAtPos(app.get_id(), slot.index + idx, ws, idx === 0 ? slot.beforeAppId : null, slot.atEnd);
                        idx++;
                    }
                }
                return;
            }
            this._bounceIcon(target.btn, target.app.get_id());
            try {
                const uris = paths.map(p => Gio.File.new_for_path(p).get_uri());
                const ctx = global.create_app_launch_context(0, -1);
                if (target.app.app_info?.launch_uris)
                    target.app.app_info.launch_uris(uris, ctx);
                else
                    target.app.activate();
            } catch (e) {
                Main.notify('ShellDeck', `Não foi possível abrir em ${target.app.get_name()}: ${e.message}`);
            }
        }
    }

    _hitDndTarget(x, y) {
        const hit = actor => {
            if (!actor?.visible || !actor.get_stage())
                return false;
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            return x >= ax - 8 && x <= ax + aw + 8 && y >= ay - 16 && y <= ay + ah + 14;
        };
        if (hit(this._shelfBtn))
            return {type: 'shelf', btn: this._shelfBtn};
        if (hit(this._lanDropBtn))
            return {type: 'landrop', btn: this._lanDropBtn};
        if (hit(this._phoneBtn))
            return {type: 'phone', btn: this._phoneBtn};
        if (hit(this._trashBtn))
            return {type: 'trash', btn: this._trashBtn};
        if (this._customStacksBox) {
            for (const btn of this._customStacksBox.get_children()) {
                if (btn._stackPath && hit(btn))
                    return {type: 'stack', btn, path: btn._stackPath, name: btn._stackName};
            }
        }
        if (this._appsBox) {
            for (const btn of this._appsBox.get_children()) {
                if (btn._dockApp && hit(btn))
                    return {type: 'app', btn, app: btn._dockApp};
            }
        }
        return null;
    }

    _setDragHover(target) {
        if (this._dragHover?.btn === target?.btn && this._dragHover?.type === target?.type)
            return;
        // limpa estado anterior
        if (this._dragHover?.btn) {
            const prev = this._dragHover.btn;
            const prevTarget = prev._magTarget ?? prev;
            for (const el of [prev, prevTarget]) {
                el.remove_style_class_name('sd-dock-phone-drop');
                el.remove_style_class_name('sd-dock-trash-drop');
                el.remove_style_class_name('sd-dock-app-drop');
            }
            const ic = prev._magTarget ?? prev._dockIcon ?? this._trashIcon;
            ic?.remove_all_transitions();
            ic?.ease({scale_x: 1, scale_y: 1, translation_y: 0, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        }
        this._hideDropFx();
        this._dragHover = target;
        if (!target)
            return;

        const sel = global.display.get_selection();
        const mimes = sel?.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
        // Aceita apenas URIs reais de arquivos (nunca text/plain, evitando apagar pastas ao arrastar texto!)
        const mime = ['text/uri-list', 'x-special/gnome-copied-files']
            .find(m => mimes.includes(m));
        if (!mime) {
            this._dragHover = null;
            return;
        }
        this._readDndUris(sel, mime);

        if (target.type === 'shelf' && this._shelfBtn) {
            const ic = this._shelfBtn._magTarget ?? this._shelfWrap;
            ic?.add_style_class_name('sd-dock-app-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.20, scale_y: 1.20, translation_y: -4, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showDropHint(this._shelfBtn, 'Solte para guardar na Prateleira', '#64d2ff', 'folder-documents-symbolic');
        } else if (target.type === 'landrop' && this._lanDropBtn) {
            const ic = this._lanDropBtn._magTarget ?? this._lanDropBtn._dockIcon;
            ic?.add_style_class_name('sd-dock-app-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.22, scale_y: 1.22, translation_y: -4, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            const st = this._readLanDropStatusSync();
            const peers = st?.peers ?? [];
            const txt = peers.length === 1
                ? `Solte para enviar para ${peers[0].name}`
                : 'Solte para enviar via LAN Drop';
            this._showDropHint(this._lanDropBtn, txt, '#0a84ff', 'send-to-symbolic');
        } else if (target.type === 'phone' && this._phoneBtn) {
            const ic = this._phoneBtn._magTarget ?? this._phoneBtn._dockIcon;
            ic?.add_style_class_name('sd-dock-phone-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.22, scale_y: 1.22, translation_y: -4, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showHuaweiHoverAura(this._phoneBtn, 'Solte para enviar ao celular');
        } else if (target.type === 'trash' && this._trashBtn) {
            const ic = this._trashBtn._magTarget ?? this._trashIcon;
            ic?.add_style_class_name('sd-dock-trash-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.20, scale_y: 1.20, translation_y: -4, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showDropHint(this._trashBtn, 'Solte para mover para a Lixeira', '#ff6961', 'user-trash-symbolic');
        } else if (target.type === 'stack' && target.btn) {
            const ic = target.btn._magTarget;
            ic?.add_style_class_name('sd-dock-app-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.18, scale_y: 1.18, translation_y: -4, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showDropHint(target.btn, `Solte para copiar em ${target.name}`, '#30d158', 'folder-symbolic');
        } else if (target.type === 'app' && target.btn) {
            const ic = target.btn._magTarget;
            ic?.add_style_class_name('sd-dock-app-drop');
            if (ic) {
                ic.set_pivot_point(0.5, 0.85);
                ic.ease({scale_x: 1.18, scale_y: 1.18, translation_y: -4, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_BACK});
            }
            this._showDropHint(target.btn, `Solte para abrir em ${target.app.get_name()}`, '#78aeed', 'document-open-symbolic');
        }
    }

    _showDropHint(anchor, text, accent = '#64d2ff', iconName = null) {
        this._dropHint?.destroy();
        const hint = new St.BoxLayout({
            style_class: 'sd-dock-drop-hint',
            reactive: false,
        });
        const ic = iconName ?? (accent === '#64d2ff' ? 'document-send-symbolic' : 'user-trash-symbolic');
        hint.add_child(new St.Icon({icon_name: ic, icon_size: 16, style: `color: ${accent};`}));
        hint.add_child(new St.Label({text, style_class: 'agenda-title', y_align: Clutter.ActorAlign.CENTER}));
        Main.layoutManager.addTopChrome(hint, {affectsStruts: false, trackFullscreen: false});
        try { Shell.util_set_hidden_from_pick(hint, true); } catch (_e) {}
        this._dropHint = hint;
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            if (this._dropHint !== hint || this._destroyed || !hint.get_stage())
                return GLib.SOURCE_REMOVE;
            const [ax] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const [, dy] = this._box.get_transformed_position();
            const [, hw] = hint.get_preferred_width(-1);
            const [, hh] = hint.get_preferred_height(-1);
            const mon = Main.layoutManager.primaryMonitor;
            let x = Math.round(ax + aw / 2 - hw / 2);
            if (mon) x = Math.max(mon.x + 8, Math.min(x, mon.x + mon.width - hw - 8));
            hint.set_position(x, Math.round(dy - hh - 14));
            hint.set({opacity: 0, translation_y: 8});
            hint.ease({opacity: 255, translation_y: 0, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            return GLib.SOURCE_REMOVE;
        });
    }

    // Aurora + ondas concêntricas pulsando para cima a partir do ícone do celular (estilo Huawei HarmonyOS)
    _showHuaweiHoverAura(anchor, text) {
        this._showDropHint(anchor, text, '#64d2ff');
        this._dropAura?.destroy();
        const W = 220, H = 120;
        let phase = 0;
        const canvas = new St.DrawingArea({width: W, height: H, reactive: false});
        canvas.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2;
            const cy = h - 4;
            // brilho aurora ciano → lilás subindo da dock
            const grad = new Cairo.RadialGradient(cx, cy, 6, cx, cy, w * 0.52);
            grad.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.55);
            grad.addColorStopRGBA(0.45, 0.58, 0.44, 0.96, 0.28);
            grad.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0.0);
            cr.setSource(grad);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            // 3 ondas concêntricas pulsantes
            for (let i = 0; i < 3; i++) {
                const p = (phase + i / 3) % 1;
                const r = 14 + p * 86;
                const alpha = (1 - p) * 0.55;
                cr.arc(cx, cy, r, Math.PI, Math.PI * 2);
                cr.setSourceRGBA(0.45, 0.84, 1.0, alpha);
                cr.setLineWidth(2.0 * (1 - p * 0.5));
                cr.stroke();
            }
            cr.$dispose();
        });
        Main.layoutManager.addTopChrome(canvas, {affectsStruts: false, trackFullscreen: false});
        try { Shell.util_set_hidden_from_pick(canvas, true); } catch (_e) {}
        this._dropAura = canvas;
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        canvas.set_position(Math.round(ax + aw / 2 - W / 2), Math.round(dy - H + 12));
        this._dropAuraId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            if (this._destroyed || this._dropAura !== canvas) {
                this._dropAuraId = 0;
                return GLib.SOURCE_REMOVE;
            }
            phase = (phase + 0.025) % 1;
            canvas.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _playHuaweiBurst(anchor) {
        if (!anchor) return;
        const W = 240, H = 130;
        let t = 0;
        const burst = new St.DrawingArea({width: W, height: H, reactive: false});
        burst.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2, cy = h - 4;
            const r = 16 + t * 105;
            const a = Math.max(0, 1 - t);
            const g = new Cairo.RadialGradient(cx, cy, 4, cx, cy, r);
            g.addColorStopRGBA(0, 0.25, 0.90, 0.65, a * 0.65);
            g.addColorStopRGBA(0.55, 0.39, 0.82, 1.0, a * 0.38);
            g.addColorStopRGBA(1, 0.58, 0.44, 0.96, 0);
            cr.setSource(g);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            cr.arc(cx, cy, r, Math.PI, Math.PI * 2);
            cr.setSourceRGBA(0.55, 0.92, 1.0, a * 0.85);
            cr.setLineWidth(2.6 * a);
            cr.stroke();
            cr.$dispose();
        });
        Main.layoutManager.addTopChrome(burst, {affectsStruts: false, trackFullscreen: false});
        const [ax] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, dy] = this._box.get_transformed_position();
        burst.set_position(Math.round(ax + aw / 2 - W / 2), Math.round(dy - H + 12));
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 25, () => {
            t += 0.07;
            if (t >= 1 || this._destroyed) {
                try { Main.layoutManager.removeChrome(burst); } catch (_e) {}
                burst.destroy();
                return GLib.SOURCE_REMOVE;
            }
            burst.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _hideDropFx() {
        if (this._dropAuraId) {
            GLib.source_remove(this._dropAuraId);
            this._dropAuraId = 0;
        }
        if (this._dropAura) {
            try { Main.layoutManager.removeChrome(this._dropAura); } catch (_e) {}
            this._dropAura.destroy();
            this._dropAura = null;
        }
        if (this._dropHint) {
            try { Main.layoutManager.removeChrome(this._dropHint); } catch (_e) {}
            this._dropHint.destroy();
            this._dropHint = null;
        }
    }

    async _sendToPhoneTaildrop(paths) {
        // Prioriza GSConnect / ADB via GalaxyHub quando conectado (Quick Share local instantâneo)
        const hub = global._shelldeck?.galaxy;
        if (hub && (hub.state?.s26?.gsconnectConnected || hub.state?.s26?.adbSerial)) {
            await hub.sendFilesToS26(paths);
            return;
        }
        try {
            const raw = await runCmdAsync(['tailscale', 'status', '--json'], 8000);
            const st = JSON.parse(raw);
            const selfUid = st.Self?.UserID;
            const peers = Object.values(st.Peer ?? {});
            // Restringe estritamente ao mesmo usuário da tailnet (falha fechado sem selfUid — B7)
            const phone = peers.find(
                p => p.Online
                    && /^(android|ios)$/i.test(p.OS ?? '')
                    && Boolean(selfUid) && p.UserID === selfUid
                    && p.TailscaleIPs?.length > 0
            );
            const targetIp = phone?.TailscaleIPs?.[0];
            const name = phone?.HostName || targetIp;
            if (!targetIp) {
                Main.notify('ShellDeck', 'Nenhum celular online no Tailscale para receber o arquivo');
                return;
            }
            Main.notify('ShellDeck', `Enviando ${paths.length} arquivo(s) para ${name}…`);
            await runCmdAsync(['tailscale', 'file', 'cp', '--', ...paths, `${targetIp}:`], 60_000);
            Main.notify('ShellDeck', `Enviado para ${name}!`);
        } catch (e) {
            Main.notify('ShellDeck', `Falha no envio: ${e.message}`);
        }
    }

    _moveToTrash(paths) {
        if (!paths?.length) return;
        let pending = paths.length;
        let ok = 0;
        for (const p of paths) {
            const f = Gio.File.new_for_path(p);
            f.trash_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
                try {
                    file.trash_finish(res);
                    ok++;
                } catch (_e) {}
                if (--pending === 0 && !this._destroyed) {
                    Main.notify('ShellDeck', ok > 0
                        ? `${ok} item(ns) movido(s) para a Lixeira`
                        : 'Não foi possível mover para a Lixeira');
                }
            });
        }
    }

    _openPhoneFallback() {
        try {
            Gio.Subprocess.new(['scrcpy', '--stay-awake'], Gio.SubprocessFlags.NONE);
        } catch (_e) {
            Main.notify('ShellDeck', 'Ative o applet "Ecossistema Mobile" ou conecte via USB/Tailscale');
        }
    }

    _openUri(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, null);
        } catch (e) {
            console.error(`[meny] dock open ${uri}: ${e.message}`);
        }
    }

    // ── Tooltip limpa flutuante acima do ícone (apenas o nome) ──
    _showTooltip(anchor, spec) {
        this._hideTooltip();
        const isObj = spec && typeof spec === 'object';
        const text = isObj ? (spec.text ?? '') : String(spec ?? '');
        if (!text || this._destroyed || !this._box?.visible || !anchor?.get_stage())
            return;

        const tip = new St.BoxLayout({
            style_class: 'sd-dock-tooltip',
            reactive: false,
            visible: false,
        });
        tip.add_child(new St.Label({
            text,
            style_class: 'sd-dock-tip-main',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._tooltip = tip;
        Main.uiGroup.add_child(tip);
        this._tooltipIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._tooltipIdleId = 0;
            if (this._tooltip !== tip || this._destroyed || !tip.get_stage() ||
                !anchor?.get_stage() || !this._box?.get_stage())
                return GLib.SOURCE_REMOVE;
            const [ax, ay] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const [, dy] = this._box.get_transformed_position();
            const refY = Math.min(ay, dy);
            const [, tw] = tip.get_preferred_width(-1);
            const [, th] = tip.get_preferred_height(-1);
            const mon = Main.layoutManager.primaryMonitor;
            let tx = Math.round(ax + aw / 2 - tw / 2);
            if (mon)
                tx = Math.max(mon.x + 8, Math.min(tx, mon.x + mon.width - Math.round(tw) - 8));
            tip.set_position(tx, Math.round(refY - th - 10));
            tip.visible = true;
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideTooltip() {
        if (this._tooltipIdleId) {
            GLib.source_remove(this._tooltipIdleId);
            this._tooltipIdleId = 0;
        }
        if (this._tooltip) {
            try { this._tooltip.destroy(); } catch (_e) {}
            this._tooltip = null;
        }
    }

    // ── Posicionamento dinâmico e Intellihide ────────────────────────────
    _layout() {
        this._syncPosition();
        this._scheduleSyncPosition();
    }

    _scheduleSyncPosition() {
        if (this._destroyed || this._syncPosIdleId)
            return;
        this._syncPosIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncPosIdleId = 0;
            if (!this._destroyed)
                this._syncPosition();
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncPosition() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || !this._box)
            return;
        const [, prefW] = this._box.get_preferred_width(-1);
        const [, prefH] = this._box.get_preferred_height(-1);
        const w = Math.round(prefW || this._box.width);
        const h = Math.round(prefH || this._box.height);
        if (w < 1 || h < 1)
            return;
        // Quando a pilha lateral está expandida, mantém a borda esquerda ancorada para a dock abrir só para a direita
        const centeredX = Math.round(mon.x + (mon.width - w) / 2);
        const x = (this._utilExpanded && Number.isFinite(this._utilAnchorX))
            ? Math.max(mon.x + 12, Math.min(this._utilAnchorX, mon.x + mon.width - w - 12))
            : centeredX;
        const shownY = mon.y + mon.height - h - BOTTOM_MARGIN;

        const prev = this._dockRect;
        this._shownY = shownY;
        this._dockRect = {x, y: shownY, w, h};

        if (Math.round(this._box.x) !== x || Math.round(this._box.y) !== shownY)
            this._box.set_position(x, shownY);
        const mainActor = this._mainBlurActor ?? this._box;
        if (mainActor === this._box) {
            this._blur?.layout(x, shownY, w, h);
        } else {
            const ma = mainActor.get_allocation_box();
            if (ma && ma.get_width() >= 1 && ma.get_height() >= 1)
                this._blur?.layout(x + ma.x1, shownY + ma.y1, ma.get_width(), ma.get_height());
        }
        if (this._isSplitWorkspaces() && this._wsIsland?.visible) {
            const wa = this._wsIsland.get_allocation_box();
            if (wa && wa.get_width() >= 1 && wa.get_height() >= 1) {
                if (!this._blurWs)
                    this._blurWs = this._createDockBlur();
                this._blurWs?.layout(x + wa.x1, shownY + wa.y1, wa.get_width(), wa.get_height());
            }
        }
        if (this._isSplitIslands() && this._foldersIsland?.visible) {
            const fa = this._foldersIsland.get_allocation_box();
            if (fa && fa.get_width() >= 1 && fa.get_height() >= 1) {
                if (!this._blurFolders)
                    this._blurFolders = this._createDockBlur();
                this._blurFolders?.layout(x + fa.x1, shownY + fa.y1, fa.get_width(), fa.get_height());
            }
        }
        if (this._isSplitIslands() && this._utilIsland?.visible) {
            const ua = this._utilIsland.get_allocation_box();
            if (ua && ua.get_width() >= 1 && ua.get_height() >= 1) {
                if (!this._blur2)
                    this._blur2 = this._createDockBlur();
                this._blur2?.layout(x + ua.x1, shownY + ua.y1, ua.get_width(), ua.get_height());
            }
        }
        this._syncBlursVisibility();

        // Atualiza faixa e barreira magnética APENAS na região horizontal da dock
        if (!prev || prev.x !== x || prev.w !== w || prev.y !== shownY) {
            this._edge?.set_position(x, mon.y + mon.height - 3);
            this._edge?.set_size(w, 3);
            this._updateBarrier(x, x + w, mon.y + mon.height);
        }
        const reservedH = h + BOTTOM_MARGIN + 8;
        if (this._lastReservedH !== reservedH) {
            this._lastReservedH = reservedH;
            try { Main.overview._overview?._controls?.layout_manager?.layout_changed?.(); } catch (_e) {}
        }
    }

    getReservedHeight() {
        if (this._destroyed || !this._box)
            return 0;
        const h = Math.round(this._box.height || this._box.get_preferred_height(-1)[1] || (this._iconSize() + 26));
        return h + BOTTOM_MARGIN + 8;
    }

    _scheduleHideCheck(delayMs = 150) {
        if (this._hideCheckId)
            GLib.source_remove(this._hideCheckId);
        this._hideCheckId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._hideCheckId = 0;
            if (!this._destroyed)
                this._checkIntellihide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _checkIntellihide() {
        if (Main.layoutManager.primaryMonitor?.inFullscreen) {
            this._setHidden(true);
            return;
        }
        if (!this._settings.get_boolean('dock-intellihide')) {
            this._setHidden(false);
            return;
        }
        if (this._hoverDock || this._popover || this._previewBox || this._dndActive ||
            this._overviewDragging || this._dockInternalDrag || this._dlFlying || this._utilFanPop || Main.overview.visible) {
            this._setHidden(false);
            return;
        }
        const dr = this._dockRect;
        if (!dr)
            return;
        const ws = global.workspace_manager.get_active_workspace();
        const monIdx = Main.layoutManager.primaryIndex;
        const overlaps = ws.list_windows().some(w => {
            if (w.minimized || w.is_skip_taskbar() || !w.showing_on_its_workspace())
                return false;
            if (w.get_monitor() !== monIdx || w.get_window_type() !== Meta.WindowType.NORMAL)
                return false;
            const r = w.get_frame_rect();
            return r.x < dr.x + dr.w && r.x + r.width > dr.x &&
                r.y < dr.y + dr.h + BOTTOM_MARGIN && r.y + r.height > dr.y;
        });
        this._setHidden(overlaps);
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked) {
            if (this._hideCheckId) {
                GLib.source_remove(this._hideCheckId);
                this._hideCheckId = 0;
            }
            this._hideTooltip();
            this._closePreview();
            this._appExpose?.close();
            this._cancelSpringHover();
            this._collapseUtilStack(true);
            this._closePopover();
            if (this._edge) this._edge.visible = false;
            if (this._box) {
                this._box.remove_all_transitions();
                this._box.visible = false;
            }
            this._syncBlursVisibility();
        } else {
            if (this._edge) this._edge.visible = true;
            if (this._box && !this._hidden) {
                this._box.visible = true;
                this._syncPosition();
            }
            this._syncBlursVisibility();
            this._scheduleHideCheck(150);
        }
    }

    _setHidden(hide) {
        if (!hide && (this._locked || Main.sessionMode.isLocked))
            return;
        if (hide === this._hidden || !this._box || this._shownY === undefined)
            return;
        this._hidden = hide;
        this._box.remove_all_transitions();
        this._box.translation_x = 0;
        if (!hide) {
            this._box.visible = true;
            this._syncPosition();
            this._box.translation_y = 14;
            this._box.ease({
                translation_y: 0, opacity: 255, duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._closePreview();
            this._collapseUtilStack(true);
            this._box.ease({
                translation_y: 14, opacity: 0, duration: 160,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => {
                    if (!this._destroyed && this._hidden) {
                        this._box.visible = false;
                        this._box.translation_y = 0;
                    }
                },
            });
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        if (this._syncPosIdleId) {
            GLib.source_remove(this._syncPosIdleId);
            this._syncPosIdleId = 0;
        }
        if (this._reopenFolderIdleId) {
            GLib.source_remove(this._reopenFolderIdleId);
            this._reopenFolderIdleId = 0;
        }
        this._cancelSpringHover();
        this._unityProgress?.destroy();
        this._unityProgress = null;
        this._appExpose?.destroy();
        this._appExpose = null;
        this._appAudio = null;
        clearIsolatedWindows();
        if (this._hideCheckId) {
            GLib.source_remove(this._hideCheckId);
            this._hideCheckId = 0;
        }
        if (this._edgeDwellId) {
            GLib.source_remove(this._edgeDwellId);
            this._edgeDwellId = 0;
        }
        for (const id of [this._dlAnimId, this._dlPollId, this._dlScanId, this._dlFlyStartId, this._geminiPulseId,
            this._stackMetaTimer, this._shelfIdleId, this._utilExpandTimer, this._utilCollapseTimer,
            this._utilScrollResetTimer]) {
            if (id) GLib.source_remove(id);
        }
        this._dlAnimId = this._dlPollId = this._dlScanId = this._dlFlyStartId = this._geminiPulseId = this._stackMetaTimer =
            this._shelfIdleId = this._utilExpandTimer = this._utilCollapseTimer = this._utilScrollResetTimer = 0;
        this._closeUtilFan(true);
        this._unsubGalaxy?.();
        this._unsubGalaxy = null;
        this._unsubShelf?.();
        this._unsubShelf = null;
        this._shelfRef = null;
        if (this._geminiListener) {
            try { this._getGemini?.()?.removeListener(this._geminiListener); } catch (_e) {}
            this._geminiListener = null;
        }
        this._dlMon?.cancel();
        this._dlMon = null;
        this._lanDropMon?.cancel();
        this._lanDropMon = null;
        this._destroyBarrier();
        this._restoreNativeDash();
        this._stopDndGuards();
        this._hideDropFx();
        this._hidePinDropCatcher();
        this._clearPinHover();
        if (this._appPinDragMonitor) {
            try { DND.removeDragMonitor(this._appPinDragMonitor); } catch (_e) {}
            this._appPinDragMonitor = null;
        }
        this._stopWsSweep();
        if (this._arrivedRebuildId) {
            GLib.source_remove(this._arrivedRebuildId);
            this._arrivedRebuildId = 0;
        }
        destroyBackgroundLauncher();
        if (this._box)
            this._box._delegate = null;
        this._hideTooltip();
        this._closePreview();
        this._closePopover();
        for (const src of [...this._trackedSources])
            this._untrackNotifSource(src);
        this._trackedSources.clear();
        try { Main.messageTray?.disconnectObject(this); } catch (_e) {}
        this._trashMon?.cancel();
        this._trashMon = null;
        try { this._dnd?.disconnectObject(this); } catch (_e) {}
        this._dnd = null;
        try { this._appSys?.disconnectObject(this); } catch (_e) {}
        try { this._favs?.disconnectObject(this); } catch (_e) {}
        try { this._tracker?.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_manager.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { global.stage.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        this._blurWs?.destroy();
        this._blurWs = null;
        this._blurFolders?.destroy();
        this._blurFolders = null;
        if (this._foldersSep && !this._foldersSep.get_parent()) {
            try { this._foldersSep.destroy(); } catch (_e) {}
        }
        this._foldersSep = null;
        this._blur?.destroy();
        this._blur = null;
        this._blur2?.destroy();
        this._blur2 = null;
        if (this._mergedWrap && !this._mergedWrap.get_parent()) {
            this._mergedWrap.destroy();
            this._mergedWrap = null;
        }
        if (this._box) {
            try { Main.layoutManager.removeChrome(this._box); } catch (_e) {}
            this._box.destroy();
            this._box = null;
        }
        if (this._edge) {
            this._edge.get_parent()?.remove_child(this._edge);
            this._edge.destroy();
            this._edge = null;
        }
        if (this._trashNotifSource) {
            try { this._trashNotifSource.destroy(); } catch (_e) {}
            this._trashNotifSource = null;
        }
    }
}
