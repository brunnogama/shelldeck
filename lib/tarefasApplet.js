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
    getProfileGIcon,
    getTasksLocalPath,
    getTasksSyncPath,
    getWorkspaceProfile,
    parseMarkdownDoc,
    serializeMarkdownDoc,
    setWorkspaceProfile,
} from './profilesStore.js';

const DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);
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
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export const TarefasApplet = GObject.registerClass(
class TarefasApplet extends Applet {
    _init(ctx) {
        super._init('tarefas', 'Tarefas');
        this._settings = ctx.settings;
        this._items = [];
        this._doc = [];
        this._loadGen = 0;
        this._loaded = false;
        this._dirty = false;
        this._writeSeq = 0;
        this._writeQueue = Promise.resolve();
        this._destroyed = false;
        this._syncBusy = false;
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

        // Seletor compacto de perfil por ícones (ao lado do título "Tarefas")
        this._profile = getWorkspaceProfile(this._settings);
        this._profileBtns = new Map();
        const profRow = new St.BoxLayout({
            style_class: 'sd-prof-icons',
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const p of PROFILES) {
            const ic = new St.Icon({
                gicon: getProfileGIcon(this._settings, p.id),
                icon_size: 14,
            });
            const b = new St.Button({
                style_class: 'button sd-prof-icon-btn',
                can_focus: true,
                accessible_name: p.label,
                y_align: Clutter.ActorAlign.CENTER,
                child: ic,
            });
            b._profIcon = ic;
            b.connect('clicked', () => this._switchProfile(p.id, true));
            this._profileBtns.set(p.id, b);
            profRow.add_child(b);
        }
        this._card.add_child(profRow);

        this._clearBtn = this._card.addAction('edit-clear-all-symbolic', 'Limpar concluídas', () => this._clearDone());
        this._clearBtn.add_style_class_name('sd-card-ico-btn-danger');
        this._clearBtn.visible = false;
        this._syncProfileUi();

        // Barra de progresso sutil (concluídas / total)
        this._progTrack = new St.Widget({style_class: 'sd-cc-prog-track', x_expand: true, visible: false});
        this._progFill = new St.Widget({style_class: 'sd-cc-prog-fill', width: 0});
        this._progTrack.add_child(this._progFill);
        this.addWidget(this._progTrack);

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
            style_class: 'button sd-card-ico-btn sd-card-ico-btn-on',
            can_focus: true,
            accessible_name: 'Adicionar tarefa',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'list-add-symbolic', icon_size: 15}),
        });
        addBtn.connect('clicked', () => this._addFromEntry());
        addRow.add_child(this._entry);
        addRow.add_child(addBtn);
        this.addWidget(addRow);

        // Pílulas de filtro: Todas · Pendentes · Concluídas
        this._taskFilter = 'all';
        this._filterRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true, visible: false});
        this._filterRow.layout_manager.homogeneous = true;
        this._taskFilterBtns = new Map();
        for (const [id, lbl] of [['all', 'Todas'], ['pending', 'Pendentes'], ['done', 'Concluídas']]) {
            const b = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === 'all' ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._taskFilter = id;
                for (const [k, btn] of this._taskFilterBtns) {
                    if (k === id) btn.add_style_class_name('sd-cc-pill-on');
                    else btn.remove_style_class_name('sd-cc-pill-on');
                }
                this._render();
            });
            this._filterRow.add_child(b);
            this._taskFilterBtns.set(id, b);
        }
        this.addWidget(this._filterRow);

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
            'changed::taskbar-ws', () => this._refreshProfileIcons(),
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

    _refreshProfileIcons() {
        for (const [id, btn] of this._profileBtns) {
            if (btn._profIcon)
                btn._profIcon.gicon = getProfileGIcon(this._settings, id);
        }
    }

    _syncProfileUi() {
        this._card.setTitle('Tarefas');
        for (const [id, btn] of this._profileBtns) {
            if (id === this._profile)
                btn.add_style_class_name('sd-prof-icon-btn-on');
            else
                btn.remove_style_class_name('sd-prof-icon-btn-on');
        }
    }

    _syncFromWorkspace() {
        const next = getWorkspaceProfile(this._settings);
        if (next !== this._profile)
            this._switchProfile(next, false);
    }

    _switchProfile(id, saveForWs = true) {
        this._loadGen++;
        this._loaded = false;
        this._dirty = false;
        this._profile = id;
        if (saveForWs)
            setWorkspaceProfile(this._settings, id);
        this._syncProfileUi();
        this._entry.reactive = false;
        this._entry.text = '';
        this._items = [];
        this._doc = [];
        this._load().then(() => this._pull());
    }

    _watchSync() {
        this._syncMonitor?.cancel();
        this._syncMonitor = null;
        const sync = this._syncFile;
        if (!sync)
            return;
        const dir = GLib.path_get_dirname(sync);
        try {
            this._syncMonitor = Gio.File.new_for_path(dir).monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._syncMonitor.connect('changed', (_m, file) => {
                const cur = this._syncFile;
                if (cur && file?.get_basename() === GLib.path_get_basename(cur))
                    this._pull();
            });
        } catch (_e) { /* pasta indisponível */ }
        this._pull();
    }

    async _pull() {
        const sync = this._syncFile;
        const localFile = this._localFile;
        const gen = this._loadGen;
        const profile = this._profile;
        if (!sync || this._syncBusy || this._destroyed || !this._loaded || this._dirty)
            return;
        this._syncBusy = true;
        try {
            const [remote, local] = await Promise.all([mtimeAsync(sync), mtimeAsync(localFile)]);
            if (this._destroyed || gen !== this._loadGen || this._dirty || !remote || remote <= local + 1)
                return;
            const text = await readTextAsync(sync);
            if (this._destroyed || gen !== this._loadGen || this._dirty)
                return;
            const curMd = serializeMarkdownDoc(this._doc);
            const parsed = parseMarkdownDoc(text);
            const nextMd = serializeMarkdownDoc(parsed.doc);
            if (nextMd === curMd)
                return;
            if (curMd.trim()) {
                const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
                const conflictPath = GLib.build_filenamev([DIR, `tarefas-${profile}.conflito-${stamp}.md`]);
                await writeTextAsync(conflictPath, curMd).catch(() => {});
            }
            if (this._destroyed || gen !== this._loadGen || this._dirty)
                return;
            this._doc = parsed.doc;
            this._items = parsed.items;
            await new Promise(resolve => {
                this._writeQueue = this._writeQueue.then(() =>
                    writeTextAsync(localFile, nextMd)
                        .catch(e => console.error(`[meny] tarefas (pull): ${e.message}`))
                        .finally(resolve)
                );
            });
            if (!this._destroyed && gen === this._loadGen)
                this._render();
        } catch (e) {
            console.error(`[meny] tarefas (sincronizar): ${e.message}`);
        } finally {
            this._syncBusy = false;
        }
    }

    async _load() {
        const file = this._localFile;
        const gen = this._loadGen;
        this._loaded = false;
        this._entry.reactive = false;
        this._items = [];
        this._doc = [];
        let ok = false;
        try {
            const text = await readTextAsync(file);
            if (!this._destroyed && gen === this._loadGen && file === this._localFile) {
                const parsed = parseMarkdownDoc(text);
                this._doc = parsed.doc;
                this._items = parsed.items;
                ok = true;
            }
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                ok = true;
            else
                console.error(`[meny] tarefas (load): ${e?.message ?? e}`);
        }
        if (!this._destroyed && gen === this._loadGen && file === this._localFile) {
            this._loaded = ok;
            this._dirty = false;
            this._entry.reactive = ok;
            if (!ok)
                this._card.setDetail('Erro ao ler tarefas (gravação pausada)');
            else
                this._render();
        }
    }

    _save() {
        if (!this._loaded)
            return;
        const md = serializeMarkdownDoc(this._doc);
        const localFile = this._localFile;
        const sync = this._syncFile;
        const gen = this._loadGen;
        const seq = ++this._writeSeq;
        this._dirty = true;
        this._writeQueue = this._writeQueue.then(() =>
            writeTextAsync(localFile, md)
                .then(() => (sync ? writeTextAsync(sync, md) : null))
                .catch(e => console.error(`[meny] tarefas: ${e.message}`))
                .finally(() => {
                    if (gen === this._loadGen && seq === this._writeSeq)
                        this._dirty = false;
                })
        );
    }

    _addFromEntry() {
        if (!this._loaded)
            return;
        const text = this._entry.text.trim();
        if (!text)
            return;
        this._entry.text = '';
        const item = {done: false, text, indent: '', bullet: '-'};
        this._items.unshift(item);
        const firstTaskIdx = this._doc.findIndex(e => e.kind === 'task');
        if (firstTaskIdx >= 0)
            this._doc.splice(firstTaskIdx, 0, {kind: 'task', item});
        else
            this._doc.push({kind: 'task', item});
        this._render();
        this._save();
    }

    _toggle(item) {
        if (!this._loaded)
            return;
        item.done = !item.done;
        this._render();
        this._save();
    }

    _remove(item) {
        if (!this._loaded)
            return;
        const i = this._items.indexOf(item);
        if (i >= 0) {
            this._items.splice(i, 1);
            const di = this._doc.findIndex(e => e.kind === 'task' && e.item === item);
            if (di >= 0)
                this._doc.splice(di, 1);
            this._render();
            this._save();
        }
    }

    _clearDone() {
        if (!this._loaded)
            return;
        const removed = new Set(this._items.filter(it => it.done));
        this._items = this._items.filter(it => !it.done);
        this._doc = this._doc.filter(e => !(e.kind === 'task' && removed.has(e.item)));
        this._render();
        this._save();
    }

    _render() {
        const pending = this._items.filter(it => !it.done);
        const done = this._items.filter(it => it.done);

        this._count.visible = pending.length > 0;
        this._count.text = pending.length > 0 ? `${pending.length}` : '';
        this._clearBtn.visible = done.length > 0;
        this._card.setActive(pending.length > 0);
        this._card.setDetail(pending.length
            ? `${pending.length} pendente${pending.length > 1 ? 's' : ''}${done.length ? ` · ${done.length} concluída${done.length > 1 ? 's' : ''}` : ''}`
            : (done.length ? `Tudo feito (${done.length} concluída${done.length > 1 ? 's' : ''})` : 'Nenhuma tarefa'));

        const total = this._items.length;
        if (this._progTrack) {
            this._progTrack.visible = total > 0;
            if (total > 0) {
                const trackW = Math.max(220, this._progTrack.width || 270);
                this._progFill.width = Math.round(trackW * (done.length / total));
            }
        }
        if (this._filterRow)
            this._filterRow.visible = total > 0;

        this._list.destroy_all_children();
        this._scroll.visible = total > 0;
        if (!total)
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

        if (this._taskFilter !== 'done') {
            for (const it of pending)
                addRow(it);
        }
        if (done.length && this._taskFilter !== 'pending') {
            if (this._taskFilter === 'all')
                this._list.add_child(new St.Label({text: 'Concluídas', style_class: 'agenda-day'}));
            for (const it of done)
                addRow(it);
        }
        if (!this._list.get_n_children()) {
            this._list.add_child(new St.Label({
                text: this._taskFilter === 'done' ? 'Nenhuma tarefa concluída.' : 'Nenhuma tarefa pendente 🎉',
                style_class: 'sd-devports-empty',
            }));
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
