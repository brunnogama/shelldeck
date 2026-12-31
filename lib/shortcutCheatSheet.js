// Cheat Sheet de Atalhos Visíveis (Onda 5 — Item 26):
// - Mostra todos os atalhos ativos do ShellDeck lidos dinamicamente do GSettings
// - Acionável por atalho dedicado (Super+Shift+?) ou segurando Super por ~900ms (opt-in)
// - Filtro instantâneo ao digitar e clique em qualquer item para executar a ação na hora
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {getMotionTokens} from './motion.js';

const SHORTCUT_CATALOG = [
    // Navegação & Launcher
    {cat: 'Navegação & Launcher', key: 'palette-shortcut', label: 'Paleta de Comandos (Spotlight)', run: sd => sd?.palette?.toggle?.()},
    {cat: 'Navegação & Launcher', key: 'radial-menu-shortcut', label: 'Menu Radial sob o cursor', run: sd => sd?.radialMenu?.toggle?.()},
    {cat: 'Navegação & Launcher', key: 'side-panel-shortcut', label: 'Painel Lateral', run: sd => sd?.toggleSidePanel?.()},
    {cat: 'Navegação & Launcher', key: 'drop-shelf-shortcut', label: 'Prateleira de Arquivos (Drop Shelf)', run: sd => sd?.dropShelf?.toggle?.()},
    {cat: 'Navegação & Launcher', key: 'cheatsheet-shortcut', label: 'Cheat Sheet de Atalhos', run: sd => sd?.cheatSheet?.toggle?.()},
    // Janelas & Foco
    {cat: 'Janelas & Foco', key: 'ws-dim-shortcut', label: 'Ligar / Desligar Focus Cinema', run: (_sd, s) => s.set_boolean('ws-dim-inactive', !s.get_boolean('ws-dim-inactive'))},
    {cat: 'Janelas & Foco', key: 'scratchpad-shortcut', label: 'Gaveta Scratchpad (Quake-Style)', run: sd => sd?.scratchpad?.toggle?.()},
    {cat: 'Janelas & Foco', key: 'window-pin-shortcut', label: 'Fixar / Desfixar janela no topo', run: sd => sd?.windowPinPip?.toggleActiveWindowPin?.()},
    {cat: 'Janelas & Foco', key: 'region-pip-shortcut', label: 'Recortar região em PiP ao vivo', run: sd => sd?.windowPinPip?.startRegionPip?.()},
    {cat: 'Janelas & Foco', key: 'edge-stash-shortcut', label: 'Guardar / Restaurar janela na borda', run: sd => sd?.edgeStash?.toggleFocusedWindow?.()},
    // Captura & Ferramentas
    {cat: 'Captura & Ferramentas', key: 'smart-print-key', isString: true, label: 'Captura Inteligente (Print + OCR)', run: sd => sd?.smartPrint?.start?.()},
    {cat: 'Captura & Ferramentas', key: 'spotlight-shortcut', label: 'Holofote de Tela & Laser', run: sd => sd?.screenSpotlight?.toggle?.()},
    {cat: 'Captura & Ferramentas', key: 'clipboard-shortcut', label: 'Histórico da Área de Transferência', run: sd => sd?.manager?.applets?.find(a => a.appletId === 'clipboard')?.menu?.toggle?.()},
    // Áudio & Sistema
    {cat: 'Áudio & Sistema', key: 'audio-mic-mute-shortcut', label: 'Silenciar / Ativar microfone', run: sd => sd?.audioDeck?.toggleMicMute?.()},
    {cat: 'Áudio & Sistema', key: 'audio-deck-shortcut', label: 'Abrir Audio Deck (Mixer)', run: sd => sd?.manager?.applets?.find(a => a.appletId === 'sound')?.menu?.toggle?.()},
];

