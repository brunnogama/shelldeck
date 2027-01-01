// AppGridEnhancer: centraliza todas as melhorias do App Grid no ShellDeck (substitui
// AlphabeticalAppGrid, app-hider e editdesktopfiles de forma nativa e sem vazamentos):
// 1. Pílulas de nome + ícone simbólico nas miniaturas de Áreas de Trabalho + botão "+".
// 2. Barra de busca em vidro + pílulas de filtro por categoria posicionadas entre as miniaturas e os ícones.
// 3. Grade em ordem alfabética (com opção de pastas primeiro), rótulos em 2 linhas, hover VisionOS.
// 4. Menu de botão direito enriquecido: Abrir na Área X, Ocultar do App Grid (sem deixar buracos),
//    Editar arquivo .desktop (copia automaticamente para ~/.local/share/applications se for do sistema)
//    e Abrir local do .desktop.
// 5. Painéis laterais glass automáticos em monitores Ultrawide (>= 2560px e proporção >= 1.95),
//    medindo o bounding box real dos ícones; ocultos automaticamente em notebooks/16:9.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DashModule from 'resource:///org/gnome/shell/ui/dash.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {RoundedBlur} from './blur.js';
import {destroyActiveUninstaller, openAppUninstaller} from './appUninstaller.js';
import {defaultStackIcon} from './stackIcons.js';
import {suggestIcon, worksetNames, WS_ICONS} from './taskbarApplet.js';

const DEC = new TextDecoder();

const CATEGORIES = [
    {id: 'all',       label: 'Todos'},
    {id: 'recent',    label: 'Recentes'},
    {id: 'favorites', label: 'Favoritos'},
    {id: 'internet',  label: 'Internet', match: ['Network', 'WebBrowser', 'Email', 'InstantMessaging', 'Chat']},
    {id: 'dev',       label: 'Dev',      match: ['Development', 'IDE', 'TerminalEmulator', 'Building', 'Debugger', 'WebDevelopment']},
    {id: 'media',     label: 'Mídia',    match: ['AudioVideo', 'Audio', 'Video', 'Graphics', 'Photography', 'Music', 'Player']},
    {id: 'system',    label: 'Sistema',  match: ['System', 'Settings', 'Utility', 'HardwareSettings', 'Monitor', 'FileManager']},
];

function isUltrawideMonitor(mon) {
    if (!mon || mon.width < 2560 || mon.height <= 0)
        return false;
    return (mon.width / mon.height) >= 1.95;
}

function createDummyAppFavorites() {
    const appFavorites = AppFavorites.getAppFavorites();
    return new Proxy(appFavorites, {
        get(target, prop, receiver) {
            if (prop === 'isFavorite')
                return () => false;
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
}

function readJsonFile(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? JSON.parse(DEC.decode(bytes)) : null;
    } catch (_e) {
        return null;
    }
}

function ensureEditableDesktopFile(app) {
    const appInfo = app?.get_app_info?.();
    const srcPath = appInfo?.get_filename?.();
    if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR))
        return null;
    const userAppsDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
    // Se já está dentro de ~/.local/share/applications e é gravável, edita direto
    if (srcPath.startsWith(userAppsDir + '/'))
        return srcPath;
    try {
        GLib.mkdir_with_parents(userAppsDir, 0o755);
        const destPath = GLib.build_filenamev([userAppsDir, app.get_id?.() || GLib.path_get_basename(srcPath)]);
        if (!GLib.file_test(destPath, GLib.FileTest.EXISTS)) {
            Gio.File.new_for_path(srcPath).copy(
                Gio.File.new_for_path(destPath),
                Gio.FileCopyFlags.NONE,
                null,
                null
            );
        }
        return destPath;
    } catch (_e) {
        return srcPath;
    }
}

function sendAppToDesktop(app) {
    const appInfo = app?.get_app_info?.();
    const srcPath = appInfo?.get_filename?.();
    if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR))
        return {ok: false, reason: 'Arquivo .desktop não encontrado.'};

    const desktopDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP)
        || GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
    try {
        GLib.mkdir_with_parents(desktopDir, 0o755);
        const baseName = app.get_id?.() || GLib.path_get_basename(srcPath);
        const destPath = GLib.build_filenamev([desktopDir, baseName]);
        const srcFile = Gio.File.new_for_path(srcPath);
        const destFile = Gio.File.new_for_path(destPath);
        srcFile.copy(destFile, Gio.FileCopyFlags.OVERWRITE, null, null);
        try {
            destFile.set_attribute_uint32('unix::mode', 0o755, Gio.FileQueryInfoFlags.NONE, null);
        } catch (_e) {}
        try {
            destFile.set_attribute_string('metadata::trusted', 'true', Gio.FileQueryInfoFlags.NONE, null);
        } catch (_e) {}
        return {ok: true, destPath};
    } catch (e) {
        return {ok: false, reason: e.message || 'Falha ao copiar atalho.'};
    }
}

export class AppGridEnhancer {
    constructor(settings, extDir) {
        this._settings = settings;
        this._extDir = extDir;
        this._wsDir = extDir?.get_child('assets')?.get_child('ws') ?? null;
        this._driveSvg = extDir?.get_child('assets')?.get_child('google-drive-symbolic.svg') ?? null;
        this._destroyed = false;
        this._activeCat = 'all';
        this._inAppGrid = false;
        this._dragging = false;
        this._syncId = 0;
        this._redisplayId = 0;

        this._injectionManager = new InjectionManager();
        this._dummyAppFavorites = createDummyAppFavorites();
        this._worksets = worksetNames();
        this._catBar = null;
        this._catBtns = new Map();
        this._wsOverlay = null;
        this._leftPanel = null;
        this._leftBlur = null;
        this._rightPanel = null;
        this._rightBlur = null;
        this._stateAdj = null;
        this._searchEntry = null;
    }

