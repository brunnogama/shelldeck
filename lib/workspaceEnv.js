// Ambiente por Workspace & Overview (substitui Customised Workspaces e GNOME UI Improvements no ShellDeck):
// 1. Papel de parede próprio por área de trabalho (com fallback automático para o wallpaper padrão do GNOME).
// 2. Miniaturas e cartões de workspace no Overview/App Grid com bordas arredondadas nativas do Mutter
//    (Meta.BackgroundContent.rounded_clip_radius), papel de parede individual e janelas abertas ao vivo.
// 3. Ajustes do Overview: escala das miniaturas (100%–500%), sempre mostrar miniaturas, fundo nas miniaturas,
//    ocultar barra de pesquisa até digitar e exibir Picture-in-Picture do Firefox no Overview.
// 4. Foco Suave de Janela (Dim Inactive Windows): escurece levemente janelas inativas em segundo plano.
import Clutter from 'gi://Clutter';
import GDesktopEnums from 'gi://GDesktopEnums';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import Shell from 'gi://Shell';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import {Workspace, WorkspaceBackground} from 'resource:///org/gnome/shell/ui/workspace.js';
import {MAX_THUMBNAIL_SCALE, ThumbnailsBox, WorkspaceThumbnail} from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {SecondaryMonitorDisplay} from 'resource:///org/gnome/shell/ui/workspacesView.js';

import {FocusGlowController} from './focusCinema.js';
import {coglTextureAsync} from './imageUtil.js';
import {getActiveWorkspaceIndex, getWorkspaceProfile} from './profilesStore.js';

const EFFECT_NAME = 'sd-dim-inactive';
const DESAT_EFFECT_NAME = 'sd-dim-desat';
// Raio em coordenadas do monitor: ~36px no Overview (~22px visíveis) e ~76px no App Grid (~18px visíveis)
const OVERVIEW_CORNER_RADIUS = 36;
const APP_GRID_CORNER_RADIUS = 76;

const THUMB_SCALE_MAP = {
    '100%': 0.05,
    '200%': 0.10,
    '300%': 0.15,
    '400%': 0.20,
    '500%': 0.25,
};

// Títulos localizados das janelas Picture-in-Picture do Firefox (inclui pt-BR, en, es, etc.)
const FIREFOX_PIP_TITLES = new Set([
    'Aslaɣ n uvidyu', 'Beeld-in-Beeld', 'Bideoa beste leiho batean', 'Bilde-i-bilde',
    'Bild-i-bild', 'Bild-im-Bild', 'Bildo en bildo', 'Billede-i-billede',
    'Dealbh am broinn deilbh', 'Gambar-dalam-Gambar', 'Görüntü içinde görüntü', 'Hình trong hình',
    'Imachen sobre imachen', 'Imagine-in-imagine', 'Imagine în imagine', 'Imatge sobre imatge',
    'Imaxe en imaxe', 'Imaxe sobre imaxe', 'Immàgine-subra-immàgine', 'Incrustation vidéo',
    'Kép a képben', 'Kuva kuvassa', 'Llun mewn Llun', 'Maletg-en-maletg',
    'Mmàggini-nnâ-Mmàggini', 'Mynd-í-mynd', 'Obraz v obraze', 'Obraz w\u00a0obrazie',
    'Obraz w obrazie', 'Ôbroz w ôbrazie', 'Pictiúr i bPictiúr', 'Picture-in-picture',
    'Picture-in-Picture', 'Pictur-in-Pictur', 'Pilt-pildis', "Sa ni'io' Riña sa ni'io'",
    'Şəkildə-Şəkil', 'Skeudenn-ouzh-skeudenn', 'Slika u slici', 'Slika-u-slici',
    'Slika v sliki', '화면 속 화면', 'Vaizdas-vaizde', "Vatzib'al",
    'Vídeo em janela flutuante', 'Vidèo incrustada', 'Wobraz-we-wobrazu', 'Εικόνα εντός εικόνας',
    'Выява ў выяве', 'Зображення в зображенні', 'Картина в картината', 'Картинка в картинке',
    'Расм-дар-расм', 'Слика у слици', 'Суреттегі сурет', 'ეკრანი-ეკრანში',
    'Նկար նկարում', 'Նկար֊նկարում', 'תמונה בתוך תמונה', 'تصویر در تصویر',
    'تصویر میں تصویر', 'تصویر وِچ تصویر', 'ڤديو معترِض', 'وێنە-لەناو-وێنە',
    'पिक्चर-इन-पिक्चर', 'सावगारि-गेजेरौ-सावगारि', 'ছবির মধ্যে ছবি', 'ছবিৰ-ওপৰত-ছবি',
    'ਤਸਵੀਰ-ਚ-ਤਸਵੀਰ', 'රූපයෙන් රූපයට', 'ภาพที่เล่นควบคู่', 'ᱪᱤᱛᱟᱹᱨᱼᱵᱷᱤᱛᱨᱤᱼᱪᱤᱛᱟᱹᱨ',
    'ピクチャーインピクチャー', '子母畫面', '画中画',
]);

function isFirefoxPipWindow(metaWin) {
    if (!metaWin) return false;
    const title = metaWin.title || metaWin.get_title?.() || '';
    if (!title || !FIREFOX_PIP_TITLES.has(title))
        return false;
    const wmClass = (metaWin.get_wm_class?.() || metaWin.get_gtk_application_id?.() || '').toLowerCase();
    return wmClass.includes('firefox');
}

function normalizeFileUri(raw) {
    const s = (raw || '').trim();
    if (!s) return '';
    if (s.startsWith('file://')) return s;
    const expanded = s.startsWith('~/')
        ? GLib.build_filenamev([GLib.get_home_dir(), s.slice(2)])
        : s;
    return Gio.File.new_for_path(expanded).get_uri();
}

function uriToExistingPath(uri) {
    if (!uri) return '';
    try {
        const f = uri.startsWith('file://') ? Gio.File.new_for_uri(uri) : Gio.File.new_for_path(uri);
        const p = f.get_path();
        return p && GLib.file_test(p, GLib.FileTest.IS_REGULAR) ? p : '';
    } catch (_e) {
        return '';
    }
}

function getFileMtime(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        return info?.get_modification_date_time?.()?.to_unix?.() ?? 0;
    } catch (_e) {
        return 0;
    }
}

function makeClipRect(x, y, width, height) {
    const rect = new Graphene.Rect();
    rect.origin.x = x;
    rect.origin.y = y;
    rect.size.width = width;
    rect.size.height = height;
    return rect;
}

