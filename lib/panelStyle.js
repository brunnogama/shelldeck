// Estilo da barra superior: fundo transparente (sólido quando uma janela
// encosta), cor que acompanha o papel de parede/janela e espaçamento entre os
// itens. Une as ideias do Panel Color Matcher e do Transparent Top Bar Tweaks.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const KEYS = ['bar-mode', 'bar-opacity', 'bar-solid-near-windows', 'bar-color-transparent-free', 'bar-text',
    'bar-shadow', 'spacing-enabled', 'spacing-px', 'spacing-all-items'];

function luminance({r, g, b}) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

export class PanelStyle {
    constructor(settings) {
        this._settings = settings;
        this._timeoutId = 0;
        this._colorTimeoutId = 0;
        this._color = null;
        this._cssText = null;
        this._loaded = false;
        this._file = null;
        this._dir = null;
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
        // no login a cor da barra não pode ser lida enquanto a tela ainda está aparecendo:
        // refaz a leitura quando o Shell termina de iniciar
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', () => this._afterStartup(), this);
        else
            this._afterStartup();
        this._refresh();
    }

    _afterStartup() {
        // apps que abrem uma janela no login e depois se escondem na bandeja não avisam o Shell de forma
        // que o Meny perceba: reavalia a cada 2 s no primeiro minuto
        let n = 0;
        this._warmId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            if (!this._dir) {
                this._warmId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._update();
            if (++n >= 30) {
                this._warmId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._bootIds = [];
        for (const secs of [1, 3, 6]) {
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
            panel.add_style_class_name('meny-bar-transparent');
            panel.remove_style_class_name('meny-bar-colored');
            return;
        }
        const mode = this._mode();
        if (mode === 'padrao') {
            panel.remove_style_class_name('meny-bar-transparent');
            panel.remove_style_class_name('meny-bar-colored');
            return;
        }

        // durante o início da sessão nenhuma janela conta como "encostada" (evita barra escura no login)
        const near = Main.layoutManager._startingUp ? false : this._windowNear();
        const inOverview = panel.has_style_pseudo_class('overview') || Main.overview.visible;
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
        if (colored)
            panel.add_style_class_name('meny-bar-colored');
        else
            panel.remove_style_class_name('meny-bar-colored');

        if (colored)
            this._sampleColor();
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
        this._colorTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._colorTimeoutId = 0;
            this._doSample().catch(e => console.error(`[meny] cor da barra: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _pixelFrom(texture, scale, x, y) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        const pixbuf = await Shell.Screenshot.composite_to_stream(
            texture, x * scale, y * scale, 1, 1, scale, null, 0, 0, 1, stream);
        const px = pixbuf.get_pixels();
        return {r: px[0], g: px[1], b: px[2]};
    }

    async _doSample() {
        if (this._mode() !== 'cor' || !Main.panel.has_style_class_name('meny-bar-colored'))
            return;
        if (Main.layoutManager._startingUp)
            return;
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
        this._color = dist(c1) > dist(c2) ? c1 : c2;
        this._writeStylesheet();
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
        if (mode === 'cor' && this._color) {
            const c = this._color;
            const bg = `rgb(${c.r}, ${c.g}, ${c.b})`;
            const fg = scheme === 'claro' ? light : scheme === 'escuro' ? dark
                : (luminance(c) > 128 ? dark : light);
            parts.push(`
#panel.meny-bar-colored { background-color: ${bg}; }
#panel.meny-bar-colored .panel-button, #panel.meny-bar-colored .panel-button StLabel, #panel.meny-bar-colored .clock,
#panel.meny-bar-colored .system-status-icon, #panel.meny-bar-colored .popup-menu-arrow,
#panel.meny-bar-colored .painel-applet .panel-status-indicators-box StIcon { color: ${fg}; text-shadow: none; icon-shadow: none; -st-icon-style: symbolic; }
#panel.meny-bar-colored .workspace-dot { background-color: ${fg}; }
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
        Main.panel.remove_style_class_name('meny-bar-transparent');
        Main.panel.remove_style_class_name('meny-bar-colored');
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
}
