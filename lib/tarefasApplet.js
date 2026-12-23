// Applet Tarefas (To-Do): lista de tarefas em Markdown (- [ ] / - [x]), com contador na barra
// e sincronização assíncrona na mesma pasta das Notas (Obsidian, Syncthing, Google Drive…).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {
    PROFILES,
    getProfileMeta,
    getTasksLocalPath,
    getTasksSyncPath,
    getWorkspaceProfile,
    setWorkspaceProfile,
} from './profilesStore.js';

const DEC = new TextDecoder();
const ENC = new TextEncoder();

function mtimeAsync(path) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).query_info_async('time::modified', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    resolve(f.query_info_finish(res).get_modification_date_time()?.to_unix() ?? 0);
                } catch (_e) {
                    resolve(0);
                }
            });
    });
}

function readTextAsync(path) {
    return new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(DEC.decode(bytes));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function writeTextAsync(path, text) {
    return new Promise((resolve, reject) => {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
        } catch (_e) { /* já existe */ }
        Gio.File.new_for_path(path).replace_contents_bytes_async(
            new GLib.Bytes(ENC.encode(text)), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

function parseMarkdown(text) {
    const items = [];
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
        if (m)
            items.push({done: m[1].toLowerCase() === 'x', text: m[2].trim()});
    }
    return items;
}

function serializeMarkdown(items) {
    return items.map(it => `- [${it.done ? 'x' : ' '}] ${it.text}`).join('\n') + (items.length ? '\n' : '');
}

export const TarefasApplet = GObject.registerClass(
class TarefasApplet extends Applet {
    _init(ctx) {
        super._init('tarefas', 'Tarefas');
        this._settings = ctx.settings;
        this._items = [];
        this._destroyed = false;
        this._pulling = false;
        this._focusId = 0;

        this._icon = new St.Icon({
            icon_name: 'checkbox-checked-symbolic',
            style_class: 'system-status-icon',
        });
        this._count = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-monitor-label',
            visible: false,
        });
        this._iconBox.add_child(this._icon);
        this._iconBox.add_child(this._count);

        this._card = this.addWidget(new MenuCard({
            iconName: 'checkbox-checked-symbolic',
            title: 'Tarefas',
            detail: 'Nenhuma pendente',
        }));
        this._clearBtn = this._card.addAction('edit-clear-all-symbolic', 'Limpar concluídas', () => this._clearDone());
        this._clearBtn.visible = false;

        // Seletor de perfil (Pessoal / Estudo / Trabalho) vinculado à área de trabalho atual
        this._profile = getWorkspaceProfile(this._settings);
        this._profileBtns = new Map();
        const profRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        for (const p of PROFILES) {
            const b = new St.Button({
                label: p.label,
                style_class: 'button casa-pill',
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => this._switchProfile(p.id, true));
            this._profileBtns.set(p.id, b);
            profRow.add_child(b);
        }
        this.addWidget(profRow);
        this._syncProfileUi();

        // campo rápido para adicionar tarefa
        const addRow = new St.BoxLayout({x_expand: true, style_class: 'meny-todo-add'});
        this._entry = new St.Entry({
            style_class: 'meny-quick-entry',
            can_focus: true,
            reactive: true,
            x_expand: true,
            hint_text: 'Nova tarefa…',
        });
        this._entry.clutter_text.editable = true;
        this._entry.clutter_text.selectable = true;
        this._entry.clutter_text.connect('activate', () => this._addFromEntry());
        this._entry.connect('button-press-event', () => {
            this._entry.grab_key_focus();
            global.stage.set_key_focus(this._entry.clutter_text);
            return Clutter.EVENT_PROPAGATE;
        });
        const addBtn = new St.Button({
            style_class: 'icon-button flat',
            can_focus: true,
            accessible_name: 'Adicionar tarefa',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 16}),
        });
        addBtn.connect('clicked', () => this._addFromEntry());
        addRow.add_child(this._entry);
        addRow.add_child(addBtn);
        this.addWidget(addRow);

        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
        });
        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 320px;',
            visible: false,
        });
        scroll.set_child(this._list);
        this._scroll = scroll;
        this.addWidget(scroll);

        this._load();
        this._settings.connectObject(
            'changed::notes-sync-dir', () => this._watchSync(),
            'changed::workspace-profiles', () => this._syncFromWorkspace(),
            this);
        global.workspace_manager.connectObject(
            'active-workspace-changed', () => this._syncFromWorkspace(),
            this);
        this._watchSync();
        this._syncTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            this._pull();
            return GLib.SOURCE_CONTINUE;
        });
    }

    get _localFile() {
        return getTasksLocalPath(this._profile);
    }

    get _syncFile() {
        return getTasksSyncPath(this._settings, this._profile);
    }

    _syncProfileUi() {
        const meta = getProfileMeta(this._profile);
        this._card.setTitle(`Tarefas · ${meta.label}`);
        for (const [id, btn] of this._profileBtns) {
            if (id === this._profile)
                btn.add_style_class_name('casa-pill-on');
            else
                btn.remove_style_class_name('casa-pill-on');
        }
    }

    _syncFromWorkspace() {
        const next = getWorkspaceProfile(this._settings);
        if (next !== this._profile)
            this._switchProfile(next, false);
    }

    _switchProfile(id, saveForWs = true) {
        this._profile = id;
        if (saveForWs)
            setWorkspaceProfile(this._settings, id);
        this._syncProfileUi();
        this._items = [];
        this._load();
        this._pull();
    }

    _watchSync() {
        this._syncMonitor?.cancel();
        this._syncMonitor = null;
        const dir = this._settings.get_string('notes-sync-dir');
        if (!dir)
            return;
        try {
            this._syncMonitor = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._syncMonitor.connect('changed', (_m, file) => {
                const sync = this._syncFile;
                if (sync && file?.get_basename() === GLib.path_get_basename(sync))
                    this._pull();
            });
        } catch (_e) { /* pasta indisponível */ }
        this._pull();
    }

    async _pull() {
        const sync = this._syncFile;
        const localFile = this._localFile;
        if (!sync || this._pulling || this._destroyed)
            return;
        this._pulling = true;
        try {
            const [remote, local] = await Promise.all([mtimeAsync(sync), mtimeAsync(localFile)]);
            if (this._destroyed || !remote || remote <= local + 1)
                return;
            const text = await readTextAsync(sync);
            if (this._destroyed)
                return;
            this._items = parseMarkdown(text);
            await writeTextAsync(localFile, serializeMarkdown(this._items));
            if (!this._destroyed)
                this._render();
        } catch (e) {
            console.error(`[meny] tarefas (sincronizar): ${e.message}`);
        } finally {
            this._pulling = false;
        }
    }

    async _load() {
        const file = this._localFile;
        this._items = [];
        try {
            const text = await readTextAsync(file);
            if (!this._destroyed && file === this._localFile)
                this._items = parseMarkdown(text);
        } catch (_e) { /* ainda não existe */ }
        if (!this._destroyed && file === this._localFile)
            this._render();
    }

    _save() {
        const md = serializeMarkdown(this._items);
        const localFile = this._localFile;
        const sync = this._syncFile;
        writeTextAsync(localFile, md)
            .then(() => {
                if (sync)
                    return writeTextAsync(sync, md);
                return null;
            })
            .catch(e => console.error(`[meny] tarefas: ${e.message}`));
    }

    _addFromEntry() {
        const text = this._entry.text.trim();
        if (!text)
            return;
        this._entry.text = '';
        this._items.unshift({done: false, text});
        this._render();
        this._save();
    }

    _toggle(item) {
        item.done = !item.done;
        this._render();
        this._save();
    }

    _remove(item) {
        const i = this._items.indexOf(item);
        if (i >= 0) {
            this._items.splice(i, 1);
            this._render();
            this._save();
        }
    }

    _clearDone() {
        this._items = this._items.filter(it => !it.done);
        this._render();
        this._save();
    }

    _render() {
        const pending = this._items.filter(it => !it.done);
        const done = this._items.filter(it => it.done);

        this._count.visible = pending.length > 0;
        this._count.text = pending.length > 0 ? `${pending.length}` : '';
        this._clearBtn.visible = done.length > 0;
        this._card.setDetail(pending.length
            ? `${pending.length} pendente${pending.length > 1 ? 's' : ''}${done.length ? ` · ${done.length} concluída${done.length > 1 ? 's' : ''}` : ''}`
            : (done.length ? `Tudo feito (${done.length} concluída${done.length > 1 ? 's' : ''})` : 'Nenhuma tarefa'));

        this._list.destroy_all_children();
        this._scroll.visible = this._items.length > 0;
        if (!this._items.length)
            return;

        const addRow = it => {
            const row = new St.BoxLayout({
                style_class: `agenda-row meny-todo-row${it.done ? ' meny-todo-done' : ''}`,
                x_expand: true,
            });
            const checkBtn = new St.Button({
                style_class: 'meny-todo-check',
                can_focus: true,
                x_expand: true,
            });
            const inner = new St.BoxLayout({x_expand: true, style_class: 'meny-todo-inner'});
            inner.add_child(new St.Icon({
                icon_name: it.done ? 'checkbox-checked-symbolic' : 'checkbox-symbolic',
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const lbl = new St.Label({
                text: it.text,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'meny-todo-text',
            });
            lbl.clutter_text.line_wrap = true;
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            inner.add_child(lbl);
            checkBtn.set_child(inner);
            checkBtn.connect('clicked', () => this._toggle(it));
            row.add_child(checkBtn);

            const del = new St.Button({
                style_class: 'icon-button flat meny-monitor-kill',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: `Remover ${it.text}`,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            del.connect('clicked', () => this._remove(it));
            row.add_child(del);
            this._list.add_child(row);
        };

        for (const it of pending)
            addRow(it);
        if (done.length) {
            this._list.add_child(new St.Label({text: 'Concluídas', style_class: 'agenda-day'}));
            for (const it of done)
                addRow(it);
        }
    }

    onOpen() {
        this._syncFromWorkspace();
        this._pull();
        if (this._focusId)
            GLib.source_remove(this._focusId);
        this._focusId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            this._focusId = 0;
            if (!this._destroyed && this.menu.isOpen && this._entry.get_stage()) {
                this._entry.grab_key_focus();
                global.stage.set_key_focus(this._entry.clutter_text);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._destroyed = true;
        this._syncMonitor?.cancel();
        if (this._syncTimer)
            GLib.source_remove(this._syncTimer);
        this._syncTimer = 0;
        if (this._focusId)
            GLib.source_remove(this._focusId);
        this._focusId = 0;
        this._settings?.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        super.destroy();
    }
});
