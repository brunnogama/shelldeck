// Applet Notas: bloco de notas rápido, salvo em ~/.local/share/meny/notas.txt.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {
    PROFILES,
    getNotesLocalPath,
    getNotesSyncPath,
    getProfileGIcon,
    getWorkspaceProfile,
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

export const NotasApplet = GObject.registerClass(
class NotasApplet extends Applet {
    _init(ctx) {
        super._init('notas', 'Notas');
        this._settings = ctx.settings;
        this._saveId = 0;
        this._dirty = false;
        this._loaded = false;
        this._syncBusy = false;
        this._applyingText = false;
        this._writeSeq = 0;
        this._loadGen = 0;
        this._writeQueue = Promise.resolve();
        this._icon = new St.Icon({icon_name: 'document-edit-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);

        this._card = this.addWidget(new MenuCard({iconName: 'document-edit-symbolic', title: 'Notas', detail: ''}));

        // Seletor compacto de perfil por ícones (ao lado do título "Notas")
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
        this._syncProfileUi();

        this._entry = new St.Entry({
            style_class: 'meny-notes',
            can_focus: true,
            reactive: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.START,
            hint_text: 'Escreva aqui…',
        });
        const ct = this._entry.clutter_text;
        ct.set({single_line_mode: false, activatable: false, line_wrap: true, editable: true, selectable: true});
        ct.line_wrap_mode = 2; // Pango.WrapMode.WORD_CHAR
        this._entry.connect('button-press-event', () => {
            this._entry.grab_key_focus();
            global.stage.set_key_focus(ct);
            return Clutter.EVENT_PROPAGATE;
        });
        const scroll = new St.ScrollView({
            style_class: 'meny-notes-scroll meny-thin-scroll',
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            height: 230,
        });
        const holder = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_expand: true,
            reactive: true,
            style_class: 'meny-notes-holder',
        });
        holder.add_child(this._entry);
        // clicar na área vazia abaixo do texto foca o editor
        holder.connect('button-press-event', () => {
            this._entry.grab_key_focus();
            global.stage.set_key_focus(ct);
            return Clutter.EVENT_PROPAGATE;
        });
        scroll.set_child(holder);
        this.addWidget(scroll);
        ct.connect('text-changed', () => this._scheduleSave());

        // Rodapé minimalista em ícones (Copiar tudo · micro-dica · Limpar condicional com confirmação)
        const footer = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-footer'});
        const makeFootIcon = (ico, hint, cb, extra = '') => {
            const b = new St.Button({
                style_class: `button sd-card-ico-btn${extra ? ` ${extra}` : ''}`,
                can_focus: true,
                accessible_name: hint,
                child: new St.Icon({icon_name: ico, icon_size: 15}),
            });
            b.connect('clicked', cb);
            b.connect('enter-event', () => {
                if (this._footerHint && !this._clearConfirm) this._footerHint.text = hint;
                return Clutter.EVENT_PROPAGATE;
            });
            b.connect('leave-event', () => {
                if (this._footerHint && !this._clearConfirm && this._footerHint.text === hint)
                    this._footerHint.text = '';
                return Clutter.EVENT_PROPAGATE;
            });
            return b;
        };

        this._copyBtn = makeFootIcon('edit-copy-symbolic', 'Copiar tudo', () => this._copyAll());
        this._footerHint = new St.Label({
            text: '',
            style_class: 'sd-cc-footer-hint',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._clearConfirm = false;
        this._clearBtn = makeFootIcon('edit-clear-all-symbolic', 'Limpar notas', () => this._clearClicked(), 'sd-card-ico-btn-danger');
        this._clearBtn.visible = false;

        footer.add_child(this._copyBtn);
        footer.add_child(this._footerHint);
        footer.add_child(this._clearBtn);
        this.addWidget(footer);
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
        return getNotesLocalPath(this._profile);
    }

    // ---------------- sincronização por pasta (Google Drive, Syncthing, Nextcloud…) ----------------
    get _syncFile() {
        return getNotesSyncPath(this._settings, this._profile);
    }

    _refreshProfileIcons() {
        for (const [id, btn] of this._profileBtns) {
            if (btn._profIcon)
                btn._profIcon.gicon = getProfileGIcon(this._settings, id);
        }
    }

    _syncProfileUi() {
        this._card.setTitle('Notas');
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
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
            if (this._loaded && this._dirty)
                this._save(false);
        }
        this._dirty = false;
        this._loaded = false;
        this._loadGen++;
        this._profile = id;
        if (saveForWs)
            setWorkspaceProfile(this._settings, id);
        this._syncProfileUi();
        this._entry.reactive = false;
        this._applyingText = true;
        this._entry.text = '';
        this._applyingText = false;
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
        } catch (_e) { /* pasta indisponível: confere pelo temporizador */ }
        this._pull();
    }

    // traz a versão da pasta se for mais nova que a daqui (o texto local diferente vira cópia de conflito)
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
            if (this._destroyed || gen !== this._loadGen || this._dirty || text === this._entry.text)
                return;
            if (this._entry.text.trim()) {
                const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
                await writeTextAsync(GLib.build_filenamev([DIR, `notas-${profile}.conflito-${stamp}.txt`]), this._entry.text)
                    .catch(() => {});
            }
            if (this._destroyed || gen !== this._loadGen || this._dirty)
                return;
            this._applyingText = true;
            this._entry.text = text;
            this._applyingText = false;
            await new Promise(resolve => {
                this._writeQueue = this._writeQueue.then(() =>
                    writeTextAsync(localFile, text)
                        .catch(e => console.error(`[meny] notas (pull): ${e.message}`))
                        .finally(resolve)
                );
            });
            if (!this._destroyed && gen === this._loadGen)
                this._card.setDetail('Atualizada pela sincronização');
        } catch (e) {
            console.error(`[meny] notas (sincronizar): ${e.message}`);
        } finally {
            this._syncBusy = false;
        }
    }

    _push(text, syncPath = this._syncFile) {
        if (!syncPath)
            return Promise.resolve();
        return writeTextAsync(syncPath, text).catch(e => console.error(`[meny] notas (sincronizar): ${e.message}`));
    }

    async _load() {
        const file = this._localFile;
        const gen = this._loadGen;
        this._loaded = false;
        this._entry.reactive = false;
        let text = '';
        let ok = false;
        try {
            text = await readTextAsync(file);
            ok = true;
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                ok = true;
            else
                console.error(`[meny] notas (load): ${e?.message ?? e}`);
        }
        if (!this._destroyed && gen === this._loadGen && file === this._localFile) {
            this._applyingText = true;
            this._entry.text = ok ? text : '';
            this._applyingText = false;
            this._loaded = ok;
            this._dirty = false;
            this._entry.reactive = ok;
            if (!ok)
                this._card.setDetail('Erro ao ler notas (gravação pausada)');
            else
                this._updateCount();
        }
    }

    _copyAll() {
        if (!this._entry.text)
            return;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._entry.text);
        this._card.setDetail('Copiado para a área de transferência');
    }

    _clearClicked() {
        if (!this._entry.text.trim())
            return;
        if (!this._clearConfirm) {
            this._clearConfirm = true;
            if (this._footerHint)
                this._footerHint.text = 'Clique novamente para limpar';
            this._clearBtn?.add_style_class_name('sd-card-ico-btn-warn');
            if (this._clearTimer)
                GLib.source_remove(this._clearTimer);
            this._clearTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                this._clearTimer = 0;
                this._resetClear();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._resetClear();
        this._entry.text = '';
    }

    _resetClear() {
        this._clearConfirm = false;
        if (this._footerHint)
            this._footerHint.text = '';
        this._clearBtn?.remove_style_class_name('sd-card-ico-btn-warn');
    }

    _updateCount() {
        const raw = this._entry.text;
        const t = raw.trim();
        this._card.setActive(Boolean(t));
        if (this._clearBtn)
            this._clearBtn.visible = Boolean(t);
        if (!t) {
            this._card.setDetail('Vazio');
            return;
        }
        const words = t.split(/\s+/).filter(Boolean).length;
        const lines = t.split(/\n/).filter(Boolean).length;
        this._card.setDetail(`${words} ${words === 1 ? 'palavra' : 'palavras'} · ${lines} ${lines === 1 ? 'linha' : 'linhas'}`);
    }

    _scheduleSave() {
        if (this._applyingText || !this._loaded)
            return;
        this._dirty = true;
        this._updateCount();
        if (this._saveId)
            GLib.source_remove(this._saveId);
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 800, () => {
            this._saveId = 0;
            this._save();
            return GLib.SOURCE_REMOVE;
        });
    }

    _save(syncNow = false) {
        if (!this._loaded)
            return;
        const text = this._entry.text;
        const localFile = this._localFile;
        const syncPath = this._syncFile;
        const gen = this._loadGen;
        const seq = ++this._writeSeq;
        if (syncNow) {
            this._dirty = false;
            try {
                GLib.mkdir_with_parents(DIR, 0o700);
                GLib.file_set_contents(localFile, text);
                GLib.chmod(localFile, 0o600);
            } catch (e) {
                console.error(`[meny] notas: ${e.message}`);
            }
            if (syncPath)
                this._writeQueue = this._writeQueue.then(() => this._push(text, syncPath));
            return;
        }
        // Serializa gravações para impedir corrida entre escritas assíncronas consecutivas
        this._writeQueue = this._writeQueue.then(() =>
            writeTextAsync(localFile, text)
                .then(() => this._push(text, syncPath))
                .catch(e => console.error(`[meny] notas: ${e.message}`))
                .finally(() => {
                    if (gen === this._loadGen && seq === this._writeSeq)
                        this._dirty = false;
                })
        );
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
        if (this._clearTimer)
            GLib.source_remove(this._clearTimer);
        this._clearTimer = 0;
        this._settings?.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._save(true);
        }
        this._saveId = 0;
        super.destroy();
    }
});
