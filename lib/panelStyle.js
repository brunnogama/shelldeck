// Estilo da barra superior: fundo transparente (sólido quando uma janela
// encosta), cor que acompanha o papel de parede/janela e espaçamento entre os
// itens. Une as ideias do Panel Color Matcher e do Transparent Top Bar Tweaks.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {getLiquidGlassAccent} from './blur.js';
import {getHwProfile} from './hwProfile.js';

const KEYS = ['bar-mode', 'bar-opacity', 'bar-solid-near-windows', 'bar-color-transparent-free', 'bar-text',
    'bar-shadow', 'bar-hide-activities', 'bar-autohide', 'bar-scroll-workspaces', 'spacing-enabled', 'spacing-px', 'spacing-all-items'];

function luminance({r, g, b}) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

export class PanelStyle {
    constructor(settings) {
        this._settings = settings;
        this._timeoutId = 0;
        this._colorTimeoutId = 0;
        this._color = null;
        this._lastSampleKey = null;
        this._lastSampleAt = 0;
        this._sampling = false;
        this._cssText = null;
        this._loaded = false;
        this._file = null;
        this._dir = null;
        this._activitiesHidden = false;
        this._origActVisible = null;
        this._origActContainerVisible = null;
        this._topSensor = null;
        this._panelHidden = false;
        this._panelHovered = false;
        this._autoHideTimerId = 0;
        this._panelHoverWired = false;
        this._strutDisabled = false;
        this._panelScrollSigId = 0;
        this._lastBarScrollMs = 0;
    }