export class WorkspaceEnvController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._bgSettings = null;
        this._ifaceSettings = null;
        this._defaultLight = '';
        this._defaultDark = '';
        this._lastApplied = '';
        this._applying = false;
        this._dimSyncId = 0;
        this._dimKeybound = false;
        this._focusDimOverride = false;
        this._focusDimOwners = new Set();
        this._locked = false;
        this._monVeils = new Map();
        this._focusGlow = null;
        this._inOverview = false;
        this._thumbs = new Set();
        this._wsCards = new Set();
        this._secondaryDisplays = new Set();
        this._searchOwner = {};
        this._layoutOwner = {};
        this._appGridModeKey = null;
        this._origUpdateWorkArea = null;
        this._wrappedUpdateWorkArea = null;
        this._origComputeWsBox = null;
        this._wrappedComputeWsBox = null;
        this._origGetAppBox = null;
        this._wrappedGetAppBox = null;
        this._origThumbInit = null;
        this._wrappedThumbInit = null;
        this._origThumbDestroy = null;
        this._wrappedThumbDestroy = null;
        this._origThumbPorthole = null;
        this._wrappedThumbPorthole = null;
        this._origThumbIsOverview = null;
        this._wrappedThumbIsOverview = null;
        this._origThumbShouldShow = null;
        this._wrappedThumbShouldShow = null;
        this._origSecInit = null;
        this._wrappedSecInit = null;
        this._origWsInit = null;
        this._wrappedWsInit = null;
        this._origWsIsOverview = null;
        this._wrappedWsIsOverview = null;
        this._origWbUpdateRadius = null;
        this._wrappedWbUpdateRadius = null;
    }

    enable() {
        this._destroyed = false;
        try {
            this._bgSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._defaultLight = this._bgSettings.get_string('picture-uri') || '';
            this._defaultDark = this._bgSettings.get_string('picture-uri-dark') || '';
            this._bgSettings.connectObject(
                'changed::picture-uri', () => this._onExternalBgChanged(),
                'changed::picture-uri-dark', () => this._onExternalBgChanged(),
                this
            );
        } catch (e) {
            console.error(`[meny] workspaceEnv background schema: ${e.message}`);
        }

        this._patchOverviewThumbnails();
        this._patchOverviewLayout();
        this._applyThumbnailScale();
        this._syncAlwaysShowThumbnails();
        this._syncOverviewSearch(false);
        this._syncAppGridModes();
        this._syncSearchEntryPosition();

        global.workspace_manager.connectObject(
            'active-workspace-changed', () => {
                this._applyWorkspaceWallpaper();
                this._scheduleDimSync();
                this._refreshAllOverviewCards();
            },
            this
        );
        global.display.connectObject(
            'notify::focus-window', () => this._scheduleDimSync(),
            'window-created', () => this._scheduleDimSync(),
            this
        );
        global.window_group.connectObject(
            'child-added', (_grp, child) => {
                if (child !== this._focusGlow?.actor)
                    this._scheduleDimSync();
            },
            this
        );
        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                this._clearAllDim();
                this._syncSearchEntryPosition();
                this._syncAppGridModes();
                this._applyThumbnailScale();
                this._syncAlwaysShowThumbnails();
                this._syncOverviewSearch(false);
                this._refreshAllOverviewCards();
            },
            'shown', () => {
                this._syncSearchEntryPosition();
            },
            'hidden', () => {
                this._inOverview = false;
                this._scheduleDimSync();
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => {
                this._syncSearchEntryPosition();
                this._syncAppGridModes();
                this._scheduleDimSync();
            },
            this
        );
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'notify::scale-factor', () => this._syncAppGridModes(),
            this
        );

        this._settings.connectObject(
            'changed::ws-wallpaper-enabled', () => {
                this._applyWorkspaceWallpaper();
                this._refreshAllOverviewCards();
            },
            'changed::ws-wallpapers', () => {
                this._applyWorkspaceWallpaper();
                this._refreshAllOverviewCards();
            },
            'changed::workspace-profiles', () => {
                this._applyWorkspaceWallpaper();
                this._refreshAllOverviewCards();
            },
            'changed::ws-dim-inactive', () => this._scheduleDimSync(),
            'changed::ws-dim-opacity', () => this._scheduleDimSync(),
            'changed::ws-dim-desaturate', () => this._scheduleDimSync(),
            'changed::ws-dim-other-monitors', () => this._scheduleDimSync(),
            'changed::ws-dim-auto-focus', () => this._scheduleDimSync(),
            'changed::ws-dim-shortcut', () => this._bindDimKey(),
            'changed::focus-glow-mode', () => this._scheduleDimSync(),
            'changed::focus-glow-color-mode', () => this._scheduleDimSync(),
            'changed::focus-glow-custom-color', () => this._scheduleDimSync(),
            'changed::focus-glow-width', () => this._scheduleDimSync(),
            'changed::focus-glow-intensity', () => this._scheduleDimSync(),
            'changed::overview-thumb-scale', () => {
                this._applyThumbnailScale();
                this._refreshAllOverviewCards();
            },
            'changed::overview-thumb-bg', () => this._refreshAllOverviewCards(),
            'changed::overview-always-show-thumbs', () => this._syncAlwaysShowThumbnails(),
            'changed::overview-hide-search', () => this._syncOverviewSearch(true),
            'changed::dock-enabled', () => this._relayoutOverview(),
            'changed::dock-icon-size', () => this._relayoutOverview(),
            this
        );

        this._focusGlow = new FocusGlowController(this._settings, () => this._scheduleDimSync());
        this._bindDimKey();
        this._applyWorkspaceWallpaper();
        this._scheduleDimSync();
    }

    _unbindDimKey() {
        if (this._dimKeybound) {
            try { Main.wm.removeKeybinding('ws-dim-shortcut'); } catch (_e) {}
            this._dimKeybound = false;
        }
    }

    _bindDimKey() {
        this._unbindDimKey();
        if (this._destroyed) return;
        try {
            Main.wm.addKeybinding(
                'ws-dim-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL,
                () => {
                    if (Main.sessionMode.isLocked) return;
                    const next = !this._settings.get_boolean('ws-dim-inactive');
                    this._settings.set_boolean('ws-dim-inactive', next);
                    Main.notify('Focus Dim (HazeOver)', next ? 'Escurecimento de foco ativado' : 'Escurecimento de foco desativado');
                }
            );
            this._dimKeybound = true;
        } catch (e) {
            console.error(`[meny] ws-dim-shortcut: ${e.message}`);
        }
    }

    setFocusOverride(active, owner = 'default') {
        const key = owner || 'default';
        if (active)
            this._focusDimOwners.add(key);
        else
            this._focusDimOwners.delete(key);
        this._focusDimOverride = this._focusDimOwners.size > 0;
        this._scheduleDimSync();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (locked)
            this._clearAllDim();
        else
            this._scheduleDimSync();
    }

    _readMap() {
        try {
            const parsed = JSON.parse(this._settings.get_string('ws-wallpapers') || '{}');
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_e) {
            return {};
        }
    }

    _getDefaultBgUri() {
        const dark = (() => {
            try { return this._ifaceSettings?.get_string('color-scheme') === 'prefer-dark'; }
            catch (_e) { return true; }
        })();
        return dark
            ? (this._defaultDark || this._defaultLight)
            : (this._defaultLight || this._defaultDark);
    }

    _getWallpaperUriForWorkspace(wsIdx) {
        if (this._settings.get_boolean('ws-wallpaper-enabled')) {
            const prof = getWorkspaceProfile(this._settings, wsIdx);
            const map = this._readMap();
            const raw = map[String(wsIdx)] || map[prof] || '';
            const uri = normalizeFileUri(raw);
            if (uri && uriToExistingPath(uri))
                return uri;
        }
        return this._getDefaultBgUri();
    }

    _getTargetThumbScale() {
        const key = this._settings?.get_string('overview-thumb-scale') || '200%';
        return THUMB_SCALE_MAP[key] ?? MAX_THUMBNAIL_SCALE;
    }

    // Mantém o arredondamento visual consistente (~9px) em qualquer escala (100%–500%)
    _computeThumbCornerRadius() {
        const scale = Math.max(0.05, this._getTargetThumbScale());
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const raw = Math.min(96, Math.max(36, Math.round(9 / scale)));
        return Math.round(raw * scaleFactor);
    }

    _getAllThumbnailBoxes() {
        const boxes = new Set();
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        if (controls?._thumbnailsBox)
            boxes.add(controls._thumbnailsBox);
        for (const disp of this._secondaryDisplays) {
            if (disp?._thumbnails)
                boxes.add(disp._thumbnails);
        }
        for (const view of controls?._workspacesDisplay?._workspacesViews ?? []) {
            if (view?._thumbnails)
                boxes.add(view._thumbnails);
        }
        return boxes;
    }

    _trackSecondaryDisplay(disp) {
        if (!disp || this._destroyed)
            return;
        this._secondaryDisplays.add(disp);
        disp.connectObject('destroy', () => {
            this._secondaryDisplays.delete(disp);
        }, this);
        if (disp._thumbnails) {
            disp._thumbnails._maxThumbnailScale = this._getTargetThumbScale();
            try { disp._thumbnails._updateShouldShow(); } catch (_e) {}
            disp._thumbnails.queue_relayout();
        }
    }

    _applyThumbnailScale(overrideScale = null) {
        const scale = overrideScale ?? this._getTargetThumbScale();
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        for (const box of this._getAllThumbnailBoxes()) {
            try {
                if (box._maxThumbnailScale !== scale) {
                    box._maxThumbnailScale = scale;
                    box.queue_relayout();
                }
            } catch (_e) {}
        }
        try { controls?.queue_relayout(); } catch (_e) {}
        for (const disp of this._secondaryDisplays) {
            try { disp.queue_relayout(); } catch (_e) {}
        }
    }

    _syncAlwaysShowThumbnails() {
        for (const box of this._getAllThumbnailBoxes()) {
            try { box._updateShouldShow?.(); } catch (_e) {}
        }
    }

    _getOverviewSearchParts() {
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        const entry = Main.overview.searchEntry ?? controls?._searchEntry ?? null;
        const bin = controls?._searchEntryBin ?? entry?.get_parent?.() ?? null;
        const controller = controls?._searchController ?? null;
        return {bin, entry, controller};
    }

    _setSearchBarVisible(visible, animate = true) {
        const {bin, entry} = this._getOverviewSearchParts();
        if (!bin) return;
        try { bin.remove_all_transitions(); } catch (_e) {}
        if (visible) {
            const targetH = entry?.height > 0 ? entry.height : -1;
            if (animate && targetH > 0 && bin.height === 0) {
                bin.ease({
                    height: targetH,
                    opacity: 255,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                    onComplete: () => {
                        const {controller} = this._getOverviewSearchParts();
                        if (this._destroyed || !this._settings.get_boolean('overview-hide-search') || controller?.searchActive)
                            try { bin.set_height(-1); } catch (_e) {}
                    },
                });
            } else {
                try {
                    bin.set_height(-1);
                    bin.opacity = 255;
                } catch (_e) {}
            }
        } else if (animate) {
            bin.ease({
                height: 0,
                opacity: 0,
                duration: 100,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            try {
                bin.set_height(0);
                bin.opacity = 0;
            } catch (_e) {}
        }
    }

    _syncOverviewSearch(animate = true) {
        const {bin, controller} = this._getOverviewSearchParts();
        if (!bin) return;
        if (this._destroyed || !this._settings.get_boolean('overview-hide-search')) {
            try { controller?.disconnectObject(this._searchOwner); } catch (_e) {}
            this._setSearchBarVisible(true, false);
            return;
        }
        if (controller?.connectObject) {
            try { controller.disconnectObject(this._searchOwner); } catch (_e) {}
            controller.connectObject('notify::search-active', () => {
                if (this._destroyed || !this._settings.get_boolean('overview-hide-search'))
                    return;
                this._setSearchBarVisible(Boolean(controller.searchActive), true);
            }, this._searchOwner);
        }
        this._setSearchBarVisible(Boolean(controller?.searchActive), animate);
    }

    // ── Alinhamento simétrico do Overview & App Grid (16:9 e Widescreen/Ultrawide) ──
    _getDockReserveHeight() {
        if (this._destroyed || !this._settings?.get_boolean('dock-enabled'))
            return 0;
        const live = global._shelldeck?.dock?.getReservedHeight?.();
        if (Number.isFinite(live) && live > 0)
            return live;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const iconSz = this._settings.get_int('dock-icon-size') || 44;
        return Math.round((iconSz + 42) * scaleFactor);
    }

    _relayoutOverview() {
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        const layout = controls?.layout_manager;
        if (!layout)
            return;
        try { layout._updateWorkAreaBox?.(); } catch (_e) {}
        try { layout.layout_changed?.(); } catch (_e) {}
    }

    _syncSearchEntryPosition() {
        if (this._destroyed)
            return;
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        if (!controls)
            return;
        try { controls.layout_manager?._updateWorkAreaBox?.(); } catch (_e) {}
        // Garante que a barra de busca nunca fique presa atrás do painel superior após animações/hotplug
        if (!Main.layoutManager._startingUp) {
            try {
                if (controls._searchEntryBin && controls._searchEntryBin.translation_y !== 0)
                    controls._searchEntryBin.translation_y = 0;
                if (controls._searchEntry && controls._searchEntry.translation_y !== 0)
                    controls._searchEntry.translation_y = 0;
            } catch (_e) {}
        }
        try { controls.layout_manager?.layout_changed?.(); } catch (_e) {}
    }

    _syncAppGridModes() {
        if (this._destroyed)
            return;
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        const appDisplay = controls?._appDisplay;
        const grid = appDisplay?._grid;
        const mon = Main.layoutManager.primaryMonitor;
        if (!grid || !mon)
            return;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const logicalW = mon.width / Math.max(1, scaleFactor);
        const logicalH = mon.height / Math.max(1, scaleFactor);

        // Em telas altas/widescreen (ex.: 3440×1440 ou 2560×1440), usa 4 linhas (4×9 ou 4×8)
        // para eliminar o vão vazio entre as miniaturas dos workspaces e a grade de ícones.
        let modeKey = 'default';
        let modes = null;
        if (logicalH >= 1260 && logicalW >= 3000) {
            modeKey = '4x9';
            modes = [{rows: 4, columns: 9}];
        } else if (logicalH >= 1260 && logicalW >= 2200) {
            modeKey = '4x8';
            modes = [{rows: 4, columns: 8}];
        }

        if (modeKey === this._appGridModeKey)
            return;

        try {
            grid._currentMode = -1;
            grid.setGridModes(modes);
            if (modes) {
                grid.layout_manager.rows_per_page = modes[0].rows;
                grid.layout_manager.columns_per_page = modes[0].columns;
            } else if (grid.width > 0 && grid.height > 0 && grid._findBestModeForSize) {
                grid._findBestModeForSize(grid.width, grid.height);
            } else {
                grid.layout_manager.rows_per_page = 3;
                grid.layout_manager.columns_per_page = 8;
            }
            appDisplay._redisplay?.();
            this._appGridModeKey = modeKey;
        } catch (e) {
            console.error(`[meny] appGrid mode: ${e.message}`);
        }
    }

    _patchOverviewLayout() {
        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        const layout = controls?.layout_manager;
        if (!controls || !layout)
            return;

        const self = this;

        // Classe exclusiva na grade principal (sem afetar pastas de apps)
        try { controls._appDisplay?._grid?.add_style_class_name('sd-app-grid'); } catch (_e) {}

        // 1) Garante zona segura da barra superior para a pesquisa nunca sobrepor o painel
        const origUpdateWorkArea = layout._updateWorkAreaBox;
        const wrappedUpdateWorkArea = function () {
            origUpdateWorkArea.call(this);
            if (self._destroyed)
                return;
            const monitor = Main.layoutManager.primaryMonitor;
            const panelBox = Main.layoutManager.panelBox;
            if (!monitor || !panelBox?.visible)
                return;
            const panelH = Math.round(panelBox.height || Main.panel?.height || 0);
            const atTop = Math.abs(panelBox.y - monitor.y) < 6;
            if (atTop && panelH > 0 && this._workAreaBox.y1 < panelH) {
                const delta = panelH - this._workAreaBox.y1;
                const [w, h] = this._workAreaBox.get_size();
                this._workAreaBox.set_origin(this._workAreaBox.x1, panelH);
                this._workAreaBox.set_size(w, Math.max(0, h - delta));
            }
        };
        this._origUpdateWorkArea = origUpdateWorkArea;
        this._wrappedUpdateWorkArea = wrappedUpdateWorkArea;
        layout._updateWorkAreaBox = wrappedUpdateWorkArea;

        // 2) Reserva espaço da nossa Dock no Window Picker e ajusta proporção das miniaturas no App Grid
        const origComputeWs = layout._computeWorkspacesBoxForState;
        const wrappedComputeWs = function (state, box, searchHeight, dashHeight, thumbnailsHeight, spacing) {
            if (self._destroyed)
                return origComputeWs.call(this, state, box, searchHeight, dashHeight, thumbnailsHeight, spacing);
            const dockReserve = self._getDockReserveHeight();
            const effDash = Math.max(dashHeight, dockReserve);

            if (state === ControlsState.HIDDEN)
                return origComputeWs.call(this, state, box, searchHeight, dashHeight, thumbnailsHeight, spacing);
            if (state === ControlsState.WINDOW_PICKER)
                return origComputeWs.call(this, state, box, searchHeight, effDash, thumbnailsHeight, spacing);
            if (state === ControlsState.APP_GRID) {
                const origBox = origComputeWs.call(this, state, box, searchHeight, effDash, thumbnailsHeight, spacing);
                // Respeita caso o usuário oculte as miniaturas no App Grid por outra extensão
                if (origBox.get_height() <= 0)
                    return origBox;
                const [width, height] = box.get_size();
                const {y1: startY} = this._workAreaBox;
                const aspect = width / Math.max(1, height);
                const wsRatio = aspect >= 2.0 ? 0.190 : 0.180;
                const topGap = searchHeight > 0
                    ? Math.round(spacing * 0.55)
                    : Math.round(spacing * 1.15);
                const wsBox = box.copy();
                wsBox.set_origin(0, startY + searchHeight + topGap);
                wsBox.set_size(width, Math.round(height * wsRatio));
                return wsBox;
            }
            return origComputeWs.call(this, state, box, searchHeight, effDash, thumbnailsHeight, spacing);
        };
        this._origComputeWsBox = origComputeWs;
        this._wrappedComputeWsBox = wrappedComputeWs;
        layout._computeWorkspacesBoxForState = wrappedComputeWs;

        // 3) Centraliza verticalmente o AppDisplay entre as miniaturas de workspace e a nossa Dock
        const origGetApp = layout._getAppDisplayBoxForState;
        const wrappedGetApp = function (state, box, searchHeight, dashHeight, workspacesBox, spacing) {
            if (self._destroyed)
                return origGetApp.call(this, state, box, searchHeight, dashHeight, workspacesBox, spacing);
            const [width, height] = box.get_size();
            const {y1: startY} = this._workAreaBox;
            const dockReserve = self._getDockReserveHeight();
            const effDash = Math.max(dashHeight, dockReserve);
            const wsH = workspacesBox ? workspacesBox.get_height() : 0;
            const wsBottom = wsH > 0
                ? workspacesBox.y2
                : (startY + searchHeight + (searchHeight > 0 ? Math.round(spacing * 0.55) : Math.round(spacing * 1.15)));
            const midGap = Math.round(spacing * 0.45);
            const appY1 = wsBottom + midGap;
            const bottomReserve = effDash + Math.round(spacing * 0.25);
            const appH = Math.max(220, (startY + height) - bottomReserve - appY1);

            const appDisplayBox = origGetApp.call(this, state, box, searchHeight, effDash, workspacesBox, spacing);
            if (state === ControlsState.APP_GRID)
                appDisplayBox.set_origin(0, appY1);
            appDisplayBox.set_size(width, appH);
            return appDisplayBox;
        };
        this._origGetAppBox = origGetApp;
        this._wrappedGetAppBox = wrappedGetApp;
        layout._getAppDisplayBoxForState = wrappedGetApp;

        Main.layoutManager.panelBox?.connectObject(
            'notify::height', () => this._relayoutOverview(),
            'notify::visible', () => this._relayoutOverview(),
            this._layoutOwner
        );

        this._relayoutOverview();
    }

    _unpatchOverviewLayout() {
        try { Main.layoutManager.panelBox?.disconnectObject(this._layoutOwner); } catch (_e) {}

        const controls = Main.overview._overview?._controls ?? Main.overview._overview?.controls;
        const layout = controls?.layout_manager;
        const appDisplay = controls?._appDisplay;
        const grid = appDisplay?._grid;

        try { grid?.remove_style_class_name('sd-app-grid'); } catch (_e) {}

        if (grid && this._appGridModeKey && this._appGridModeKey !== 'default') {
            try {
                grid._currentMode = -1;
                grid.setGridModes(null);
                if (grid.width > 0 && grid.height > 0 && grid._findBestModeForSize) {
                    grid._findBestModeForSize(grid.width, grid.height);
                } else {
                    grid.layout_manager.rows_per_page = 3;
                    grid.layout_manager.columns_per_page = 8;
                }
                appDisplay?._redisplay?.();
            } catch (_e) {}
        }
        this._appGridModeKey = null;

        if (layout) {
            if (this._wrappedUpdateWorkArea && layout._updateWorkAreaBox === this._wrappedUpdateWorkArea)
                layout._updateWorkAreaBox = this._origUpdateWorkArea;
            if (this._wrappedComputeWsBox && layout._computeWorkspacesBoxForState === this._wrappedComputeWsBox)
                layout._computeWorkspacesBoxForState = this._origComputeWsBox;
            if (this._wrappedGetAppBox && layout._getAppDisplayBoxForState === this._wrappedGetAppBox)
                layout._getAppDisplayBoxForState = this._origGetAppBox;
            try { layout._updateWorkAreaBox?.(); } catch (_e) {}
            try { layout.layout_changed?.(); } catch (_e) {}
        }

        this._origUpdateWorkArea = this._wrappedUpdateWorkArea = null;
        this._origComputeWsBox = this._wrappedComputeWsBox = null;
        this._origGetAppBox = this._wrappedGetAppBox = null;
    }

    // Calcula raio suave em coordenadas do monitor acompanhando overviewAdjustment (0=desktop, 1=overview, 2=appGrid)
    _computeCardCornerRadius(bg) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const ovVal = bg?._sdOverviewAdj?.value;
        if (Number.isFinite(ovVal)) {
            if (ovVal <= 0.001)
                return 0;
            if (ovVal <= 1.0)
                return Math.round(OVERVIEW_CORNER_RADIUS * scaleFactor * ovVal);
            const t = Math.min(1, ovVal - 1.0);
            return Math.round((OVERVIEW_CORNER_RADIUS + (APP_GRID_CORNER_RADIUS - OVERVIEW_CORNER_RADIUS) * t) * scaleFactor);
        }
        const stVal = bg?._stateAdjustment?.value ?? 0;
        return Math.round(OVERVIEW_CORNER_RADIUS * scaleFactor * stVal);
    }

    // ── Miniaturas e Cartões de Workspace no Overview/App Grid (Meta.BackgroundContent nativo!) ──
    _patchOverviewThumbnails() {
        const self = this;

        // 1) WorkspaceThumbnail (faixa de miniaturas no topo do Overview)
        const origInit = WorkspaceThumbnail.prototype._init;
        const wrappedInit = function (metaWorkspace, monitorIndex) {
            origInit.call(this, metaWorkspace, monitorIndex);
            try {
                self._enhanceThumbnail(this, metaWorkspace, monitorIndex);
            } catch (e) {
                console.error(`[meny] overview thumbnail: ${e.message}`);
            }
        };
        this._origThumbInit = origInit;
        this._wrappedThumbInit = wrappedInit;
        WorkspaceThumbnail.prototype._init = wrappedInit;

        const origPorthole = WorkspaceThumbnail.prototype.setPorthole;
        const wrappedPorthole = function (x, y, width, height) {
            origPorthole.call(this, x, y, width, height);
            try {
                self._syncThumbnailPorthole(this, x, y, width, height);
            } catch (_e) {}
        };
        this._origThumbPorthole = origPorthole;
        this._wrappedThumbPorthole = wrappedPorthole;
        WorkspaceThumbnail.prototype.setPorthole = wrappedPorthole;

        const origDestroy = WorkspaceThumbnail.prototype._onDestroy;
        const wrappedDestroy = function () {
            try { self._cleanupThumbnail(this); } catch (_e) {}
            origDestroy.call(this);
        };
        this._origThumbDestroy = origDestroy;
        this._wrappedThumbDestroy = wrappedDestroy;
        WorkspaceThumbnail.prototype._onDestroy = wrappedDestroy;

        // 2) WorkspaceBackground._updateBorderRadius — mantém cantos arredondados TAMBÉM no App Grid!
        const origWbRadius = WorkspaceBackground.prototype._updateBorderRadius;
        const wrappedWbRadius = function () {
            origWbRadius.call(this);
            try {
                self._applyCardRadius(this);
            } catch (_e) {}
        };
        this._origWbUpdateRadius = origWbRadius;
        this._wrappedWbUpdateRadius = wrappedWbRadius;
        WorkspaceBackground.prototype._updateBorderRadius = wrappedWbRadius;

        // 3) Workspace (os 3 cartões de workspace no Overview e na tela de Aplicativos!)
        const origWsInit = Workspace.prototype._init;
        const wrappedWsInit = function (metaWorkspace, monitorIndex, overviewAdjustment) {
            origWsInit.call(this, metaWorkspace, monitorIndex, overviewAdjustment);
            try {
                self._enhanceWorkspaceCard(this, metaWorkspace, monitorIndex, overviewAdjustment);
            } catch (e) {
                console.error(`[meny] overview workspace card: ${e.message}`);
            }
        };
        this._origWsInit = origWsInit;
        this._wrappedWsInit = wrappedWsInit;
        Workspace.prototype._init = wrappedWsInit;

        // 4) Sempre mostrar miniaturas de áreas de trabalho (mesmo com apenas 1 workspace)
        const origThumbShouldShow = ThumbnailsBox.prototype._updateShouldShow;
        const wrappedThumbShouldShow = function () {
            if (!self._destroyed && self._settings.get_boolean('overview-always-show-thumbs')) {
                if (!this._shouldShow) {
                    this._shouldShow = true;
                    this.notify('should-show');
                }
                return;
            }
            origThumbShouldShow.call(this);
        };
        this._origThumbShouldShow = origThumbShouldShow;
        this._wrappedThumbShouldShow = wrappedThumbShouldShow;
        ThumbnailsBox.prototype._updateShouldShow = wrappedThumbShouldShow;

        // 5) Escala das miniaturas também em monitores secundários
        const origSecInit = SecondaryMonitorDisplay.prototype._init;
        const wrappedSecInit = function (...args) {
            origSecInit.call(this, ...args);
            try { self._trackSecondaryDisplay(this); } catch (_e) {}
        };
        this._origSecInit = origSecInit;
        this._wrappedSecInit = wrappedSecInit;
        SecondaryMonitorDisplay.prototype._init = wrappedSecInit;

        // 6) Exibir janelas Picture-in-Picture do Firefox no Overview e nas miniaturas
        const origWsIsOverview = Workspace.prototype._isOverviewWindow;
        const wrappedWsIsOverview = function (win) {
            if (!self._destroyed && self._settings.get_boolean('overview-firefox-pip') && isFirefoxPipWindow(win))
                return true;
            return origWsIsOverview.call(this, win);
        };
        this._origWsIsOverview = origWsIsOverview;
        this._wrappedWsIsOverview = wrappedWsIsOverview;
        Workspace.prototype._isOverviewWindow = wrappedWsIsOverview;

        const origThumbIsOverview = WorkspaceThumbnail.prototype._isOverviewWindow;
        const wrappedThumbIsOverview = function (winActor) {
            if (!self._destroyed && self._settings.get_boolean('overview-firefox-pip')) {
                const metaWin = winActor?.get_meta_window?.();
                if (isFirefoxPipWindow(metaWin) && metaWin.showing_on_its_workspace?.())
                    return true;
            }
            return origThumbIsOverview.call(this, winActor);
        };
        this._origThumbIsOverview = origThumbIsOverview;
        this._wrappedThumbIsOverview = wrappedThumbIsOverview;
        WorkspaceThumbnail.prototype._isOverviewWindow = wrappedThumbIsOverview;
    }

    _unpatchOverviewThumbnails() {
        for (const thumb of [...this._thumbs]) {
            try { this._cleanupThumbnail(thumb); } catch (_e) {}
        }
        this._thumbs.clear();

        for (const ws of [...this._wsCards]) {
            try { this._cleanupWorkspaceCard(ws); } catch (_e) {}
        }
        this._wsCards.clear();

        if (this._wrappedThumbInit && WorkspaceThumbnail.prototype._init === this._wrappedThumbInit)
            WorkspaceThumbnail.prototype._init = this._origThumbInit;
        if (this._wrappedThumbPorthole && WorkspaceThumbnail.prototype.setPorthole === this._wrappedThumbPorthole)
            WorkspaceThumbnail.prototype.setPorthole = this._origThumbPorthole;
        if (this._wrappedThumbDestroy && WorkspaceThumbnail.prototype._onDestroy === this._wrappedThumbDestroy)
            WorkspaceThumbnail.prototype._onDestroy = this._origThumbDestroy;
        if (this._wrappedThumbIsOverview && WorkspaceThumbnail.prototype._isOverviewWindow === this._wrappedThumbIsOverview)
            WorkspaceThumbnail.prototype._isOverviewWindow = this._origThumbIsOverview;
        if (this._wrappedThumbShouldShow && ThumbnailsBox.prototype._updateShouldShow === this._wrappedThumbShouldShow)
            ThumbnailsBox.prototype._updateShouldShow = this._origThumbShouldShow;
        if (this._wrappedSecInit && SecondaryMonitorDisplay.prototype._init === this._wrappedSecInit)
            SecondaryMonitorDisplay.prototype._init = this._origSecInit;
        if (this._wrappedWbUpdateRadius && WorkspaceBackground.prototype._updateBorderRadius === this._wrappedWbUpdateRadius)
            WorkspaceBackground.prototype._updateBorderRadius = this._origWbUpdateRadius;
        if (this._wrappedWsInit && Workspace.prototype._init === this._wrappedWsInit)
            Workspace.prototype._init = this._origWsInit;
        if (this._wrappedWsIsOverview && Workspace.prototype._isOverviewWindow === this._wrappedWsIsOverview)
            Workspace.prototype._isOverviewWindow = this._origWsIsOverview;

        this._origThumbInit = this._wrappedThumbInit = null;
        this._origThumbPorthole = this._wrappedThumbPorthole = null;
        this._origThumbDestroy = this._wrappedThumbDestroy = null;
        this._origThumbIsOverview = this._wrappedThumbIsOverview = null;
        this._origThumbShouldShow = this._wrappedThumbShouldShow = null;
        this._origSecInit = this._wrappedSecInit = null;
        this._origWbUpdateRadius = this._wrappedWbUpdateRadius = null;
        this._origWsInit = this._wrappedWsInit = null;
        this._origWsIsOverview = this._wrappedWsIsOverview = null;

        this._applyThumbnailScale(MAX_THUMBNAIL_SCALE);
        this._syncAlwaysShowThumbnails();
        for (const disp of [...this._secondaryDisplays]) {
            try { disp.disconnectObject(this); } catch (_e) {}
        }
        this._secondaryDisplays.clear();
    }

    _applyCardRadius(bg) {
        if (!bg || this._destroyed)
            return;
        const radius = this._computeCardCornerRadius(bg);
        const mon = Main.layoutManager.monitors[bg._monitorIndex];
        const wa = bg._workarea ?? Main.layoutManager.getWorkAreaForMonitor(bg._monitorIndex);
        let clipRect = null;
        if (mon && wa) {
            // Shell.WorkspaceBackground interpola a área visível entre o monitor inteiro (state=0)
            // e a workarea (state=1); acompanhar essa interpolação evita fresta no topo no App Grid.
            const st = Math.max(0, Math.min(1, bg._stateAdjustment?.value ?? 1));
            const rx = Math.round((wa.x - mon.x) * st);
            const ry = Math.round((wa.y - mon.y) * st);
            const rw = Math.round(mon.width + (wa.width - mon.width) * st);
            const rh = Math.round(mon.height + (wa.height - mon.height) * st);
            clipRect = makeClipRect(rx, ry, rw, rh);
        }

        // Aplica tanto no wallpaper nativo (Workspace ativo) quanto no nosso wallpaper customizado (demais workspaces)
        const nativeActor = bg._bgManager?.backgroundActor;
        if (nativeActor) {
            if (bg._sdCustomBgActor?.visible)
                nativeActor.opacity = 0;
            if (nativeActor.content) {
                nativeActor.content.rounded_clip_radius = radius;
                if (clipRect)
                    nativeActor.content.set_rounded_clip_bounds(clipRect);
            }
        }
        const customContent = bg._sdCustomBgActor?.content;
        if (customContent) {
            customContent.rounded_clip_radius = radius;
            if (clipRect)
                customContent.set_rounded_clip_bounds(clipRect);
        }
        // Sincroniza a sombra CSS do WorkspaceBackground para não vazar cantos quadrados!
        const cssR = Math.round(radius / Math.max(1, St.ThemeContext.get_for_stage(global.stage).scaleFactor));
        const style = cssR > 0 ? `border-radius: ${cssR}px;` : '';
        if ((bg.get_style() || '') !== style)
            bg.set_style(style || null);
    }

    _enhanceThumbnail(thumb, metaWorkspace, monitorIndex) {
        if (this._destroyed || !thumb?._contents)
            return;

        const mon = Main.layoutManager.monitors[monitorIndex];
        const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIndex);
        const cornerRadius = this._computeThumbCornerRadius();
        const metaBg = new Meta.Background({meta_display: global.display});
        const bgActor = new Meta.BackgroundActor({
            meta_display: global.display,
            monitor: monitorIndex,
        });
        if (mon) {
            bgActor.set_position(mon.x, mon.y);
            bgActor.set_size(mon.width, mon.height);
        }
        bgActor.content.set({
            background: metaBg,
            vignette: false,
            rounded_clip_radius: cornerRadius,
        });
        if (mon && workArea) {
            bgActor.content.set_rounded_clip_bounds(
                makeClipRect(workArea.x - mon.x, workArea.y - mon.y, workArea.width, workArea.height)
            );
        }
        bgActor.visible = false;
        // Sempre no índice 0: estritamente ABAIXO de todos os WindowClones ao vivo!
        thumb._contents.insert_child_at_index(bgActor, 0);

        const state = {
            thumb,
            metaWorkspace,
            monitorIndex,
            metaBg,
            bgActor,
            owner: {},
            restacking: false,
            reqGen: 0,
            hasCustomWall: false,
            bgMgrConnected: false,
            porthole: workArea
                ? {x: workArea.x, y: workArea.y, width: workArea.width, height: workArea.height}
                : null,
        };
        thumb._sdThumbState = state;
        this._thumbs.add(thumb);
        try { thumb.set_style('border-radius: 10px;'); } catch (_e) {}

        const syncOtherBgActors = () => {
            const m = Main.layoutManager.monitors[monitorIndex];
            const ph = state.porthole;
            const clip = (m && ph)
                ? makeClipRect(ph.x - m.x, ph.y - m.y, ph.width, ph.height)
                : null;
            const r = this._computeThumbCornerRadius();
            if (bgActor.content) {
                bgActor.content.rounded_clip_radius = r;
                if (clip) bgActor.content.set_rounded_clip_bounds(clip);
            }
            const showBg = this._settings.get_boolean('overview-thumb-bg');
            for (const ch of thumb._contents.get_children()) {
                if (ch === bgActor) continue;
                if (ch instanceof Meta.BackgroundActor) {
                    if (ch.content) {
                        ch.content.rounded_clip_radius = r;
                        if (clip) ch.content.set_rounded_clip_bounds(clip);
                    }
                    ch.opacity = (!showBg || state.hasCustomWall) ? 0 : 255;
                }
            }
            if ((!showBg || state.hasCustomWall) && thumb._bgManager?.backgroundActor)
                thumb._bgManager.backgroundActor.opacity = 0;
        };

        const ensureBottom = () => {
            if (state.restacking || !bgActor.get_parent()) return;
            const children = thumb._contents.get_children();
            if (children[0] !== bgActor) {
                state.restacking = true;
                try { thumb._contents.set_child_below_sibling(bgActor, null); } catch (_e) {}
                finally { state.restacking = false; }
            }
            if (!state.bgMgrConnected && thumb._bgManager?.connectObject) {
                state.bgMgrConnected = true;
                thumb._bgManager.connectObject('changed', () => ensureBottom(), state.owner);
            }
            syncOtherBgActors();
        };
        state.ensureBottom = ensureBottom;

        thumb._contents.connectObject('child-added', () => {
            if (state.idleId) return;
            state.idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                state.idleId = 0;
                if (this._thumbs.has(thumb) && bgActor.get_parent())
                    ensureBottom();
                return GLib.SOURCE_REMOVE;
            });
        }, state.owner);
        if (thumb._bgManager?.connectObject) {
            state.bgMgrConnected = true;
            thumb._bgManager.connectObject('changed', () => ensureBottom(), state.owner);
        }

        this._updateThumbnailWallpaper(thumb);
    }

    _syncThumbnailPorthole(thumb, x, y, width, height) {
        const st = thumb?._sdThumbState;
        if (!st || !st.bgActor?.get_parent())
            return;
        st.porthole = {x, y, width, height};
        const mon = Main.layoutManager.monitors[st.monitorIndex];
        if (mon) {
            st.bgActor.content.set_rounded_clip_bounds(
                makeClipRect(x - mon.x, y - mon.y, width, height)
            );
        }
        st.ensureBottom?.();
    }

    _updateThumbnailWallpaper(thumb) {
        const st = thumb?._sdThumbState;
        if (!st || this._destroyed)
            return;
        if (!this._settings.get_boolean('overview-thumb-bg')) {
            st.reqGen++;
            st.bgActor.visible = false;
            st.hasCustomWall = false;
            st.ensureBottom?.();
            return;
        }
        const wsIdx = st.metaWorkspace?.index?.();
        if (wsIdx === undefined || wsIdx < 0)
            return;
        const uri = this._getWallpaperUriForWorkspace(wsIdx);
        const path = uriToExistingPath(uri);
        if (!path) {
            st.bgActor.visible = false;
            st.hasCustomWall = false;
            st.ensureBottom?.();
            return;
        }
        const gen = ++st.reqGen;
        const mtime = getFileMtime(path);
        coglTextureAsync(path, 1280, 720, mtime).then(tex => {
            if (this._destroyed || !this._thumbs.has(thumb) || gen !== st.reqGen || !tex)
                return;
            if (!this._settings.get_boolean('overview-thumb-bg'))
                return;
            st.metaBg.set_texture(tex, GDesktopEnums.BackgroundStyle.ZOOM, null);
            st.bgActor.visible = true;
            st.hasCustomWall = true;
            st.ensureBottom?.();
            st.bgActor.queue_relayout();
            thumb.queue_relayout();
        }).catch(() => {});
    }

    _cleanupThumbnail(thumb) {
        const st = thumb?._sdThumbState;
        if (!st) return;
        if (st.idleId) {
            GLib.source_remove(st.idleId);
            st.idleId = 0;
        }
        delete thumb._sdThumbState;
        this._thumbs.delete(thumb);
        try { thumb.disconnectObject(st.owner); } catch (_e) {}
        try { thumb._contents?.disconnectObject(st.owner); } catch (_e) {}
        try { thumb._bgManager?.disconnectObject(st.owner); } catch (_e) {}
        try { thumb.set_style(null); } catch (_e) {}
        for (const ch of thumb._contents?.get_children?.() ?? []) {
            if (ch !== st.bgActor && ch instanceof Meta.BackgroundActor) {
                try { ch.opacity = 255; } catch (_e) {}
            }
        }
        if (thumb._bgManager?.backgroundActor) {
            try { thumb._bgManager.backgroundActor.opacity = 255; } catch (_e) {}
        }
        try { st.bgActor?.destroy(); } catch (_e) {}
    }

    // ── Cartões de Workspace no Overview e App Grid (3 miniaturas com cantos arredondados nativos) ──
    _enhanceWorkspaceCard(wsActor, metaWorkspace, monitorIndex, overviewAdjustment) {
        const bg = wsActor?._background;
        if (this._destroyed || !bg?._backgroundGroup || !metaWorkspace)
            return;

        bg._sdOverviewAdj = overviewAdjustment ?? wsActor._overviewAdjustment ?? null;

        const metaBg = new Meta.Background({meta_display: global.display});
        const customBgActor = new Meta.BackgroundActor({
            meta_display: global.display,
            monitor: monitorIndex,
            request_mode: Clutter.RequestMode.HEIGHT_FOR_WIDTH,
            x_expand: true,
            y_expand: true,
        });
        customBgActor.content.set({
            background: metaBg,
            vignette: false,
            rounded_clip_radius: 0,
        });
        customBgActor.visible = false;
        bg._backgroundGroup.add_child(customBgActor);
        bg._sdCustomBgActor = customBgActor;

        const state = {
            wsActor,
            bg,
            metaWorkspace,
            monitorIndex,
            metaBg,
            customBgActor,
            owner: {},
            reqGen: 0,
        };
        wsActor._sdWsCardState = state;
        this._wsCards.add(wsActor);

        const onAdj = () => {
            if (!this._wsCards.has(wsActor) || this._destroyed)
                return;
            this._applyCardRadius(bg);
        };

        bg._sdOverviewAdj?.connectObject('notify::value', onAdj, state.owner);
        bg._stateAdjustment?.connectObject('notify::value', onAdj, state.owner);
        bg._bgManager?.connectObject('changed', onAdj, state.owner);
        wsActor.connectObject('destroy', () => this._cleanupWorkspaceCard(wsActor), state.owner);

        this._applyCardRadius(bg);
        this._updateWorkspaceCardWallpaper(wsActor);
    }

    _updateWorkspaceCardWallpaper(wsActor) {
        const st = wsActor?._sdWsCardState;
        if (!st || this._destroyed)
            return;
        const wsIdx = st.metaWorkspace?.index?.();
        const activeIdx = getActiveWorkspaceIndex();
        this._applyCardRadius(st.bg);

        // No workspace ativo mantém o MetaBackground nativo em resolução máxima (com nosso rounded_clip_radius);
        // nos demais workspaces exibe o papel de parede próprio daquele workspace com o mesmo recorte arredondado!
        if (wsIdx === undefined || wsIdx < 0 || wsIdx === activeIdx || !this._settings.get_boolean('ws-wallpaper-enabled')) {
            st.customBgActor.visible = false;
            if (st.bg._bgManager?.backgroundActor)
                st.bg._bgManager.backgroundActor.opacity = 255;
            return;
        }
        const wsUri = this._getWallpaperUriForWorkspace(wsIdx);
        const activeUri = this._getWallpaperUriForWorkspace(activeIdx);
        if (!wsUri || wsUri === activeUri) {
            st.customBgActor.visible = false;
            if (st.bg._bgManager?.backgroundActor)
                st.bg._bgManager.backgroundActor.opacity = 255;
            return;
        }
        const path = uriToExistingPath(wsUri);
        if (!path) {
            st.customBgActor.visible = false;
            if (st.bg._bgManager?.backgroundActor)
                st.bg._bgManager.backgroundActor.opacity = 255;
            return;
        }
        const gen = ++st.reqGen;
        const mtime = getFileMtime(path);
        coglTextureAsync(path, 1600, 900, mtime).then(tex => {
            if (this._destroyed || !this._wsCards.has(wsActor) || gen !== st.reqGen || !tex)
                return;
            st.metaBg.set_texture(tex, GDesktopEnums.BackgroundStyle.ZOOM, null);
            st.customBgActor.visible = true;
            if (st.bg._bgManager?.backgroundActor)
                st.bg._bgManager.backgroundActor.opacity = 0;
            this._applyCardRadius(st.bg);
        }).catch(() => {});
    }

    _cleanupWorkspaceCard(wsActor) {
        const st = wsActor?._sdWsCardState;
        if (!st) return;
        delete wsActor._sdWsCardState;
        this._wsCards.delete(wsActor);
        try { st.bg?._sdOverviewAdj?.disconnectObject(st.owner); } catch (_e) {}
        try { st.bg?._stateAdjustment?.disconnectObject(st.owner); } catch (_e) {}
        try { st.bg?._bgManager?.disconnectObject(st.owner); } catch (_e) {}
        try { wsActor.disconnectObject(st.owner); } catch (_e) {}
        if (st.bg) {
            if (st.bg._bgManager?.backgroundActor) {
                try { st.bg._bgManager.backgroundActor.opacity = 255; } catch (_e) {}
            }
            delete st.bg._sdCustomBgActor;
            delete st.bg._sdOverviewAdj;
        }
        try { st.customBgActor?.destroy(); } catch (_e) {}
    }

    _refreshAllOverviewCards() {
        for (const thumb of [...this._thumbs])
            this._updateThumbnailWallpaper(thumb);
        for (const ws of [...this._wsCards])
            this._updateWorkspaceCardWallpaper(ws);
    }

    _applyWorkspaceWallpaper() {
        if (this._destroyed || !this._bgSettings) return;
        if (!this._settings.get_boolean('ws-wallpaper-enabled')) {
            // Se já aplicamos um papel de parede customizado, restaura o padrão original do GNOME
            if (this._lastApplied) {
                this._lastApplied = '';
                this._setBgUris(this._defaultLight, this._defaultDark);
            }
            return;
        }

        const ws = getActiveWorkspaceIndex();
        const prof = getWorkspaceProfile(this._settings, ws);
        const map = this._readMap();
        const raw = map[String(ws)] || map[prof] || '';
        const uri = normalizeFileUri(raw);

        if (uri) {
            try {
                const file = Gio.File.new_for_uri(uri);
                if (!file.query_exists(null))
                    return;
            } catch (_e) {
                return;
            }
            this._lastApplied = uri;
            this._setBgUris(uri, uri);
        } else if (this._lastApplied) {
            // Esta workspace não tem papel de parede próprio -> restaura o padrão do usuário
            this._lastApplied = '';
            this._setBgUris(this._defaultLight, this._defaultDark);
        }
    }

    _onExternalBgChanged() {
        if (this._destroyed || this._applying || !this._bgSettings)
            return;
        const curLight = this._bgSettings.get_string('picture-uri') || '';
        const curDark = this._bgSettings.get_string('picture-uri-dark') || '';
        // Ignora eco tardio do próprio valor que acabamos de aplicar
        if (this._lastApplied && curLight === this._lastApplied && curDark === this._lastApplied)
            return;

        if (!this._settings.get_boolean('ws-wallpaper-enabled')) {
            this._defaultLight = curLight;
            this._defaultDark = curDark;
            return;
        }

        const ws = getActiveWorkspaceIndex();
        const prof = getWorkspaceProfile(this._settings, ws);
        const map = this._readMap();
        const hasCustom = Boolean(map[String(ws)] || map[prof]);
        if (hasCustom) {
            const targetKey = map[String(ws)] ? String(ws) : prof;
            const ifaceDark = (() => {
                try { return this._ifaceSettings?.get_string('color-scheme') === 'prefer-dark'; }
                catch (_e) { return true; }
            })();
            const chosen = ifaceDark ? (curDark || curLight) : (curLight || curDark);
            // Não sobrescreve a entrada customizada se o valor for apenas o padrão original restaurado
            if (chosen && chosen !== this._defaultDark && chosen !== this._defaultLight &&
                normalizeFileUri(map[targetKey]) !== chosen) {
                map[targetKey] = chosen;
                this._lastApplied = chosen;
                this._settings.set_string('ws-wallpapers', JSON.stringify(map));
            }
        } else {
            this._defaultLight = curLight;
            this._defaultDark = curDark;
        }
    }

    _setBgUris(lightUri, darkUri) {
        if (!this._bgSettings) return;
        this._applying = true;
        try {
            if (lightUri && this._bgSettings.get_string('picture-uri') !== lightUri)
                this._bgSettings.set_string('picture-uri', lightUri);
            if (darkUri && this._bgSettings.get_string('picture-uri-dark') !== darkUri)
                this._bgSettings.set_string('picture-uri-dark', darkUri);
        } catch (e) {
            console.error(`[meny] workspaceEnv wallpaper: ${e.message}`);
        } finally {
            this._applying = false;
        }
    }

    // ── Foco Suave de Janela (Dim Inactive Windows) ────────────────────────
    _scheduleDimSync() {
        if (this._dimSyncId || this._destroyed) return;
        this._dimSyncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._dimSyncId = 0;
            if (!this._destroyed) this._syncDim();
            return GLib.SOURCE_REMOVE;
        });
    }

    _isDimmable(win) {
        if (!win || win.minimized || win.is_skip_taskbar?.())
            return false;
        const wt = win.get_window_type?.();
        if (wt !== Meta.WindowType.NORMAL && wt !== Meta.WindowType.UTILITY)
            return false;
        const appId = win.get_gtk_application_id?.() ?? '';
        if (/com\.desktop\.ding/i.test(appId))
            return false;
        return true;
    }

    _syncDim() {
        const autoOn = this._focusDimOverride && this._settings.get_boolean('ws-dim-auto-focus');
        const active = this._settings.get_boolean('ws-dim-inactive') || autoOn;
        if (this._destroyed || this._locked || this._inOverview) {
            this._clearAllDim();
            return;
        }

        // Borda luminosa adaptativa da janela ativa (pode rodar só no Focus Cinema ou sempre)
        this._focusGlow?.sync({
            focusDimActive: active,
            locked: this._locked,
            inOverview: this._inOverview,
        });

        if (!active) {
            this._clearInactiveEffects();
            return;
        }

        const focusWin = global.display.get_focus_window();
        const activeWs = global.workspace_manager.get_active_workspace();
        const pct = Math.max(5, Math.min(55, this._settings.get_int('ws-dim-opacity')));
        const desatPct = Math.max(0, Math.min(100, this._settings.get_int('ws-dim-desaturate')));
        const brightness = -(pct / 100);
        const desatFactor = desatPct / 100;

        for (const actor of global.get_window_actors()) {
            const win = actor?.meta_window;
            if (!win) continue;
            const onWs = !activeWs || win.located_on_workspace?.(activeWs);
            const shouldDim = onWs && focusWin && win !== focusWin && this._isDimmable(win);

            const existing = actor.get_effect(EFFECT_NAME);
            if (shouldDim) {
                if (existing) {
                    existing.set_brightness(brightness);
                } else {
                    const fx = new Clutter.BrightnessContrastEffect();
                    fx.set_brightness(brightness);
                    actor.add_effect_with_name(EFFECT_NAME, fx);
                }
            } else if (existing) {
                actor.remove_effect(existing);
            }

            const existingDesat = actor.get_effect(DESAT_EFFECT_NAME);
            if (shouldDim && desatFactor > 0) {
                if (existingDesat) {
                    existingDesat.set_factor(desatFactor);
                } else {
                    const dfx = new Clutter.DesaturateEffect({factor: desatFactor});
                    actor.add_effect_with_name(DESAT_EFFECT_NAME, dfx);
                }
            } else if (existingDesat) {
                actor.remove_effect(existingDesat);
            }
        }

        // Véu suave nos outros monitores sem janela focada (HazeOver multi-monitor)
        this._syncMonitorVeils(focusWin, pct);
    }

    _syncMonitorVeils(focusWin, pct) {
        const wantVeil = this._settings.get_boolean('ws-dim-other-monitors') &&
            Main.layoutManager.monitors.length > 1 && Boolean(focusWin);
        if (!wantVeil) {
            this._clearMonitorVeils();
            return;
        }
        const focusMon = focusWin.get_monitor?.() ?? -1;
        const alpha = Math.min(0.62, Math.max(0.10, (pct / 100) * 1.15));
        const activeWs = global.workspace_manager.get_active_workspace();
        // Não escurece monitores secundários que tenham janela em tela cheia (ex.: vídeo)
        const fullscreenMons = new Set();
        for (const actor of global.get_window_actors()) {
            const w = actor?.meta_window;
            if (!w || w.minimized || !w.is_fullscreen?.()) continue;
            if (activeWs && !w.located_on_workspace?.(activeWs)) continue;
            fullscreenMons.add(w.get_monitor?.() ?? -1);
        }
        const liveIndices = new Set();

        for (const mon of Main.layoutManager.monitors) {
            if (mon.index === focusMon || fullscreenMons.has(mon.index)) continue;
            liveIndices.add(mon.index);
            let veil = this._monVeils.get(mon.index);
            if (!veil) {
                veil = new St.Widget({
                    reactive: false,
                    x: mon.x,
                    y: mon.y,
                    width: mon.width,
                    height: mon.height,
                    opacity: 0,
                });
                Main.layoutManager.uiGroup.insert_child_above(veil, global.window_group);
                this._monVeils.set(mon.index, veil);
                veil.style = `background-color: rgba(0, 0, 0, ${alpha.toFixed(2)});`;
                veil.visible = true;
                veil.ease({
                    opacity: 255,
                    duration: 180,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                veil.set_position(mon.x, mon.y);
                veil.set_size(mon.width, mon.height);
                veil.style = `background-color: rgba(0, 0, 0, ${alpha.toFixed(2)});`;
                veil.visible = true;
            }
        }

        for (const [idx, veil] of [...this._monVeils.entries()]) {
            if (!liveIndices.has(idx)) {
                this._monVeils.delete(idx);
                try { veil.destroy(); } catch (_e) {}
            }
        }
    }

    _clearMonitorVeils() {
        for (const [, veil] of [...this._monVeils.entries()]) {
            try { veil.destroy(); } catch (_e) {}
        }
        this._monVeils.clear();
    }

    _clearInactiveEffects() {
        this._clearMonitorVeils();
        for (const actor of global.get_window_actors()) {
            try {
                const fx = actor?.get_effect?.(EFFECT_NAME);
                if (fx) actor.remove_effect(fx);
                const dfx = actor?.get_effect?.(DESAT_EFFECT_NAME);
                if (dfx) actor.remove_effect(dfx);
            } catch (_e) {}
        }
    }

    _clearAllDim() {
        this._focusGlow?.hide();
        this._clearInactiveEffects();
    }

    destroy() {
        this._destroyed = true;
        this._unbindDimKey();
        if (this._dimSyncId) {
            GLib.source_remove(this._dimSyncId);
            this._dimSyncId = 0;
        }
        this._unpatchOverviewLayout();
        this._unpatchOverviewThumbnails();
        this._syncOverviewSearch(false);
        this._clearAllDim();
        try { this._focusGlow?.destroy(); } catch (_e) {}
        this._focusGlow = null;
        // Restaura os papéis de parede originais do usuário ao desativar/reconstruir a extensão
        if (this._lastApplied && this._bgSettings) {
            this._lastApplied = '';
            this._setBgUris(this._defaultLight, this._defaultDark);
        }
        try { global.workspace_manager.disconnectObject(this); } catch (_e) {}
        try { global.display.disconnectObject(this); } catch (_e) {}
        try { global.window_group.disconnectObject(this); } catch (_e) {}
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { St.ThemeContext.get_for_stage(global.stage).disconnectObject(this); } catch (_e) {}
        try { this._bgSettings?.disconnectObject(this); } catch (_e) {}
        try { this._settings.disconnectObject(this); } catch (_e) {}
        this._bgSettings = null;
        this._ifaceSettings = null;
    }
}