function prettyAccel(raw) {
    return String(raw || '')
        .replace(/<Super>/gi, 'Super + ')
        .replace(/<Primary>|<Control>/gi, 'Ctrl + ')
        .replace(/<Shift>/gi, 'Shift + ')
        .replace(/<Alt>/gi, 'Alt + ')
        .replace(/\bquestion\b/i, '?')
        .replace(/\bspace\b/i, 'Espaço')
        .replace(/\s*\+\s*$/g, '')
        .trim();
}

export class ShortcutCheatSheetController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._visible = false;
        this._holdMode = false;
        this._overlay = null;
        this._blur = null;
        this._grab = null;
        this._searchEntry = null;
        this._gridBox = null;
        this._query = '';

        this._holdTimerId = 0;
        this._suppressOverviewId = 0;
        this._stageCapId = 0;
        this._superDown = false;
        this._superInterrupted = false;
        this._sigs = [];
    }

    enable() {
        this._bindShortcut();
        this._syncSuperHold();
        this._sigs.push(this._settings.connect('changed::cheatsheet-super-hold-enabled', () => this._syncSuperHold()));
        this._sigs.push(this._settings.connect('changed::cheatsheet-enabled', () => {
            this._bindShortcut();
            this._syncSuperHold();
            if (!this._settings.get_boolean('cheatsheet-enabled') && this._visible)
                this.hide();
        }));
    }

    _bindShortcut() {
        try { Main.wm.removeKeybinding('cheatsheet-shortcut'); } catch (_e) {}
        if (!this._settings.get_boolean('cheatsheet-enabled'))
            return;
        try {
            Main.wm.addKeybinding(
                'cheatsheet-shortcut',
                this._settings,
                Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.toggle()
            );
        } catch (e) {
            console.error(`[meny] cheatsheet keybinding: ${e.message}`);
        }
    }

    _syncSuperHold() {
        const want = this._settings.get_boolean('cheatsheet-enabled')
            && this._settings.get_boolean('cheatsheet-super-hold-enabled');
        if (want && !this._stageCapId) {
            this._stageCapId = global.stage.connect('captured-event', (_s, ev) => this._onStageEvent(ev));
        } else if (!want && this._stageCapId) {
            this._cancelHoldTimer();
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }
    }

    _cancelHoldTimer() {
        if (this._holdTimerId) {
            GLib.source_remove(this._holdTimerId);
            this._holdTimerId = 0;
        }
    }

    _onStageEvent(ev) {
        if (this._destroyed)
            return Clutter.EVENT_PROPAGATE;
        if (Main.sessionMode.isLocked) {
            // Limpa estado para _superDown nunca ficar preso se Super for solto após bloquear
            this._superDown = false;
            this._superInterrupted = false;
            this._cancelHoldTimer();
            return Clutter.EVENT_PROPAGATE;
        }
        const t = ev.type();

        if (t === Clutter.EventType.KEY_PRESS) {
            const sym = ev.get_key_symbol();
            const isSuper = sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R;
            if (isSuper) {
                if (!this._superDown && !this._visible) {
                    this._superDown = true;
                    this._superInterrupted = false;
                    const delayMs = Math.max(450, Math.min(2000, this._settings.get_int('cheatsheet-super-hold-ms') || 900));
                    this._cancelHoldTimer();
                    this._holdTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
                        this._holdTimerId = 0;
                        if (!this._destroyed && this._superDown && !this._superInterrupted && !Main.sessionMode.isLocked)
                            this.show(true);
                        return GLib.SOURCE_REMOVE;
                    });
                }
            } else if (this._superDown) {
                // Qualquer outra tecla pressionada cancela o hold para não atrapalhar Super+V, Super+K, etc.
                this._superInterrupted = true;
                this._cancelHoldTimer();
            }
        } else if (t === Clutter.EventType.KEY_RELEASE) {
            const sym = ev.get_key_symbol();
            if (sym === Clutter.KEY_Super_L || sym === Clutter.KEY_Super_R) {
                this._superDown = false;
                this._cancelHoldTimer();
                if (this._visible && this._holdMode) {
                    this.hide();
                    // Evita que soltar Super após o hold dispare o Overview nativo do GNOME
                    if (this._suppressOverviewId) {
                        GLib.source_remove(this._suppressOverviewId);
                        this._suppressOverviewId = 0;
                    }
                    this._suppressOverviewId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                        this._suppressOverviewId = 0;
                        if (!this._destroyed && Main.overview.visible)
                            Main.overview.hide();
                        return GLib.SOURCE_REMOVE;
                    });
                    return Clutter.EVENT_STOP;
                }
            }
        } else if (t === Clutter.EventType.BUTTON_PRESS && this._superDown) {
            this._superInterrupted = true;
            this._cancelHoldTimer();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    toggle() {
        if (this._visible)
            this.hide();
        else
            this.show(false);
    }

    _readActiveShortcuts() {
        const items = [];
        for (const spec of SHORTCUT_CATALOG) {
            try {
                if (!this._settings.settings_schema?.has_key(spec.key))
                    continue;
                const raw = spec.isString
                    ? (this._settings.get_string(spec.key) || '').trim()
                    : (this._settings.get_strv(spec.key)?.[0] || '').trim();
                if (!raw)
                    continue;
                items.push({
                    ...spec,
                    raw,
                    pretty: prettyAccel(raw),
                });
            } catch (_e) {}
        }
        return items;
    }

    _renderGrid() {
        if (!this._gridBox)
            return;
        this._gridBox.destroy_all_children();

        const q = (this._query || '').trim().toLowerCase();
        const items = this._readActiveShortcuts().filter(it => {
            if (!q) return true;
            return `${it.cat} ${it.label} ${it.pretty}`.toLowerCase().includes(q);
        });

        if (!items.length) {
            this._gridBox.add_child(new St.Label({
                text: 'Nenhum atalho ativo encontrado.',
                style_class: 'sd-cs-empty',
            }));
            return;
        }

        const byCat = new Map();
        for (const it of items) {
            if (!byCat.has(it.cat))
                byCat.set(it.cat, []);
            byCat.get(it.cat).push(it);
        }

        for (const [cat, list] of byCat.entries()) {
            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-cs-col',
                x_expand: true,
            });
            col.add_child(new St.Label({text: cat.toUpperCase(), style_class: 'sd-cs-cat'}));
            for (const it of list) {
                const rowBtn = new St.Button({
                    style_class: 'sd-cs-row',
                    can_focus: true,
                    x_expand: true,
                });
                const rowBox = new St.BoxLayout({x_expand: true});
                const lbl = new St.Label({
                    text: it.label,
                    style_class: 'sd-cs-lbl',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                const kbd = new St.Label({
                    text: it.pretty,
                    style_class: 'sd-cs-kbd',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                rowBox.add_child(lbl);
                rowBox.add_child(kbd);
                rowBtn.set_child(rowBox);
                rowBtn.connect('clicked', () => {
                    this.hide();
                    try { it.run?.(global._shelldeck, this._settings); } catch (_e) {}
                });
                col.add_child(rowBtn);
            }
            this._gridBox.add_child(col);
        }
    }

    show(holdMode = false) {
        if (this._destroyed || this._visible || Main.sessionMode.isLocked)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;

        this._visible = true;
        this._holdMode = Boolean(holdMode);
        this._query = '';

        const width = Math.min(820, Math.max(540, Math.round(mon.width * 0.56)));
        const panel = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-cs-panel',
            width,
            reactive: true,
        });

        const hdr = new St.BoxLayout({style_class: 'sd-cs-hdr', x_expand: true});
        const titleBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        titleBox.add_child(new St.Label({text: 'Atalhos do ShellDeck', style_class: 'sd-cs-title'}));
        titleBox.add_child(new St.Label({
            text: holdMode ? 'Solte Super para fechar · clique para executar' : 'Clique em qualquer ação ou pressione Esc para fechar',
            style_class: 'sd-cs-sub',
        }));
        hdr.add_child(titleBox);

        if (!holdMode) {
            this._searchEntry = new St.Entry({
                hint_text: 'Filtrar atalhos…',
                style_class: 'sd-cs-search',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._searchEntry.clutter_text.connect('text-changed', () => {
                this._query = this._searchEntry.text || '';
                this._renderGrid();
            });
            hdr.add_child(this._searchEntry);
        }

        const closeBtn = new St.Button({
            style_class: 'button sd-cs-close',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this.hide());
        hdr.add_child(closeBtn);
        panel.add_child(hdr);

        this._gridBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-cs-grid',
            x_expand: true,
        });
        const scroll = new St.ScrollView({
            style_class: 'sd-cs-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._gridBox,
        });
        panel.add_child(scroll);

        this._renderGrid();

        const backdrop = new St.Widget({
            x: mon.x,
            y: mon.y,
            width: mon.width,
            height: mon.height,
            reactive: !holdMode,
            style: 'background-color: rgba(0, 0, 0, 0.24);',
        });
        if (!holdMode) {
            backdrop.connect('button-press-event', (_a, ev) => {
                if (ev.get_source() === backdrop) {
                    this.hide();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
        }

        // panel como filho de backdrop garante que Main.pushModal(backdrop) entregue eventos
        // tanto ao painel interno (filtro, scroll, botões) quanto a cliques fora (no backdrop)
        backdrop.add_child(panel);
        Main.uiGroup.add_child(backdrop);

        // Centraliza o painel em coordenadas relativas ao backdrop (monitor)
        const [, natH] = panel.get_preferred_height(width);
        const finalH = Math.min(Math.round(mon.height * 0.72), Math.max(260, Math.round(natH)));
        const px = Math.round((mon.width - width) / 2);
        const py = Math.round((mon.height - finalH) / 2);
        panel.set_position(px, py);

        this._blur = new RoundedBlur(panel, 18, {blurRadius: 28, brightness: 0.90, maxBands: 2});
        this._blur.layout(px, py, width, finalH);
        this._overlay = {backdrop, panel};

        if (!holdMode) {
            try {
                // Modal no backdrop garante que cliques fora do painel fechem imediatamente
                this._grab = Main.pushModal(backdrop, {actionMode: Shell.ActionMode.NORMAL});
            } catch (_e) {
                this._grab = null;
            }
            const onKey = (_a, ev) => {
                if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                    this.hide();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            };
            backdrop.connect('key-press-event', onKey);
            panel.connect('key-press-event', onKey);
            if (this._searchEntry)
                this._searchEntry.grab_key_focus();
        }

        const tok = getMotionTokens(this._settings);
        if (tok.popupIn > 0) {
            panel.set_pivot_point(0.5, 0.5);
            panel.set({opacity: 0, scale_x: 0.95, scale_y: 0.95});
            panel.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: tok.popupIn,
                mode: tok.modeIn,
            });
        }
    }

    hide() {
        if (!this._visible)
            return;
        this._visible = false;
        this._holdMode = false;
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._overlay) {
            try { this._overlay.backdrop?.destroy(); } catch (_e) {}
            this._overlay = null;
        }
        this._searchEntry = null;
        this._gridBox = null;
    }

    destroy() {
        this._destroyed = true;
        this._cancelHoldTimer();
        if (this._suppressOverviewId) {
            GLib.source_remove(this._suppressOverviewId);
            this._suppressOverviewId = 0;
        }
        this.hide();
        try { Main.wm.removeKeybinding('cheatsheet-shortcut'); } catch (_e) {}
        if (this._stageCapId) {
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }
        for (const id of this._sigs) {
            try { this._settings.disconnect(id); } catch (_e) {}
        }
        this._sigs = [];
    }
}