    enable() {
        const dir = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_cache_dir(), 'meny']));
        try {
            dir.make_directory_with_parents(null);
        } catch (_e) {
            // já existe
        }
        this._dir = dir;
        this._version = 0;

        this._settings.connectObject(...KEYS.flatMap(k => [`changed::${k}`, () => this._refresh()]), this);
        global.display.connectObject(
            'focus-window', () => this._schedule(),
            'in-fullscreen-changed', () => this._schedule(),
            this);
        global.window_manager.connectObject(
            'destroy', () => this._schedule(),
            'minimize', () => this._schedule(),
            'unminimize', () => this._schedule(),
            'size-changed', () => this._schedule(),
            'switch-workspace', () => this._schedule(),
            'map', () => this._schedule(),
            this);
        Main.overview.connectObject(
            'showing', () => this._schedule(),
            'hidden', () => this._schedule(),
            this);
        Main.sessionMode.connectObject('updated', () => this._schedule(), this);
        Main.layoutManager.connectObject('monitors-changed', () => this._layoutTopSensor(), this);
        this._panelScrollSigId = Main.panel.connect('scroll-event', (_p, ev) => this._onPanelScroll(ev));
        // no login a cor da barra não pode ser lida enquanto a tela ainda está aparecendo:
        // refaz a leitura quando o Shell termina de iniciar
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._afterStartup(), this);
        else
            this._afterStartup();
        this._refresh();
    }

    _afterStartup() {
        // Reavalia em intervalos espaçados após o login para capturar apps que iniciam na bandeja
        // sem disparar capturas de tela a cada 2s durante 1 minuto inteiro.
        this._bootIds = [];
        for (const secs of [2, 6, 15]) {
            const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, secs, () => {
                this._bootIds = this._bootIds.filter(x => x !== id);
                if (this._dir)
                    this._update();
                return GLib.SOURCE_REMOVE;
            });
            this._bootIds.push(id);
        }
    }

    _mode() {
        return this._settings.get_string('bar-mode');
    }

    _refresh() {
        this._writeStylesheet();
        this._update();
    }

    refreshAccent() {
        if (this._mode() === 'ilhas')
            this._writeStylesheet();
    }

    _schedule() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._timeoutId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        this._update();
    }

    _update() {
        if (!this._settings || !Main.panel?.get_stage())
            return;
        const panel = Main.panel;
        if (this._locked || Main.sessionMode.isLocked) {
            this._clearIslands();
            this._teardownAutoHide();
            panel.add_style_class_name('meny-bar-transparent');
            panel.remove_style_class_name('meny-bar-colored');
            panel.remove_style_class_name('meny-bar-colored-light');
            panel.remove_style_class_name('meny-bar-colored-dark');
            panel.set_style(null);
            return;
        }
        this._syncActivitiesVisibility();
        const mode = this._mode();
        const autoHide = Boolean(this._settings.get_boolean('bar-autohide'));
        const inOverview = panel.has_style_pseudo_class('overview') || Main.overview.visible;
        const needNear = mode !== 'padrao' || autoHide;
        const near = (!needNear || Main.layoutManager._startingUp) ? false : this._windowNear();

        this._syncAutoHide(near, inOverview);

        if (mode === 'padrao') {
            this._clearIslands();
            panel.remove_style_class_name('meny-bar-transparent');
            panel.remove_style_class_name('meny-bar-colored');
            panel.remove_style_class_name('meny-bar-colored-light');
            panel.remove_style_class_name('meny-bar-colored-dark');
            panel.set_style(null);
            return;
        }

        if (mode === 'ilhas') {
            panel.remove_style_class_name('meny-bar-transparent');
            panel.remove_style_class_name('meny-bar-colored');
            panel.remove_style_class_name('meny-bar-colored-light');
            panel.remove_style_class_name('meny-bar-colored-dark');
            panel.set_style(null);
            if (!inOverview && !near) {
                panel.add_style_class_name('meny-bar-islands');
                for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
                    if (!box) continue;
                    const hasVis = box.get_children().some(c => c.visible);
                    if (hasVis)
                        box.add_style_class_name('meny-island-pill');
                    else
                        box.remove_style_class_name('meny-island-pill');
                }
            } else {
                this._clearIslands();
            }
            return;
        }

        this._clearIslands();

        // durante o início da sessão nenhuma janela conta como "encostada" (evita barra escura no login)
        const solidSetting = this._settings.get_boolean('bar-solid-near-windows');
        let transparent;
        let colored = false;

        if (mode === 'transparente') {
            transparent = inOverview || !solidSetting || !near;
        } else {
            // modo "cor": livre = transparente (se ligado); janela encostada = cor dela
            const freeTransparent = this._settings.get_boolean('bar-color-transparent-free');
            transparent = inOverview || (freeTransparent && !near);
            colored = !transparent;
        }

        if (transparent)
            panel.add_style_class_name('meny-bar-transparent');
        else
            panel.remove_style_class_name('meny-bar-transparent');
        if (colored) {
            panel.add_style_class_name('meny-bar-colored');
            this._applyInlineColor();
            this._sampleColor();
        } else {
            panel.remove_style_class_name('meny-bar-colored');
            panel.remove_style_class_name('meny-bar-colored-light');
            panel.remove_style_class_name('meny-bar-colored-dark');
            panel.set_style(null);
        }
    }

    // alguma janela visível encosta na barra?
    _windowNear() {
        if (!Main.sessionMode.hasWindows)
            return false;
        const ws = global.workspace_manager.get_active_workspace();
        const panelBottom = Main.panel.get_transformed_position()[1] + Main.panel.get_height();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        return ws.list_windows().some(w =>
            w.is_on_primary_monitor() && w.showing_on_its_workspace() && !w.is_hidden() &&
            [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG].includes(w.get_window_type()) &&
            !w.is_skip_taskbar() && w.get_frame_rect().height > 80 &&
            (w.get_compositor_private()?.visible ?? true) &&
            w.get_frame_rect().y < panelBottom + 5 * scale);
    }

    // ---- modo "cor": amostra o que está logo abaixo da barra ----
    _sampleColor() {
        if (this._colorTimeoutId)
            GLib.source_remove(this._colorTimeoutId);
        const delayMs = getHwProfile().colorSampleDebounceMs ?? 600;
        this._colorTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._colorTimeoutId = 0;
            this._doSample().catch(e => console.error(`[meny] cor da barra: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyInlineColor() {
        const panel = Main.panel;
        if (!panel || !this._color || !panel.has_style_class_name('meny-bar-colored'))
            return;
        const c = this._color;
        const scheme = this._settings?.get_string('bar-text') ?? 'auto';
        const useDarkText = scheme === 'escuro' || (scheme !== 'claro' && luminance(c) > 128);
        panel.set_style(`background-color: rgb(${c.r}, ${c.g}, ${c.b});`);
        if (useDarkText) {
            panel.add_style_class_name('meny-bar-colored-dark');
            panel.remove_style_class_name('meny-bar-colored-light');
        } else {
            panel.add_style_class_name('meny-bar-colored-light');
            panel.remove_style_class_name('meny-bar-colored-dark');
        }
    }

    async _pixelFrom(texture, scale, x, y) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        const pixbuf = await Shell.Screenshot.composite_to_stream(
            texture, x * scale, y * scale, 1, 1, scale, null, 0, 0, 1, stream);
        const px = pixbuf.get_pixels();
        return {r: px[0], g: px[1], b: px[2]};
    }

    async _doSample() {
        if (this._sampling || this._mode() !== 'cor' || !Main.panel.has_style_class_name('meny-bar-colored'))
            return;
        if (Main.layoutManager._startingUp)
            return;

        // Evita capturar o stage inteiro novamente se a mesma janela acabou de ser amostrada
        const fw = global.display.focus_window;
        const wsIdx = global.workspace_manager.get_active_workspace_index();
        const sampleKey = `${wsIdx}:${fw?.get_id?.() ?? 0}:${fw?.get_wm_class?.() ?? ''}`;
        const now = GLib.get_monotonic_time();
        if (this._color && sampleKey === this._lastSampleKey && (now - this._lastSampleAt) < 2_500_000)
            return;

        this._sampling = true;
        try {
            const monitor = global.display.get_monitor_geometry(global.display.get_primary_monitor());
            const y = monitor.y + Main.panel.height + 3;
            const shot = new Shell.Screenshot();
            const [content, scale] = await shot.screenshot_stage_to_content();
            const texture = content.get_texture();
            const [c1, c2] = await Promise.all([
                this._pixelFrom(texture, scale, monitor.x + Math.floor(monitor.width * 0.25), y),
                this._pixelFrom(texture, scale, monitor.x + Math.floor(monitor.width * 0.75), y),
            ]);
            // com uma janela em meia-tela, escolhe o lado mais claro/escuro
            const dist = c => Math.abs(c.r - 155) + Math.abs(c.g - 155) + Math.abs(c.b - 155);
            const next = dist(c1) > dist(c2) ? c1 : c2;
            this._lastSampleKey = sampleKey;
            this._lastSampleAt = GLib.get_monotonic_time();
            if (this._color &&
                Math.abs(this._color.r - next.r) < 6 &&
                Math.abs(this._color.g - next.g) < 6 &&
                Math.abs(this._color.b - next.b) < 6)
                return;
            this._color = next;
            this._applyInlineColor();
        } finally {
            this._sampling = false;
        }
    }

    // ---- folha de estilo gerada ----
    _css() {
        const s = this._settings;
        const mode = this._mode();
        const parts = [];

        if (s.get_boolean('spacing-enabled')) {
            const px = s.get_int('spacing-px');
            const sel = s.get_boolean('spacing-all-items') ? '#panel .panel-button' : '#panel .painel-applet';
            parts.push(`${sel} { -minimum-hpadding: ${px}px; -natural-hpadding: ${px}px; }`);
        }

        const scheme = s.get_string('bar-text');
        const shadow = s.get_boolean('bar-shadow');
        const light = 'rgba(255, 255, 255, 0.95)';
        const dark = 'rgba(0, 0, 0, 0.88)';

        if (mode === 'transparente' || mode === 'cor') {
            const alpha = (s.get_int('bar-opacity') / 100).toFixed(2);
            const fg = scheme === 'escuro' ? dark : light;
            const sh = shadow ? (scheme === 'escuro' ? '0 1px 2px rgba(255,255,255,0.28)' : '0 1px 2px rgba(0,0,0,0.22)') : 'none';
            const ish = shadow ? (scheme === 'escuro' ? '0 1px 2px rgba(255,255,255,0.28)' : '0 1px 2px rgba(0,0,0,0.22)') : 'none';
            parts.push(`
#panel.meny-bar-transparent { background-color: rgba(0, 0, 0, ${alpha}); box-shadow: none; transition-duration: 200ms; }
#panel.meny-bar-transparent:overview { background-color: transparent; }
#panel.meny-bar-transparent .panel-button, #panel.meny-bar-transparent .panel-button StLabel,
#panel.meny-bar-transparent .clock { color: ${fg}; text-shadow: ${sh}; }
#panel.meny-bar-transparent .system-status-icon, #panel.meny-bar-transparent .popup-menu-arrow,
#panel.meny-bar-transparent .painel-applet .panel-status-indicators-box StIcon { color: ${fg}; icon-shadow: ${ish}; -st-icon-style: symbolic; }
#panel.meny-bar-transparent:overview .panel-button, #panel.meny-bar-transparent:overview .panel-button StLabel,
#panel.meny-bar-transparent:overview .system-status-icon,
#panel.meny-bar-transparent:overview .painel-applet .panel-status-indicators-box StIcon { color: white; text-shadow: none; icon-shadow: none; -st-icon-style: symbolic; }`);
        }
        if (mode === 'ilhas') {
            const fg = scheme === 'escuro' ? dark : light;
            const acc = getLiquidGlassAccent();
            const borderCol = acc
                ? `rgba(${Math.round((0.55 + 0.45 * acc[0]) * 255)}, ${Math.round((0.55 + 0.45 * acc[1]) * 255)}, ${Math.round((0.55 + 0.45 * acc[2]) * 255)}, 0.28)`
                : 'rgba(255, 255, 255, 0.16)';
            const pillBg = scheme === 'escuro' ? 'rgba(245, 247, 252, 0.78)' : 'rgba(18, 22, 30, 0.70)';
            parts.push(`
#panel.meny-bar-islands {
    background-color: transparent;
    box-shadow: none;
    padding: 0 10px;
    transition-duration: 200ms;
}
#panel.meny-bar-islands .meny-island-pill {
    background-color: ${pillBg};
    border: 1px solid ${borderCol};
    border-radius: 99px;
    margin: 2px 0;
    padding: 0 6px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
    transition-duration: 200ms;
}
#panel.meny-bar-islands .panel-button, #panel.meny-bar-islands .panel-button StLabel,
#panel.meny-bar-islands .clock { color: ${fg}; text-shadow: none; }
#panel.meny-bar-islands .system-status-icon, #panel.meny-bar-islands .popup-menu-arrow,
#panel.meny-bar-islands .painel-applet .panel-status-indicators-box StIcon { color: ${fg}; icon-shadow: none; -st-icon-style: symbolic; }`);
        }
        if (mode === 'cor') {
            // Regras estáticas para texto claro/escuro — a cor de fundo é aplicada via set_style()
            // no #panel sem recarregar o stylesheet global do GNOME Shell a cada troca de janela.
            parts.push(`
#panel.meny-bar-colored-light .panel-button, #panel.meny-bar-colored-light .panel-button StLabel, #panel.meny-bar-colored-light .clock,
#panel.meny-bar-colored-light .system-status-icon, #panel.meny-bar-colored-light .popup-menu-arrow,
#panel.meny-bar-colored-light .painel-applet .panel-status-indicators-box StIcon { color: ${light}; text-shadow: none; icon-shadow: none; -st-icon-style: symbolic; }
#panel.meny-bar-colored-light .workspace-dot { background-color: ${light}; }
#panel.meny-bar-colored-dark .panel-button, #panel.meny-bar-colored-dark .panel-button StLabel, #panel.meny-bar-colored-dark .clock,
#panel.meny-bar-colored-dark .system-status-icon, #panel.meny-bar-colored-dark .popup-menu-arrow,
#panel.meny-bar-colored-dark .painel-applet .panel-status-indicators-box StIcon { color: ${dark}; text-shadow: none; icon-shadow: none; -st-icon-style: symbolic; }
#panel.meny-bar-colored-dark .workspace-dot { background-color: ${dark}; }
#panel.meny-bar-colored:overview { background-color: transparent; }`);
        }
        if (!shadow) {
            parts.push(`
#panel .panel-button, #panel .panel-button StLabel, #panel .clock { text-shadow: none; }
#panel .system-status-icon, #panel .popup-menu-arrow, #panel .painel-applet StIcon { icon-shadow: none; }`);
        }
        return parts.join('\n');
    }

    // O tema do GNOME guarda em cache o conteúdo por caminho de arquivo; usar um
    // nome novo a cada mudança garante que a alteração apareça na hora.
    _writeStylesheet() {
        if (!this._dir)
            return;
        const text = this._css();
        if (text === this._cssText)
            return;
        const theme = St.ThemeContext.get_for_stage(global.stage).get_theme();
        if (this._loaded && this._file) {
            theme.unload_stylesheet(this._file);
            try {
                this._file.delete(null);
            } catch (_e) {
                // já apagado
            }
            this._loaded = false;
        }
        this._cssText = text;
        if (!text)
            return;
        this._file = this._dir.get_child(`bar-${GLib.get_monotonic_time()}-${++this._version}.css`);
        this._file.replace_contents(new TextEncoder().encode(text), null, false,
            Gio.FileCreateFlags.NONE, null);
        theme.load_stylesheet(this._file);
        this._loaded = true;
    }

    disable() {
        for (const id of [this._timeoutId, this._colorTimeoutId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._timeoutId = this._colorTimeoutId = 0;
        this._settings.disconnectObject(this);
        if (this._warmId)
            GLib.source_remove(this._warmId);
        this._warmId = 0;
        for (const id of this._bootIds ?? [])
            GLib.source_remove(id);
        this._bootIds = [];
        Main.layoutManager.disconnectObject(this);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        Main.panel.remove_style_class_name('meny-bar-transparent');
        Main.panel.remove_style_class_name('meny-bar-colored');
        Main.panel.remove_style_class_name('meny-bar-colored-light');
        Main.panel.remove_style_class_name('meny-bar-colored-dark');
        Main.panel.set_style(null);
        this._clearIslands();
        this._teardownAutoHide();
        if (this._panelScrollSigId) {
            try { Main.panel.disconnect(this._panelScrollSigId); } catch (_e) {}
            this._panelScrollSigId = 0;
        }
        this._restoreActivitiesVisibility();
        if (this._loaded && this._file) {
            St.ThemeContext.get_for_stage(global.stage).get_theme().unload_stylesheet(this._file);
            try {
                this._file.delete(null);
            } catch (_e) {
                // já apagado
            }
        }
        this._loaded = false;
        this._cssText = null;
        this._file = null;
        this._dir = null;
    }

    _syncActivitiesVisibility() {
        const act = Main.panel?.statusArea?.activities;
        if (!act)
            return;
        const hide = Boolean(this._settings?.get_boolean('bar-hide-activities'));
        if (hide) {
            if (!this._activitiesHidden) {
                this._origActVisible = act.visible;
                this._origActContainerVisible = act.container ? act.container.visible : null;
            }
            act.visible = false;
            if (act.container)
                act.container.visible = false;
            this._activitiesHidden = true;
        } else if (this._activitiesHidden) {
            this._restoreActivitiesVisibility();
        }
    }

    _restoreActivitiesVisibility() {
        if (!this._activitiesHidden)
            return;
        this._activitiesHidden = false;
        const origAct = this._origActVisible ?? true;
        const origCont = this._origActContainerVisible ?? true;
        this._origActVisible = null;
        this._origActContainerVisible = null;
        const act = Main.panel?.statusArea?.activities;
        if (!act)
            return;
        act.visible = origAct;
        if (act.container)
            act.container.visible = origCont;
    }

    _clearIslands() {
        const panel = Main.panel;
        if (!panel)
            return;
        panel.remove_style_class_name('meny-bar-islands');
        for (const box of [panel._leftBox, panel._centerBox, panel._rightBox]) {
            if (box)
                box.remove_style_class_name('meny-island-pill');
        }
    }

    _setPanelStrutEnabled(enabled) {
        const lm = Main.layoutManager;
        const pBox = lm?.panelBox;
        if (!lm || !pBox || !Array.isArray(lm._trackedActors))
            return;
        const rec = lm._trackedActors.find(a => a.actor === pBox);
        if (!rec)
            return;
        if (enabled && this._strutDisabled) {
            rec.affectsStruts = true;
            this._strutDisabled = false;
            lm._queueUpdateRegions?.();
        } else if (!enabled && !this._strutDisabled) {
            rec.affectsStruts = false;
            this._strutDisabled = true;
            lm._queueUpdateRegions?.();
        }
    }

    _ensureAutoHideWired() {
        this._setPanelStrutEnabled(false);
        if (!this._topSensor) {
            this._topSensor = new St.Widget({
                reactive: true,
                can_focus: false,
                visible: false,
                opacity: 0,
            });
            this._topSensor.connect('enter-event', () => {
                this._panelHovered = true;
                this._cancelAutoHideTimer();
                this._setPanelHidden(false);
                // Checagem de segurança caso o ponteiro saia antes de disparar leave-event no painel
                this._scheduleAutoHideCheck(900);
                return Clutter.EVENT_PROPAGATE;
            });
            Main.layoutManager.addChrome(this._topSensor, {affectsStruts: false, trackFullscreen: false});
            this._layoutTopSensor();
        }
        if (!this._panelHoverWired && Main.panel) {
            this._panelHoverWired = true;
            Main.panel.connectObject(
                'enter-event', () => {
                    this._panelHovered = true;
                    this._cancelAutoHideTimer();
                    return Clutter.EVENT_PROPAGATE;
                },
                'leave-event', () => {
                    this._panelHovered = false;
                    this._scheduleAutoHideCheck(360);
                    return Clutter.EVENT_PROPAGATE;
                },
                this
            );
        }
    }

    _layoutTopSensor() {
        if (!this._topSensor)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        this._topSensor.set_position(mon.x, mon.y);
        this._topSensor.set_size(mon.width, 2);
    }

    _cancelAutoHideTimer() {
        if (this._autoHideTimerId) {
            GLib.source_remove(this._autoHideTimerId);
            this._autoHideTimerId = 0;
        }
    }

    _isPointerOverPanel() {
        try {
            const [px, py] = global.get_pointer();
            const mon = Main.layoutManager.primaryMonitor;
            if (!mon)
                return false;
            return px >= mon.x && px <= mon.x + mon.width &&
                py >= mon.y && py <= mon.y + Math.max(28, Main.panel?.height || 32) + 4;
        } catch (_e) {
            return false;
        }
    }

    _scheduleAutoHideCheck(delayMs = 360) {
        this._cancelAutoHideTimer();
        if (!this._settings?.get_boolean('bar-autohide') || this._locked || Main.sessionMode.isLocked)
            return;
        this._autoHideTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._autoHideTimerId = 0;
            if (!this._settings || !Main.panel?.get_stage())
                return GLib.SOURCE_REMOVE;
            const menuOpen = Boolean(Main.panel?.menuManager?.activeMenu);
            if (menuOpen) {
                // Reagenda enquanto algum menu da barra estiver aberto para ocultar assim que fechar
                this._scheduleAutoHideCheck(450);
                return GLib.SOURCE_REMOVE;
            }
            if (this._panelHovered) {
                if (this._isPointerOverPanel()) {
                    // Continua acompanhando até o ponteiro sair (mesmo sem leave-event)
                    this._scheduleAutoHideCheck(450);
                    return GLib.SOURCE_REMOVE;
                }
                this._panelHovered = false;
            }
            const near = Main.layoutManager._startingUp ? false : this._windowNear();
            const inOverview = Main.panel.has_style_pseudo_class('overview') || Main.overview.visible;
            this._syncAutoHide(near, inOverview);
            return GLib.SOURCE_REMOVE;
        });
    }

    _syncAutoHide(near, inOverview) {
        const enabled = Boolean(this._settings?.get_boolean('bar-autohide')) && !this._locked && !Main.sessionMode.isLocked;
        if (!enabled) {
            this._teardownAutoHide();
            return;
        }
        this._ensureAutoHideWired();
        const menuOpen = Boolean(Main.panel?.menuManager?.activeMenu);
        if (menuOpen) {
            this._setPanelHidden(false);
            this._scheduleAutoHideCheck(450);
            return;
        }
        const shouldHide = Boolean(near && !inOverview && !this._panelHovered);
        this._setPanelHidden(shouldHide);
    }

    _setPanelHidden(hide) {
        const pBox = Main.layoutManager?.panelBox;
        if (!pBox)
            return;
        const inFullscreen = Boolean(Main.layoutManager?.primaryMonitor?.inFullscreen);
        if (this._topSensor)
            this._topSensor.visible = hide && !inFullscreen;
        if (this._panelHidden === hide)
            return;
        this._panelHidden = hide;

        const targetY = hide ? -(Math.max(24, Main.panel?.height || 32) + 4) : 0;
        const targetOp = hide ? 0 : 255;

        let anim = true;
        try {
            const st = St.Settings.get();
            anim = st.enable_animations &&
                !(St.ReducedMotion && st.reduced_motion === St.ReducedMotion.REDUCE);
        } catch (_e) {}

        pBox.remove_all_transitions();
        if (anim) {
            pBox.ease({
                translation_y: targetY,
                opacity: targetOp,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            pBox.translation_y = targetY;
            pBox.opacity = targetOp;
        }
    }

    _teardownAutoHide() {
        this._cancelAutoHideTimer();
        this._panelHovered = false;
        this._setPanelStrutEnabled(true);
        if (this._panelHoverWired && Main.panel) {
            try { Main.panel.disconnectObject(this); } catch (_e) {}
            this._panelHoverWired = false;
        }
        if (this._topSensor) {
            try { Main.layoutManager.removeChrome(this._topSensor); } catch (_e) {}
            try { this._topSensor.destroy(); } catch (_e) {}
            this._topSensor = null;
        }
        const pBox = Main.layoutManager?.panelBox;
        if (pBox && this._panelHidden) {
            pBox.remove_all_transitions();
            pBox.translation_y = 0;
            pBox.opacity = 255;
        }
        this._panelHidden = false;
    }

    _onPanelScroll(ev) {
        if (this._locked || Main.sessionMode.isLocked || Main.overview.visible)
            return Clutter.EVENT_PROPAGATE;
        if (!this._settings?.get_boolean('bar-scroll-workspaces'))
            return Clutter.EVENT_PROPAGATE;
        const target = global.stage.get_event_actor(ev);
        if (target !== Main.panel &&
            target !== Main.panel._leftBox &&
            target !== Main.panel._centerBox &&
            target !== Main.panel._rightBox)
            return Clutter.EVENT_PROPAGATE;

        const dir = ev.get_scroll_direction();
        let d = 0;
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT)
            d = -1;
        else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT)
            d = 1;
        else if (dir === Clutter.ScrollDirection.SMOOTH) {
            const [, dy] = ev.get_scroll_delta();
            if (Math.abs(dy) > 0.2)
                d = dy > 0 ? 1 : -1;
        }
        if (!d)
            return Clutter.EVENT_PROPAGATE;
        const now = Date.now();
        if (now - this._lastBarScrollMs < 210)
            return Clutter.EVENT_STOP;
        this._lastBarScrollMs = now;

        const wm = global.workspace_manager;
        const cur = wm.get_active_workspace_index();
        const next = Math.max(0, Math.min(wm.n_workspaces - 1, cur + d));
        if (next !== cur)
            wm.get_workspace_by_index(next)?.activate(global.get_current_time());
        return Clutter.EVENT_STOP;
    }
}
