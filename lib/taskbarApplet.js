// Applet Barra de tarefas: os apps abertos na barra, SEPARADOS POR ÁREA DE TRABALHO.
//   • [whatsapp] [firefox]  • [email]  • [teams] [edge]
// Cada • é uma área de trabalho (a atual fica alongada). Clique no • troca de área; clique no ícone traz a janela
// (ou minimiza, se já estiver em foco); arrastar um ícone para outro grupo MOVE a janela para aquela área.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Applet} from './applet.js';

const ICON_SIZE = 18;
export const WS_ICONS = ['numero', 'casa', 'livro', 'maleta', 'codigo', 'chat', 'musica', 'jogo', 'pessoa', 'estrela'];

// nomes das "áreas" do Worksets (se estiver instalado), só para sugerir nomes
export function worksetNames() {
    try {
        const path = GLib.build_filenamev([GLib.get_user_config_dir(), 'worksets@blipk.xyz', 'session.json']);
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok)
            return [];
        return (JSON.parse(new TextDecoder().decode(bytes)).Worksets ?? []).map(w => `${w.WorksetName ?? ''}`);
    } catch (_e) {
        return [];
    }
}

/** Ícone sugerido para um nome de área ("Pessoal" → casa, "Estudo" → livro, "Trabalho" → maleta…). */
export function suggestIcon(name) {
    const n = (name ?? '').toLowerCase();
    if (/pessoal|casa|home|particular/.test(n))
        return 'casa';
    if (/estud|facul|curso|escola|leitura/.test(n))
        return 'livro';
    if (/trabalh|work|escrit|empresa|cliente/.test(n))
        return 'maleta';
    if (/c[oó]d|dev|program/.test(n))
        return 'codigo';
    if (/chat|mensag|social|conversa/.test(n))
        return 'chat';
    if (/m[uú]sic|audio|som/.test(n))
        return 'musica';
    if (/jogo|game|lazer/.test(n))
        return 'jogo';
    return 'numero';
}

// Apps sem ícone próprio (janela sem arquivo .desktop, ícone genérico ou só simbólico em cinza) ganham uma
// bolinha colorida com a inicial do nome, para dar para reconhecer.
function needsBadge(app) {
    if (app.is_window_backed())
        return true;
    const icon = app.get_icon();
    const names = icon instanceof Gio.ThemedIcon ? icon.get_names() : [];
    return names.length > 0 && names.every(n => n === 'application-x-executable' || /-symbolic$/.test(n));
}