    enable() {
        this._destroyed = false;
        const controls = this._controls();
        this._stateAdj = controls?._stateAdjustment ?? null;
        this._searchEntry = Main.overview.searchEntry ?? controls?._searchEntry ?? null;

        if (this._searchEntry)
            this._searchEntry.add_style_class_name('sd-ag-search');

        this._buildCategoryBar();
        this._buildWsOverlay();
        this._buildUltrawidePanels();
        this._patchAppDisplay();
        this._patchAppMenu();

        if (this._stateAdj)
            this._stateAdj.connectObject('notify::value', () => this._onStateChanged(), this);

        Main.overview.connectObject(
            'showing', () => this._scheduleSync(120),
            'shown', () => this._scheduleSync(80),
            'hiding', () => this._onOverviewHiding(),
            'hidden', () => this._onOverviewHidden(),
            'window-drag-begin', () => this._onDragBegin(),
            'window-drag-end', () => this._onDragEnd(),
            'window-drag-cancelled', () => this._onDragEnd(),
            'item-drag-begin', () => this._onDragBegin(),
            'item-drag-end', () => this._onDragEnd(),
            'item-drag-cancelled', () => this._onDragEnd(),
            this
        );
        if (this._searchEntry?.clutter_text) {
            this._searchEntry.clutter_text.connectObject('text-changed', () => {
                if (this._searchEntry.get_text().trim().length > 0) {
                    if (this._activeCat !== 'all')
                        this._setCategory('all');
                    this._hideAppGridExtras();
                } else if (this._inAppGrid) {
                    this._scheduleSync(60);
                }
            }, this);
        }
        global.workspace_manager.connectObject(
            'workspace-added', () => this._scheduleSync(100),
            'workspace-removed', () => this._scheduleSync(100),
            'active-workspace-changed', () => this._scheduleSync(60),
            this
        );
        Main.layoutManager.connectObject('monitors-changed', () => this._scheduleSync(140), this);
        Shell.AppSystem.get_default().connectObject('installed-changed', () => {
            if (this._settings.get_boolean('appgrid-alphabetical') ||
                this._settings.get_boolean('appgrid-show-favorites'))
                this._scheduleRedisplay(200);
        }, this);

        this._settings.connectObject(
            'changed::taskbar-ws', () => this._scheduleSync(60),
            'changed::appgrid-ws-pills', () => this._scheduleSync(60),
            'changed::appgrid-categories', () => this._scheduleSync(60),
            'changed::appgrid-ultrawide-panels', () => this._scheduleSync(60),
            'changed::appgrid-quick-folders', () => this._scheduleSync(40),
            'changed::appgrid-hidden-apps', () => this._scheduleRedisplay(60),
            'changed::appgrid-alphabetical', () => this._scheduleRedisplay(60),
            'changed::appgrid-show-favorites', () => this._scheduleRedisplay(60),
            'changed::appgrid-folders-first', () => this._scheduleRedisplay(60),
            this
        );

        // Aplica ordenação alfabética e ocultos na inicialização
        this._scheduleRedisplay(250);
    }

    _controls() {
        return Main.overview._overview?._controls ?? Main.overview._overview?.controls ?? null;
    }

    _appDisplay() {
        return this._controls()?._appDisplay ?? null;
    }

    _wsConfig(idx) {
        let all = {};
        try { all = JSON.parse(this._settings.get_string('taskbar-ws') || '{}'); } catch (_e) {}
        const mine = all[idx] ?? {};
        let wmName = '';
        try {
            const pref = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
            const arr = pref.get_strv('workspace-names') ?? [];
            wmName = (arr[idx] || '').trim();
        } catch (_e) {}
        const fallbackName = (this._worksets?.[idx] || '').trim() || wmName;
        const name = (mine.name || '').trim() || fallbackName || `Área ${idx + 1}`;
        const icon = WS_ICONS.includes(mine.icon) ? mine.icon : suggestIcon(mine.name || fallbackName);
        return {name, icon};
    }