function hslToRgb(h, sat, l) {
    const a = (sat / 100) * Math.min(l / 100, 1 - l / 100);
    const f = n => {
        const k = (n + h / 30) % 12;
        return Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return `rgb(${f(0)}, ${f(8)}, ${f(4)})`;
}

function appIcon(app) {
    if (!needsBadge(app))
        return new St.Icon({gicon: app.get_icon(), icon_size: ICON_SIZE, x_align: Clutter.ActorAlign.CENTER});
    const name = (app.get_name() || '?').trim();
    let h = 0;
    for (const ch of name)
        h = (h * 31 + ch.codePointAt(0)) % 360;
    const badge = new St.Bin({style_class: 'meny-tb-badge', x_align: Clutter.ActorAlign.CENTER,
        style: `background-color: ${hslToRgb(h, 55, 42)}; width: ${ICON_SIZE}px; height: ${ICON_SIZE}px;`});
    badge.set_child(new St.Label({text: name[0].toUpperCase(), style_class: 'meny-tb-badge-letter',
        x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER}));
    return badge;
}

const isTaskbarWindow = w =>
    !w.is_skip_taskbar() &&
    w.get_gtk_application_id?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
    w.get_wm_class?.() !== 'br.brunogama.shelldeck.GeminiWeb' &&
    [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG].includes(w.get_window_type());

export const TaskbarApplet = GObject.registerClass(
class TaskbarApplet extends Applet {
    _init(ctx) {
        super._init('taskbar', 'Barra de tarefas');
        this._ctx = ctx;
        this.defaultBox = 'left';
        this.defaultIndex = 99; // depois do logo
        this._tracker = Shell.WindowTracker.get_default();
        this._worksets = worksetNames();
        this._wsDir = ctx.extensionDir.get_child('assets').get_child('ws');
        this._menus = [];
        this._wsWatched = [];
        this._queueId = 0;

        // o botão inteiro não tem menu nem clique: cada ícone e cada • age sozinho
        this._clickGesture.set_enabled(false);
        this.remove_style_class_name('panel-button');
        this.set_style('-minimum-hpadding: 0px; -natural-hpadding: 0px;');
        this.remove_child(this._iconBox);
        this._row = new St.BoxLayout({style_class: 'meny-taskbar', y_align: Clutter.ActorAlign.FILL});
        this.add_child(this._row);

        this._menuManager = new PopupMenu.PopupMenuManager(this);
        ctx.settings.connectObject('changed::taskbar-style', () => this._queue(), 'changed::taskbar-ws', () => this._queue(), this);

        const wm = global.workspace_manager;
        wm.connectObject(
            'workspace-added', () => this._queue(),
            'workspace-removed', () => this._queue(),
            'workspaces-reordered', () => this._queue(),
            'active-workspace-changed', () => this._queue(), this);
        global.display.connectObject(
            'notify::focus-window', () => this._queue(),
            'window-demands-attention', () => this._queue(),
            'window-marked-urgent', () => this._queue(), this);
        global.window_manager.connectObject(
            'minimize', () => this._queue(),
            'unminimize', () => this._queue(), this);
        this._tracker.connectObject('tracked-windows-changed', () => this._queue(), this);
        this.connect('notify::mapped', () => {
            if (!this._destroyed && this.mapped && this._row && this._row.get_n_children() === 0)
                this._rebuild();
        });
        this._rebuild();
    }

    // os pontos das áreas de trabalho agora são desta barra: esconde os do botão Atividades
    // e mantém escondido mesmo após bloquear/desbloquear a tela (sessionMode updated).
    afterPlace() {
        const act = Main.panel.statusArea.activities;
        if (act && !this._actHidden) {
            this._actHidden = true;
            this._actWasVisible = act.container.visible;
            act.container.hide();
            act.container.connectObject('notify::visible', () => {
                if (!this._destroyed && this._actHidden && act.container.visible)
                    act.container.hide();
            }, this);
            Main.sessionMode.connectObject('updated', () => {
                if (!this._destroyed && this._actHidden)
                    Main.panel.statusArea.activities?.container?.hide();
            }, this);
        }
        // Agora o applet já está no stage da barra: renderiza imediatamente as áreas de trabalho mesmo sem janelas abertas
        this._rebuild();
    }

    // sem arrastar o applet inteiro: o arrastar aqui é o dos ícones
    isDragExcluded() {
        return true;
    }

    _queue() {
        if (this._queueId)
            return;
        this._queueId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._queueId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearMenus() {
        for (const m of this._menus) {
            this._menuManager.removeMenu(m);
            m.destroy();
        }
        this._menus = [];
    }

    _rebuild() {
        if (!this._row || !this._row.get_stage())
            return;
        this._clearMenus();
        this._hint(null, null);
        for (const ws of this._wsWatched)
            ws.disconnectObject(this);
        this._wsWatched = [];
        this._row.destroy_all_children();

        const wm = global.workspace_manager;
        const n = wm.get_n_workspaces();
        const active = wm.get_active_workspace_index();
        const focus = global.display.get_focus_window();
        const style = this._ctx.settings.get_string('taskbar-style');
        this._row.style_class = `meny-taskbar meny-tb-style-${style}`;

        for (let i = 0; i < n; i++) {
            const ws = wm.get_workspace_by_index(i);
            ws.connectObject('window-added', () => this._queue(), 'window-removed', () => this._queue(), this);
            this._wsWatched.push(ws);

            const group = new St.BoxLayout({style_class: 'meny-tb-group', reactive: true, track_hover: true});
            group._wsIndex = i;
            group._delegate = this._dropTarget(i, group);
            if (i === active)
                group.add_style_class_name('meny-tb-active');
            // clicar no fundo do grupo troca de área de trabalho
            group.connect('button-press-event', (_a, ev) => {
                if (global.stage.get_event_actor(ev) !== group)
                    return Clutter.EVENT_PROPAGATE;
                ws.activate(global.get_current_time());
                return Clutter.EVENT_STOP;
            });

            if (style === 'separador' && i > 0)
                this._row.add_child(new St.Widget({style_class: 'meny-tb-sep', y_align: Clutter.ActorAlign.CENTER}));
            if (style === 'capsulas') {
                const cfg = this._wsConfig(i);
                const num = new St.Button({
                    style_class: 'meny-tb-num',
                    can_focus: true,
                    reactive: true,
                    track_hover: true,
                    button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.SECONDARY,
                    accessible_name: cfg.name,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                if (cfg.icon === 'numero') {
                    num.label = `${i + 1}`;
                } else {
                    num.add_style_class_name('meny-tb-num-icon');
                    num.set_child(new St.Icon({
                        gicon: new Gio.FileIcon({file: this._wsDir.get_child(`ws-${cfg.icon}-symbolic.svg`)}),
                        icon_size: 15}));
                }
                num.connect('clicked', (_b, button) => {
                    this._hint(null, null);
                    if (button === 3)
                        this._showWsMenu(num, i);
                    else
                        ws.activate(global.get_current_time());
                });
                num.connect('notify::hover', () => this._hint(num, num.hover ? `${cfg.name} (botão direito: renomear)` : null));
                group.add_child(num);
            } else if (style === 'pontos') {
                const dot = new St.Button({style_class: 'meny-tb-dot-btn', can_focus: true, reactive: true,
                    accessible_name: `Área de trabalho ${i + 1}`});
                dot.set_child(new St.Widget({style_class: i === active ? 'meny-tb-dot meny-tb-dot-active' : 'meny-tb-dot',
                    y_align: Clutter.ActorAlign.CENTER}));
                dot.connect('clicked', () => ws.activate(global.get_current_time()));
                group.add_child(dot);
            }

            // ordem fixa: pela criação da janela (não muda quando o foco muda)
            const windows = ws.list_windows().filter(w => isTaskbarWindow(w) &&
                (!w.is_on_all_workspaces() || i === active))
                .sort((a, b) => a.get_stable_sequence() - b.get_stable_sequence());
            const byApp = new Map();
            for (const w of windows) {
                const app = this._tracker.get_window_app(w);
                if (!app)
                    continue;
                if (!byApp.has(app))
                    byApp.set(app, []);
                byApp.get(app).push(w);
            }
            for (const [app, wins] of byApp)
                group.add_child(this._appButton(app, wins, i, focus));
            this._row.add_child(group);
        }
    }

    _appButton(app, wins, wsIndex, focus) {
        const btn = new St.Button({style_class: 'meny-tb-app', can_focus: true, reactive: true, track_hover: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.MIDDLE | St.ButtonMask.SECONDARY,
            accessible_name: app.get_name()});
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, y_align: Clutter.ActorAlign.CENTER});
        box.add_child(appIcon(app));
        const focused = wins.includes(focus);
        const urgent = wins.some(w => w.urgent || w.demands_attention);
        const ind = new St.Widget({style_class: 'meny-tb-ind', x_align: Clutter.ActorAlign.CENTER});
        if (focused)
            ind.add_style_class_name('meny-tb-ind-focused');
        if (urgent)
            ind.add_style_class_name('meny-tb-ind-urgent');
        if (wins.length > 1)
            ind.add_style_class_name('meny-tb-ind-many');
        box.add_child(ind);
        btn.set_child(box);
        if (urgent)
            btn.add_style_class_name('meny-tb-urgent');

        // dica com o nome do app (e das janelas) ao passar o mouse
        btn.connect('notify::hover', () => this._hint(btn, btn.hover ? this._hintText(app, wins) : null));
        btn.connect('clicked', (_b, button) => {
            this._hint(null, null);
            if (button === 2)
                app.open_new_window(-1);
            else if (button === 3)
                this._showMenu(btn, app, wins);
            else
                this._activate(wins, focus);
        });

        // arrastar para outra área de trabalho
        btn._delegate = {
            app, wins, wsIndex,
            getDragActor: () => new St.Icon({gicon: app.get_icon(), icon_size: ICON_SIZE + 6}),
            getDragActorSource: () => btn,
        };
        DND.makeDraggable(btn, {dragActorOpacity: 200});
        return btn;
    }

    // nome e ícone da área de trabalho i (configurados no Meny; senão sugeridos pelo nome do Worksets)
    _wsConfig(i) {
        let all = {};
        try {
            all = JSON.parse(this._ctx.settings.get_string('taskbar-ws'));
        } catch (_e) { /* sem configuração */ }
        const mine = all[i] ?? {};
        const name = mine.name || this._worksets[i] || `Área de trabalho ${i + 1}`;
        const icon = WS_ICONS.includes(mine.icon) ? mine.icon : suggestIcon(mine.name || this._worksets[i]);
        return {name, icon};
    }

    _hintText(app, wins) {
        const titles = wins.map(w => w.get_title()).filter(Boolean);
        return titles.length === 1 && titles[0] !== app.get_name() ? `${app.get_name()} — ${titles[0]}` : app.get_name() +
            (wins.length > 1 ? ` (${wins.length} janelas)` : '');
    }

    _hint(btn, text) {
        if (this._hintId) {
            GLib.source_remove(this._hintId);
            this._hintId = 0;
        }
        this._hintLabel?.destroy();
        this._hintLabel = null;
        const clean = String(text ?? '').trim();
        if (!clean)
            return;
        this._hintId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._hintId = 0;
            if (!btn.get_stage() || !btn.hover)
                return GLib.SOURCE_REMOVE;
            const label = new St.Label({text: clean, style_class: 'sd-panel-tooltip', reactive: false});
            label.set_style('max-width: 360px;');
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            Main.layoutManager.addTopChrome(label, {affectsStruts: false, trackFullscreen: false});
            const [x, y] = btn.get_transformed_position();
            const [, lw] = label.get_preferred_width(-1);
            const mon = Main.layoutManager.findMonitorForActor(btn) || Main.layoutManager.primaryMonitor;
            let px = Math.round(x + (btn.width - lw) / 2);
            if (mon)
                px = Math.max(mon.x + 6, Math.min(px, mon.x + mon.width - Math.ceil(lw) - 6));
            label.set_position(px, Math.round(y + btn.height + 6));
            this._hintLabel = label;
            return GLib.SOURCE_REMOVE;
        });
    }

    _activate(wins, focus) {
        const sorted = [...wins].sort((a, b) => b.get_user_time() - a.get_user_time());
        if (sorted.length === 1) {
            const w = sorted[0];
            if (w === focus && !w.minimized)
                w.minimize();
            else
                Main.activateWindow(w);
            return;
        }
        // várias janelas do mesmo app: se uma está em foco, vai para a próxima
        const i = sorted.indexOf(focus);
        Main.activateWindow(i >= 0 ? sorted[(i + 1) % sorted.length] : sorted[0]);
    }

    _showMenu(btn, app, wins) {
        const menu = new PopupMenu.PopupMenu(btn, 0.5, St.Side.TOP);
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._menuManager.addMenu(menu);
        this._menus.push(menu);

        const header = new PopupMenu.PopupMenuItem(app.get_name(), {reactive: false, can_focus: false});
        header.label.add_style_class_name('meny-tb-menu-title');
        menu.addMenuItem(header);
        for (const w of wins) {
            const item = new PopupMenu.PopupMenuItem(w.get_title() || app.get_name());
            item.label.clutter_text.ellipsize = 3;
            item.label.set_style('max-width: 22em;');
            item.connect('activate', () => Main.activateWindow(w));
            menu.addMenuItem(item);
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const nw = new PopupMenu.PopupMenuItem('Nova janela');
        nw.connect('activate', () => app.open_new_window(-1));
        menu.addMenuItem(nw);
        // mover para outra área de trabalho
        const wm = global.workspace_manager;
        const move = new PopupMenu.PopupSubMenuMenuItem('Mover para a área de trabalho');
        for (let i = 0; i < wm.get_n_workspaces(); i++) {
            const cfg = this._wsConfig(i);
            const m = new PopupMenu.PopupMenuItem(`${i + 1} · ${cfg.name}`);
            m.connect('activate', () => wins.forEach(w => w.change_workspace_by_index(i, false)));
            move.menu.addMenuItem(m);
        }
        menu.addMenuItem(move);
        const close = new PopupMenu.PopupMenuItem(wins.length > 1 ? 'Fechar todas' : 'Fechar');
        close.connect('activate', () => wins.forEach(w => w.delete(global.get_current_time())));
        menu.addMenuItem(close);
        menu.open();
    }

    _saveWsPatch(wsIndex, patch) {
        let all = {};
        try {
            all = JSON.parse(this._ctx.settings.get_string('taskbar-ws') || '{}');
        } catch (_e) {
            all = {};
        }
        all[wsIndex] = {...(all[wsIndex] ?? {}), ...patch};
        this._ctx.settings.set_string('taskbar-ws', JSON.stringify(all));
    }

    _showWsMenu(btn, wsIndex) {
        this._clearMenus();
        const menu = new PopupMenu.PopupMenu(btn, 0.5, St.Side.TOP);
        Main.uiGroup.add_child(menu.actor);
        menu.actor.hide();
        this._menuManager.addMenu(menu);
        this._menus.push(menu);

        let all = {};
        try {
            all = JSON.parse(this._ctx.settings.get_string('taskbar-ws') || '{}');
        } catch (_e) {}
        const mine = all[wsIndex] ?? {};
        const currentIcon = mine.icon ?? 'auto';

        const header = new PopupMenu.PopupMenuItem(`Área de trabalho ${wsIndex + 1}`, {reactive: false, can_focus: false});
        header.label.add_style_class_name('meny-tb-menu-title');
        menu.addMenuItem(header);

        // Campo de renomear inline
        const nameItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const nameRow = new St.BoxLayout({x_expand: true, style: 'spacing: 6px;'});
        const entry = new St.Entry({
            text: mine.name ?? '',
            hint_text: 'Nome (ex.: Pessoal, Trabalho…)',
            can_focus: true,
            x_expand: true,
            style: 'min-width: 190px;',
        });
        const applyName = () => {
            this._saveWsPatch(wsIndex, {name: entry.get_text().trim()});
            menu.close();
        };
        entry.clutter_text.connect('activate', applyName);
        const okBtn = new St.Button({
            label: 'Salvar',
            style_class: 'button sd-cc-pill sd-cc-pill-on',
            can_focus: true,
        });
        okBtn.connect('clicked', applyName);
        nameRow.add_child(entry);
        nameRow.add_child(okBtn);
        nameItem.add_child(nameRow);
        menu.addMenuItem(nameItem);

        // Grade visual de ícones simbólicos
        const iconItem = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const iconWrap = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style: 'spacing: 6px; padding-top: 4px;'});
        const iconChoices = [
            ['auto', 'Auto'],
            ['numero', `${wsIndex + 1}`],
            ['casa', 'Casa'],
            ['livro', 'Livro'],
            ['maleta', 'Maleta'],
            ['codigo', 'Código'],
            ['chat', 'Conversa'],
            ['musica', 'Música'],
            ['jogo', 'Jogo'],
            ['pessoa', 'Pessoa'],
            ['estrela', 'Estrela'],
        ];
        const perRow = 6;
        for (let r = 0; r < iconChoices.length; r += perRow) {
            const row = new St.BoxLayout({style: 'spacing: 4px;'});
            for (const [id, label] of iconChoices.slice(r, r + perRow)) {
                const active = currentIcon === id;
                const b = new St.Button({
                    style_class: `button sd-cc-pill${active ? ' sd-cc-pill-on' : ''}`,
                    can_focus: true,
                    accessible_name: label,
                    style: 'min-width: 34px; padding: 4px 8px;',
                });
                if (id === 'auto' || id === 'numero') {
                    b.label = label;
                } else {
                    b.set_child(new St.Icon({
                        gicon: new Gio.FileIcon({file: this._wsDir.get_child(`ws-${id}-symbolic.svg`)}),
                        icon_size: 16,
                    }));
                }
                b.connect('clicked', () => {
                    this._saveWsPatch(wsIndex, {icon: id});
                    menu.close();
                });
                row.add_child(b);
            }
            iconWrap.add_child(row);
        }
        iconItem.add_child(iconWrap);
        menu.addMenuItem(iconItem);

        menu.open();
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            try { entry.grab_key_focus(); } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    // grupo (ou •) que aceita ícones soltos: move as janelas do app para a área de trabalho do grupo
    _dropTarget(wsIndex, group) {
        return {
            handleDragOver: source => {
                const ok = source?.wins && source.wsIndex !== wsIndex;
                if (ok)
                    group.add_style_class_name('meny-tb-group-drop');
                return ok ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.NO_DROP;
            },
            acceptDrop: source => {
                group.remove_style_class_name('meny-tb-group-drop');
                if (!source?.wins || source.wsIndex === wsIndex)
                    return false;
                for (const w of source.wins)
                    w.change_workspace_by_index(wsIndex, false);
                this._queue();
                return true;
            },
        };
    }

    destroy() {
        if (this._queueId)
            GLib.source_remove(this._queueId);
        this._queueId = 0;
        this._destroyed = true;
        this._clearMenus();
        this._hint(null, null);
        for (const ws of this._wsWatched)
            ws.disconnectObject(this);
        this._wsWatched = [];
        global.workspace_manager.disconnectObject(this);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        this._tracker.disconnectObject(this);
        this._ctx.settings.disconnectObject(this);
        Main.sessionMode.disconnectObject(this);
        this._row = null;
        if (this._actHidden) {
            this._actHidden = false;
            const act = Main.panel.statusArea.activities;
            try { act?.container?.disconnectObject(this); } catch (_e) {}
            if (act && this._actWasVisible)
                act.container.show();
        }
        super.destroy();
    }
});