    _scheduleRedisplay(delayMs = 80) {
        if (this._destroyed) return;
        if (this._redisplayId) {
            GLib.source_remove(this._redisplayId);
            this._redisplayId = 0;
        }
        this._redisplayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._redisplayId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            const appDisp = this._appDisplay();
            try {
                if (appDisp && !appDisp._pageManager?._updatingPages)
                    appDisp._redisplay();
            } catch (_e) {}
            if (this._inAppGrid)
                this._scheduleSync(80);
            return GLib.SOURCE_REMOVE;
        });
    }

    _scheduleSync(delayMs = 60) {
        if (this._destroyed) return;
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        this._syncId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._syncId = 0;
            if (!this._destroyed)
                this._syncAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _onStateChanged() {
        if (this._destroyed || !this._stateAdj) return;
        const val = this._stateAdj.value;
        const nowGrid = val >= (ControlsState.APP_GRID - 0.12);
        if (nowGrid !== this._inAppGrid) {
            this._inAppGrid = nowGrid;
            if (nowGrid) {
                this._scheduleSync(120);
            } else {
                this._hideAppGridExtras();
                if (this._activeCat !== 'all')
                    this._setCategory('all');
            }
        }
        if (Main.overview.visible && val >= 0.45)
            this._syncWsPills();
        else if (this._wsOverlay)
            this._wsOverlay.visible = false;
    }

    _onDragBegin() {
        this._dragging = true;
        if (this._wsOverlay)
            this._wsOverlay.visible = false;
    }

    _onDragEnd() {
        this._dragging = false;
        if (!this._destroyed && Main.overview.visible)
            this._scheduleSync(80);
    }

    _onOverviewHiding() {
        this._inAppGrid = false;
        this._dragging = false;
        this._hideAppGridExtras();
        if (this._wsOverlay)
            this._wsOverlay.visible = false;
    }

    _onOverviewHidden() {
        this._inAppGrid = false;
        this._dragging = false;
        this._hideAppGridExtras();
        if (this._wsOverlay)
            this._wsOverlay.visible = false;
        if (this._activeCat !== 'all')
            this._setCategory('all');
    }

    _hideAppGridExtras() {
        if (this._catBar) this._catBar.visible = false;
        if (this._leftPanel) this._leftPanel.visible = false;
        if (this._leftBlur?._root) this._leftBlur._root.visible = false;
        if (this._rightPanel) this._rightPanel.visible = false;
        if (this._rightBlur?._root) this._rightBlur._root.visible = false;
    }

    _syncAll() {
        if (this._destroyed || !Main.overview.visible) {
            this._hideAppGridExtras();
            if (this._wsOverlay) this._wsOverlay.visible = false;
            return;
        }
        const val = this._stateAdj?.value ?? 0;
        const searching = Boolean(this._searchEntry?.get_text?.().trim());
        this._inAppGrid = val >= (ControlsState.APP_GRID - 0.12);

        if (val >= 0.45 && !searching)
            this._syncWsPills();
        else if (this._wsOverlay)
            this._wsOverlay.visible = false;

        if (!this._inAppGrid || searching) {
            this._hideAppGridExtras();
            return;
        }

        this._applyGridFilterAndLabels();
        const bounds = this._measureIconGridBounds();
        this._syncCategoryBarPosition(bounds);
        this._syncUltrawidePanels(bounds);
    }

    // Mede o retângulo REAL ocupado pelos ícones visíveis na página atual do App Grid
    // (evita usar a largura inteira de _appDisplay que ocupa 100% da tela em 3440x1440!)
    _measureIconGridBounds() {
        const mon = Main.layoutManager.primaryMonitor;
        const appDisp = this._appDisplay();
        const items = appDisp?._orderedItems ?? [];
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;

        for (const icon of items) {
            if (!icon || !icon.visible || !icon.get_stage()) continue;
            const [ix, iy] = icon.get_transformed_position();
            const [iw, ih] = icon.get_transformed_size();
            if (iw < 16 || ih < 16) continue;
            // Ignora ícones fora da página atual (fora do monitor primário)
            if (mon && (ix + iw < mon.x + 20 || ix > mon.x + mon.width - 20))
                continue;
            if (ix < minX) minX = ix;
            if (ix + iw > maxX) maxX = ix + iw;
            if (iy < minY) minY = iy;
            if (iy + ih > maxY) maxY = iy + ih;
        }

        if (!Number.isFinite(minX) || !Number.isFinite(maxX) || (maxX - minX) < 120) {
            // Fallback seguro caso o grid ainda esteja no meio da animação
            const w = mon?.width ?? 1920;
            const h = mon?.height ?? 1080;
            const mx = mon?.x ?? 0;
            const my = mon?.y ?? 0;
            return {
                left: mx + Math.round(w * 0.24),
                right: mx + Math.round(w * 0.76),
                top: my + Math.round(h * 0.32),
                bottom: my + Math.round(h * 0.85),
                estimated: true,
            };
        }
        return {left: minX, right: maxX, top: minY, bottom: maxY, estimated: false};
    }

    _measureThumbnailsBottom() {
        const tbox = this._controls()?._thumbnailsBox;
        if (!tbox?.visible || !tbox.get_stage())
            return (Main.layoutManager.primaryMonitor?.y ?? 0) + 90;
        const [, ty] = tbox.get_transformed_position();
        const [, th] = tbox.get_transformed_size();
        return ty + th;
    }

    // ---------------- Patch nativo: App Hider + Ordem Alfabética ----------------
    _patchAppDisplay() {
        const appDisp = this._appDisplay();
        if (!appDisp) return;
        const self = this;

        // 1) App Hider sem buracos na grade: filtra os ocultos em _loadApps
        this._injectionManager.overrideMethod(AppDisplay.AppDisplay.prototype, '_loadApps', original => {
            return function (...args) {
                const apps = original.call(this, ...args);
                if (self._destroyed || !Array.isArray(apps))
                    return apps;
                const hidden = new Set(self._settings.get_strv('appgrid-hidden-apps') ?? []);
                if (!hidden.size)
                    return apps;
                return apps.filter(icon => {
                    const id = icon?.app?.get_id?.() ?? icon?.id ?? '';
                    return !id || !hidden.has(id);
                });
            };
        });

        // 2) Ordem Alfabética automática (substitui AlphabeticalAppGrid)
        this._injectionManager.overrideMethod(AppDisplay.AppDisplay.prototype, '_compareItems', original => {
            return function (a, b) {
                if (self._destroyed || !self._settings.get_boolean('appgrid-alphabetical'))
                    return original.call(this, a, b);
                const foldersFirst = self._settings.get_boolean('appgrid-folders-first');
                const aIsFolder = a instanceof AppDisplay.FolderIcon;
                const bIsFolder = b instanceof AppDisplay.FolderIcon;
                if (foldersFirst && aIsFolder !== bIsFolder)
                    return aIsFolder ? -1 : 1;
                const na = (a?.name ?? a?.app?.get_name?.() ?? '').trim();
                const nb = (b?.name ?? b?.app?.get_name?.() ?? '').trim();
                return na.localeCompare(nb, 'pt-BR', {sensitivity: 'base'});
            };
        });

        // 3) Override de FolderView._redisplay: mantém favoritos visíveis dentro das pastas
        this._injectionManager.overrideMethod(AppDisplay.FolderView.prototype, '_redisplay', original => {
            return function (...args) {
                if (!self._destroyed && self._settings.get_boolean('appgrid-show-favorites'))
                    this._appFavorites = self._dummyAppFavorites;
                else
                    this._appFavorites = AppFavorites.getAppFavorites();
                return original.call(this, ...args);
            };
        });

        // 4) Override de AppDisplay._redisplay: favoritos na grade + ordem alfabética
        this._injectionManager.overrideMethod(AppDisplay.AppDisplay.prototype, '_redisplay', original => {
            return function (...args) {
                const showFavs = !self._destroyed && self._settings.get_boolean('appgrid-show-favorites');
                this._appFavorites = showFavs ? self._dummyAppFavorites : AppFavorites.getAppFavorites();

                if (self._destroyed || !self._settings.get_boolean('appgrid-alphabetical')) {
                    original.call(this, ...args);
                } else {
                    try {
                        this._folderIcons?.forEach(icon => icon.view?._redisplay?.());
                    } catch (_e) {}

                    const currentApps = (this._orderedItems ?? []).slice();
                    const currentIds = new Set(currentApps.map(ic => ic.id));
                    const newApps = this._loadApps().sort(this._compareItems.bind(this));
                    const newIds = new Set(newApps.map(ic => ic.id));

                    for (const icon of currentApps) {
                        if (!newIds.has(icon.id)) {
                            this._removeItem(icon);
                            icon.destroy();
                        }
                    }

                    const itemsPerPage = this._grid?.itemsPerPage || 24;
                    newApps.forEach((icon, i) => {
                        const page = Math.floor(i / itemsPerPage);
                        const position = i % itemsPerPage;
                        if (!currentIds.has(icon.id))
                            this._addItem(icon, page, position);
                        else
                            this._moveItem(icon, page, position);
                    });

                    this._orderedItems = newApps;
                    this.emit('view-loaded');
                }

                // Atualiza miniaturas 2x2 das pastas para refletir apps favoritos dentro delas
                if (showFavs && this._folderIcons) {
                    for (const folderIcon of this._folderIcons) {
                        try { folderIcon?.icon?.update?.(); } catch (_e) {}
                    }
                }
            };
        });

        // 5) Evita duplicar favorito ao arrastar da grade para o Dash e permite desfixar ao soltar do Dash na grade
        this._injectionManager.overrideMethod(DashModule.Dash, 'getAppFromSource', original => {
            return function (source) {
                if (!self._destroyed && self._settings.get_boolean('appgrid-show-favorites')) {
                    if (source instanceof DashModule.DashIcon)
                        return source.app;
                    if (source instanceof AppDisplay.AppIcon) {
                        const realFavs = AppFavorites.getAppFavorites();
                        if (realFavs.isFavorite(source.app.get_id()))
                            return null;
                        return source.app;
                    }
                }
                return original.call(this, source);
            };
        });
        this._injectionManager.overrideMethod(appDisp, 'acceptDrop', original => {
            return function (source, ...rest) {
                if (!self._destroyed && self._settings.get_boolean('appgrid-show-favorites') &&
                    source instanceof DashModule.DashIcon) {
                    const realFavs = AppFavorites.getAppFavorites();
                    if (realFavs.isFavorite(source.id))
                        realFavs.removeFavorite(source.id);
                    return DND.DragDropResult.SUCCESS;
                }
                return original.call(this, source, ...rest);
            };
        });
    }

    // ---------------- Patch nativo: Menu botão direito (Abrir na Área, Ocultar, Editar .desktop) ----------------
    _patchAppMenu() {
        const self = this;
        this._injectionManager.overrideMethod(AppMenu.prototype, 'open', original => {
            return function (...args) {
                if (!self._destroyed && this._app) {
                    try {
                        self._injectAppMenuItems(this, this._app);
                    } catch (_e) {}
                }
                return original.call(this, ...args);
            };
        });
    }

    _injectAppMenuItems(menu, app) {
        // Limpa itens anteriores desta instância caso o AppMenu seja reaproveitado para outro app
        if (menu._sdMenuItems) {
            for (const it of menu._sdMenuItems) {
                try { it.destroy(); } catch (_e) {}
            }
        }
        menu._sdMenuItems = [];
        menu._sdMenuPatchedForApp = app;

        const addTracked = item => {
            menu.addMenuItem(item);
            menu._sdMenuItems.push(item);
            return item;
        };

        const appId = app.get_id?.() ?? '';
        addTracked(new PopupMenu.PopupSeparatorMenuItem());

        // 1) Abrir na área de trabalho X
        const wm = global.workspace_manager;
        const n = wm.get_n_workspaces();
        const wsSub = addTracked(new PopupMenu.PopupSubMenuMenuItem('Abrir na área de trabalho'));
        for (let i = 0; i < n; i++) {
            const cfg = this._wsConfig(i);
            const mi = new PopupMenu.PopupMenuItem(`${i + 1} · ${cfg.name}`);
            const idx = i;
            mi.connect('activate', () => {
                const ws = wm.get_workspace_by_index(idx);
                ws?.activate(global.get_current_time());
                Main.overview.hide();
                try { app.open_new_window(idx); } catch (_e) { app.activate(); }
            });
            wsSub.menu.addMenuItem(mi);
        }

        // 2) Editar arquivo .desktop (substitui editdesktopfiles)
        if (this._settings.get_boolean('appgrid-edit-desktop') && app.get_app_info?.()?.get_filename?.()) {
            const editItem = addTracked(new PopupMenu.PopupMenuItem('Editar arquivo .desktop'));
            editItem.connect('activate', () => {
                Main.overview.hide();
                const target = ensureEditableDesktopFile(app);
                if (target) {
                    try {
                        Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(target).get_uri(), null);
                    } catch (_e) {
                        try { Gio.Subprocess.new(['xdg-open', target], Gio.SubprocessFlags.NONE); } catch (_e2) {}
                    }
                }
            });
        }

        // 3) Enviar para o Desktop (incorpora add-to-desktop@tommimon.github.com)
        if (this._settings.get_boolean('appgrid-add-to-desktop') && app.get_app_info?.()?.get_filename?.()) {
            const deskItem = addTracked(new PopupMenu.PopupMenuItem('Enviar para o Desktop'));
            deskItem.connect('activate', () => {
                const res = sendAppToDesktop(app);
                if (res.ok)
                    Main.notify('Área de Trabalho', `Atalho de "${app.get_name()}" enviado para o Desktop.`);
                else
                    Main.notify('Área de Trabalho', res.reason);
            });
        }

        // 4) Ocultar do App Grid (substitui app-hider)
        if (appId) {
            const hideItem = addTracked(new PopupMenu.PopupMenuItem('Ocultar do App Grid'));
            hideItem.connect('activate', () => {
                const cur = this._settings.get_strv('appgrid-hidden-apps') ?? [];
                if (!cur.includes(appId)) {
                    this._settings.set_strv('appgrid-hidden-apps', [...cur, appId]);
                    Main.notify('App Grid', `${app.get_name()} ocultado. Reexiba em Overview & Workspaces.`);
                }
            });
        }

        // 5) Desinstalar (incorpora shell-easy-uninstaller@lsantiagoba)
        if (this._settings.get_boolean('appgrid-easy-uninstaller') && app.get_app_info?.()?.get_filename?.()) {
            addTracked(new PopupMenu.PopupSeparatorMenuItem());
            const uninstItem = addTracked(new PopupMenu.PopupMenuItem('Desinstalar…'));
            uninstItem.add_style_class_name('sd-ag-menu-danger');
            uninstItem.connect('activate', () => {
                Main.overview.hide();
                openAppUninstaller(app, () => this._scheduleRedisplay(200));
            });
        }
    }

    // ---------------- 1. Pílulas nas miniaturas de Workspaces ----------------
    _buildWsOverlay() {
        this._wsOverlay = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            visible: false,
        });
        Main.layoutManager.overviewGroup.add_child(this._wsOverlay);
    }

    _syncWsPills() {
        if (!this._wsOverlay || this._dragging || !this._settings.get_boolean('appgrid-ws-pills')) {
            if (this._wsOverlay) this._wsOverlay.visible = false;
            return;
        }
        const tbox = this._controls()?._thumbnailsBox;
        const thumbs = (tbox?._thumbnails?.length ? tbox._thumbnails : tbox?.get_children?.()) ?? [];
        if (!tbox?.visible || !thumbs.length) {
            this._wsOverlay.visible = false;
            return;
        }

        this._wsOverlay.destroy_all_children();
        const activeIdx = global.workspace_manager.get_active_workspace_index();
        let lastRight = 0;
        let lastCenterY = 0;
        let anyPlaced = false;
        let wsCounter = 0;

        for (const th of thumbs) {
            if (!th?.get_stage() || !th.visible) continue;
            const [tx, ty] = th.get_transformed_position();
            const [tw, thH] = th.get_transformed_size();
            if (tw < 60 || thH < 30) continue;

            const idx = Number.isInteger(th.metaWorkspace?.index?.()) ? th.metaWorkspace.index() : wsCounter;
            wsCounter++;
            const cfg = this._wsConfig(idx);
            const isActive = idx === activeIdx;

            // Não-reativo para não interceptar clique/arraste de janelas nas miniaturas
            const pill = new St.Bin({
                style_class: `sd-ag-ws-pill${isActive ? ' sd-ag-ws-pill-active' : ''}`,
                can_focus: false,
                reactive: false,
            });
            const row = new St.BoxLayout({style_class: 'sd-ag-ws-pill-row'});
            if (cfg.icon !== 'numero' && this._wsDir) {
                const f = this._wsDir.get_child(`ws-${cfg.icon}-symbolic.svg`);
                if (f.query_exists(null))
                    row.add_child(new St.Icon({gicon: new Gio.FileIcon({file: f}), icon_size: 12}));
            }
            row.add_child(new St.Label({text: cfg.name, y_align: Clutter.ActorAlign.CENTER}));
            pill.set_child(row);

            this._wsOverlay.add_child(pill);
            // Posiciona no canto superior esquerdo interno da miniatura (nunca colide com a barra de categorias!)
            pill.set_position(Math.round(tx + 10), Math.round(ty + 10));

            lastRight = Math.max(lastRight, tx + tw);
            lastCenterY = ty + thH / 2;
            anyPlaced = true;
        }

        if (anyPlaced) {
            const addBtn = new St.Button({
                style_class: 'button sd-ag-ws-add',
                can_focus: true,
                reactive: true,
                accessible_name: 'Nova área de trabalho',
                child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 14}),
            });
            addBtn.connect('clicked', () => {
                global.workspace_manager.append_new_workspace(false, global.get_current_time());
                this._scheduleSync(140);
            });
            this._wsOverlay.add_child(addBtn);
            addBtn.set_position(Math.round(lastRight + 12), Math.round(lastCenterY - 15));
            this._wsOverlay.visible = true;
        } else {
            this._wsOverlay.visible = false;
        }
    }

    // ---------------- 2. Barra de Categorias (centralizada entre miniaturas e 1ª linha de ícones) ----------------
    _buildCategoryBar() {
        this._catBar = new St.BoxLayout({
            style_class: 'sd-ag-cat-bar',
            reactive: true,
            visible: false,
        });
        for (const cat of CATEGORIES) {
            const btn = new St.Button({
                label: cat.label,
                style_class: `button sd-ag-cat-btn${cat.id === this._activeCat ? ' sd-ag-cat-btn-on' : ''}`,
                can_focus: true,
            });
            btn.connect('clicked', () => this._setCategory(cat.id));
            this._catBtns.set(cat.id, btn);
            this._catBar.add_child(btn);
        }
        Main.layoutManager.overviewGroup.add_child(this._catBar);
    }

    _setCategory(catId) {
        this._activeCat = catId;
        for (const [id, btn] of this._catBtns) {
            if (id === catId) btn.add_style_class_name('sd-ag-cat-btn-on');
            else btn.remove_style_class_name('sd-ag-cat-btn-on');
        }
        this._applyGridFilterAndLabels();
    }

    _syncCategoryBarPosition(_bounds) {
        if (!this._catBar || !this._settings.get_boolean('appgrid-categories')) {
            if (this._catBar) this._catBar.visible = false;
            return;
        }
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) {
            this._catBar.visible = false;
            return;
        }
        const compact = !isUltrawideMonitor(mon);
        if (compact) this._catBar.add_style_class_name('sd-ag-cat-bar-compact');
        else this._catBar.remove_style_class_name('sd-ag-cat-bar-compact');

        this._catBar.visible = true;
        const [, bw] = this._catBar.get_preferred_width(-1);
        const [, bh] = this._catBar.get_preferred_height(-1);

        // Posiciona na parte inferior do App Grid, logo acima da Dock / indicadores de página
        const dockH = global._shelldeck?.dock?.getReservedHeight?.() || 82;
        const topY = Math.round(mon.y + mon.height - dockH - bh - 34);
        const x = Math.round(mon.x + (mon.width - bw) / 2);
        this._catBar.set_position(x, Math.max(mon.y + 80, topY));
    }

    // ---------------- 3. Rótulos 2 linhas + Filtro de Categoria ----------------
    _applyGridFilterAndLabels() {
        const appDisp = this._appDisplay();
        const items = appDisp?._orderedItems;
        if (!Array.isArray(items))
            return;

        const favMap = AppFavorites.getAppFavorites().getFavoriteMap?.() ?? {};
        const favIds = new Set(Object.keys(favMap));
        const usage = Shell.AppUsage.get_default();
        const recentIds = new Set(
            (usage?.get_most_used?.() ?? []).slice(0, 14).map(a => a.get_id())
        );
        const catDef = CATEGORIES.find(c => c.id === this._activeCat) ?? CATEGORIES[0];

        for (const icon of items) {
            if (!icon || !icon.get_stage()) continue;
            const lbl = icon.icon?.label;
            if (lbl?.clutter_text) {
                lbl.clutter_text.single_line_mode = false;
                lbl.clutter_text.line_wrap = true;
                lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                lbl.clutter_text.line_alignment = Pango.Alignment.CENTER;
            }

            const app = icon.app;
            const appId = app?.get_id?.() ?? '';
            if (this._activeCat === 'all' || !app) {
                icon.visible = true;
                continue;
            }
            if (this._activeCat === 'recent') {
                icon.visible = recentIds.has(appId);
                continue;
            }
            if (this._activeCat === 'favorites') {
                icon.visible = favIds.has(appId);
                continue;
            }
            const cats = (app.get_app_info?.()?.get_categories?.() ?? '').split(';');
            icon.visible = (catDef.match ?? []).some(k => cats.includes(k));
        }
    }

    // ---------------- 4. Painéis Laterais Ultrawide (cartões independentes; auto-ocultos em notebooks) ----------------
    _buildUltrawidePanels() {
        const makeColumn = () => {
            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-ag-side-col',
                reactive: true,
                visible: false,
            });
            Main.layoutManager.overviewGroup.add_child(box);
            return box;
        };

        this._leftPanel = makeColumn();
        this._leftBlur = null;
        this._rightPanel = makeColumn();
        this._rightBlur = null;
    }

    _syncUltrawidePanels(bounds) {
        const mon = Main.layoutManager.primaryMonitor;
        const enabled = this._settings.get_boolean('appgrid-ultrawide-panels');
        if (!enabled || !isUltrawideMonitor(mon) || !this._leftPanel || !this._rightPanel) {
            if (this._leftPanel) this._leftPanel.visible = false;
            if (this._rightPanel) this._rightPanel.visible = false;
            return;
        }

        const leftSpace = bounds.left - mon.x - 64;
        const rightSpace = (mon.x + mon.width) - bounds.right - 64;
        const panelW = Math.min(310, Math.min(leftSpace, rightSpace));
        if (panelW < 210) {
            this._leftPanel.visible = false;
            this._rightPanel.visible = false;
            return;
        }

        this._populateLeftPanel();
        this._populateRightPanel();

        const lx = Math.round(mon.x + Math.max(28, (bounds.left - mon.x - panelW) / 2));
        const rx = Math.round(bounds.right + Math.max(28, ((mon.x + mon.width) - bounds.right - panelW) / 2));
        const topY = Math.round(Math.max(this._measureThumbnailsBottom() + 24, bounds.top));

        this._leftPanel.set_width(panelW);
        this._leftPanel.set_position(lx, topY);
        this._leftPanel.visible = true;

        this._rightPanel.set_width(panelW);
        this._rightPanel.set_position(rx, topY);
        this._rightPanel.visible = true;
    }

    _makeSideCard(titleText) {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-ag-side-panel',
            x_expand: true,
        });
        card.add_child(new St.Label({text: titleText, style_class: 'sd-ag-sec-lbl'}));
        return card;
    }

    _defaultQuickFolders() {
        const home = GLib.get_home_dir();
        const raw = [
            GLib.build_filenamev([home, 'Google Drive']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.build_filenamev([home, 'Downloads']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOCUMENTS) || GLib.build_filenamev([home, 'Documentos']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.build_filenamev([home, 'Imagens']),
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_VIDEOS) || GLib.build_filenamev([home, 'Vídeos']),
            GLib.build_filenamev([home, 'Projetos']),
        ];
        return raw.filter((p, i, arr) => p && arr.indexOf(p) === i && GLib.file_test(p, GLib.FileTest.IS_DIR));
    }

    _getQuickFolders() {
        const saved = this._settings.get_strv('appgrid-quick-folders') ?? [];
        const list = saved.length ? saved : this._defaultQuickFolders();
        return list.filter(p => p && GLib.file_test(p, GLib.FileTest.IS_DIR));
    }

    _pickQuickFolder() {
        try {
            const token = `sd_ag_folder_${GLib.get_monotonic_time()}`;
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
                        if (!path || !GLib.file_test(path, GLib.FileTest.IS_DIR)) return;
                        const cur = this._getQuickFolders();
                        if (!cur.includes(path))
                            this._settings.set_strv('appgrid-quick-folders', [...cur, path]);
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
                new GLib.Variant('(ssa{sv})', ['', 'Adicionar pasta ao Acesso Rápido', opts]),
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

    _populateLeftPanel() {
        this._leftPanel.destroy_all_children();

        const foldersCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-ag-side-panel',
            x_expand: true,
        });

        const hdr = new St.BoxLayout({x_expand: true, style: 'spacing: 6px; padding-bottom: 2px;'});
        hdr.add_child(new St.Label({
            text: 'PASTAS RÁPIDAS',
            style_class: 'sd-ag-sec-lbl',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const addBtn = new St.Button({
            style_class: 'button sd-card-ico-btn',
            can_focus: true,
            accessible_name: 'Adicionar pasta',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 14}),
        });
        addBtn.connect('clicked', () => {
            Main.overview.hide();
            this._pickQuickFolder();
        });
        hdr.add_child(addBtn);
        foldersCard.add_child(hdr);

        const folders = this._getQuickFolders();
        for (const path of folders) {
            const name = GLib.path_get_basename(path) || path;
            const isDrive = /^(google drive|gdrive)$/i.test(name);
            const ico = (isDrive && this._driveSvg && this._driveSvg.query_exists(null))
                ? new St.Icon({gicon: new Gio.FileIcon({file: this._driveSvg}), icon_size: 16})
                : new St.Icon({icon_name: defaultStackIcon(path), icon_size: 16});

            const itemWrap = new St.BoxLayout({style: 'spacing: 4px;', x_expand: true});
            const row = new St.BoxLayout({style_class: 'sd-ag-item-row', x_expand: true});
            row.add_child(ico);
            const lbl = new St.Label({text: name, y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(lbl);

            const openBtn = new St.Button({
                style_class: 'button sd-ag-item-btn',
                can_focus: true,
                x_expand: true,
                child: row,
            });
            openBtn.connect('clicked', () => {
                Main.overview.hide();
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(path).get_uri(), null); } catch (_e) {}
            });

            const rmBtn = new St.Button({
                style_class: 'button sd-ag-item-rm',
                can_focus: true,
                accessible_name: `Remover ${name}`,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            rmBtn.connect('clicked', () => {
                const next = this._getQuickFolders().filter(p => p !== path);
                this._settings.set_strv('appgrid-quick-folders', next);
            });

            itemWrap.add_child(openBtn);
            itemWrap.add_child(rmBtn);
            foldersCard.add_child(itemWrap);
        }

        this._leftPanel.add_child(foldersCard);
    }

    _populateRightPanel() {
        this._rightPanel.destroy_all_children();

        // Cartão 1: Agenda (separado)
        const agendaCard = this._makeSideCard('PRÓXIMOS COMPROMISSOS');
        const events = (global._shelldeck?.getAgendaEvents?.() ?? []).slice(0, 3);
        if (!events.length) {
            agendaCard.add_child(new St.Label({
                text: 'Agenda livre por enquanto',
                style_class: 'sd-ag-muted',
            }));
        } else {
            for (const ev of events) {
                const item = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'sd-ag-info-card', x_expand: true});
                const t = new St.Label({text: ev.summary || ev.title || 'Evento', style_class: 'sd-ag-info-title'});
                t.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                item.add_child(t);
                const when = ev.when || ev.timeLabel || '';
                if (when)
                    item.add_child(new St.Label({text: when, style_class: 'sd-ag-muted'}));
                agendaCard.add_child(item);
            }
        }
        this._rightPanel.add_child(agendaCard);

        // Cartão 2: Google Drive (separado e clicável para abrir a pasta)
        const gdStatus = readJsonFile(GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'gdrive', 'status.json']));
        if (gdStatus) {
            const driveCard = this._makeSideCard('GOOGLE DRIVE');
            const keptN = (gdStatus.kept ?? []).length;
            const onN = (gdStatus.online_only ?? []).length;
            const stateTxt = gdStatus.state === 'syncing'
                ? 'Sincronizando…'
                : (gdStatus.state === 'idle' ? `Sincronizado · ${keptN} offline, ${onN} nuvem` : (gdStatus.message || gdStatus.state));
            const row = new St.BoxLayout({style_class: 'sd-ag-item-row', x_expand: true});
            const ico = (this._driveSvg && this._driveSvg.query_exists(null))
                ? new St.Icon({gicon: new Gio.FileIcon({file: this._driveSvg}), icon_size: 16})
                : new St.Icon({icon_name: 'folder-remote-symbolic', icon_size: 16});
            row.add_child(ico);
            const lbl = new St.Label({text: stateTxt, style_class: 'sd-ag-muted', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(lbl);
            const driveBtn = new St.Button({style_class: 'button sd-ag-item-btn', can_focus: true, x_expand: true, child: row});
            driveBtn.connect('clicked', () => {
                Main.overview.hide();
                const folder = gdStatus.folder || GLib.build_filenamev([GLib.get_home_dir(), 'Google Drive']);
                try { Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(folder).get_uri(), null); } catch (_e) {}
            });
            driveCard.add_child(driveBtn);
            this._rightPanel.add_child(driveCard);
        }

        // Cartão 3: Ecossistema Mobile (mostra celular, fones e relógio conectados via BT/ADB/HA)
        const gHub = global._shelldeck?.galaxy;
        const gal = gHub?.state;
        const galLines = [];
        if (gal?.s26 && (gal.s26.connected || gal.s26.battery !== null)) {
            const gicon = gHub?._resolveDeviceIcon?.('s26') ?? Gio.ThemedIcon.new('phone-symbolic');
            const bat = gal.s26.battery !== null ? `${gal.s26.battery}%` : '--%';
            galLines.push([gicon, `${gal.s26.name || 'Smartphone'} · ${bat}`]);
        }
        if (gal?.buds) {
            const budsBat = gal.buds.batteryL !== null && gal.buds.batteryR !== null
                ? Math.min(gal.buds.batteryL, gal.buds.batteryR)
                : gal.buds.battery;
            if (gal.buds.connected || budsBat !== null) {
                const gicon = gHub?._resolveDeviceIcon?.('buds') ?? Gio.ThemedIcon.new('audio-headphones-symbolic');
                const bat = budsBat !== null ? `${budsBat}%` : '--%';
                galLines.push([gicon, `${gal.buds.name || 'Buds'} · ${bat}`]);
            }
        }
        if (gal?.watch && (gal.watch.connected || gal.watch.haConnected || gal.watch.battery !== null)) {
            const gicon = gHub?._resolveDeviceIcon?.('watch') ?? Gio.ThemedIcon.new('alarm-symbolic');
            const bat = gal.watch.battery !== null ? `${gal.watch.battery}%` : '--%';
            galLines.push([gicon, `${gal.watch.name || 'Watch'} · ${bat}`]);
        }

        if (galLines.length) {
            const cardTitle = (gHub?.getEcosystemTitle?.() || 'Ecossistema Mobile').toUpperCase();
            const galCard = this._makeSideCard(cardTitle);
            for (const [gicon, txt] of galLines) {
                const row = new St.BoxLayout({style_class: 'sd-ag-item-row sd-ag-info-card', x_expand: true});
                row.add_child(new St.Icon({gicon, icon_size: 15, style: 'color: #64d2ff;'}));
                const lbl = new St.Label({text: txt, style_class: 'sd-ag-muted', y_align: Clutter.ActorAlign.CENTER, x_expand: true});
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                galCard.add_child(row);
            }
            this._rightPanel.add_child(galCard);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        if (this._redisplayId) {
            GLib.source_remove(this._redisplayId);
            this._redisplayId = 0;
        }
        try { this._injectionManager.clear(); } catch (_e) {}
        try { this._searchEntry?.remove_style_class_name('sd-ag-search'); } catch (_e) {}
        try { this._searchEntry?.clutter_text?.disconnectObject(this); } catch (_e) {}
        try { this._stateAdj?.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { Shell.AppSystem.get_default().disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}

        try {
            const appDisp = this._appDisplay();
            if (appDisp) {
                const realFavs = AppFavorites.getAppFavorites();
                appDisp._appFavorites = realFavs;
                for (const fi of appDisp._folderIcons ?? []) {
                    if (fi?.view)
                        fi.view._appFavorites = realFavs;
                }
                for (const icon of appDisp._orderedItems ?? [])
                    if (icon) icon.visible = true;
                appDisp._redisplay?.();
            }
        } catch (_e) {}

        for (const b of [this._leftBlur, this._rightBlur]) {
            try { b?.destroy(); } catch (_e) {}
        }
        this._leftBlur = this._rightBlur = null;

        for (const w of [this._catBar, this._wsOverlay, this._leftPanel, this._rightPanel]) {
            try { w?.destroy(); } catch (_e) {}
        }
        destroyActiveUninstaller();
        this._catBar = this._wsOverlay = this._leftPanel = this._rightPanel = null;
        this._catBtns.clear();
    }
}
