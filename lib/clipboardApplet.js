// Applet Área de transferência: histórico nativo do Meny (texto, links, cores e imagens)
// no padrão gnome-blur, com atalho Super+V, modo privado, filtro de senhas e integração
// com GSConnect / KDE Connect (Android, Windows e Linux).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {getSmartActions} from './clipboardActions.js';
import {fuzzyMatch} from './fuzzySearch.js';
import {imageContent} from './imageUtil.js';

const BASE_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny', 'clipboard']);
const HIST_FILE = GLib.build_filenamev([BASE_DIR, 'history.json']);
const DEC = new TextDecoder();
const ENC = new TextEncoder();

const SECRET_MIMES = new Set([
    'x-kde-passwordManagerHint',
    'application/x-gnome-password',
    'text/x-password',
]);
const URL_RE = /^https?:\/\/\S+$/i;
const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$|^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*[\d.]+)?\s*\)$/i;
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'];

const GSCONNECT_BUS = 'org.gnome.Shell.Extensions.GSConnect';
const GSCONNECT_PATH = '/org/gnome/Shell/Extensions/GSConnect';

function classifyText(text) {
    const t = text.trim();
    if (URL_RE.test(t))
        return 'link';
    if (COLOR_RE.test(t))
        return 'color';
    return 'text';
}

function hashBytes(bytes) {
    return GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256, bytes).slice(0, 16);
}

function readJsonAsync(path) {
    return new Promise((resolve, reject) => {
        Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
            try {
                const [, bytes] = f.load_contents_finish(res);
                resolve(JSON.parse(DEC.decode(bytes)));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function writeBytesPrivateAsync(path, bytes) {
    return new Promise((resolve, reject) => {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
        } catch (_e) { /* já existe */ }
        Gio.File.new_for_path(path).replace_contents_bytes_async(
            bytes, null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
            null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}

export const ClipboardApplet = GObject.registerClass(
class ClipboardApplet extends Applet {
    _init(ctx) {
        super._init('clipboard', 'Área de transferência');
        this._settings = ctx.settings;
        this._items = [];
        this._filter = 'all';
        this._query = '';
        this._paused = false;
        this._ignoreNext = false;
        this._destroyed = false;
        this._focusId = 0;
        this._gsDevices = [];
        this._thumbCache = new Map();

        this._icon = new St.Icon({
            icon_name: 'edit-paste-symbolic',
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._icon);

        this._card = this.addWidget(new MenuCard({
            iconName: 'edit-paste-symbolic',
            title: 'Área de transferência',
            detail: 'Vazio',
        }));
        this.menu.box.add_style_class_name('meny-clip-menu');
        this._pauseBtn = this._card.addAction('media-playback-pause-symbolic', 'Pausar histórico (modo privado)', () => this._togglePause());
        this._clearBtn = this._card.addAction('edit-clear-all-symbolic', 'Limpar histórico (mantém fixados)', () => this._clearUnpinned());
        this._clearBtn.add_style_class_name('sd-card-ico-btn-danger');
        this._clearBtn.visible = false;

        // busca + filtros (visíveis quando há itens)
        this._controlsBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'meny-clip-controls',
            visible: false,
        });
        this._search = new St.Entry({
            style_class: 'meny-quick-entry',
            can_focus: true,
            x_expand: true,
            hint_text: 'Buscar no histórico…',
        });
        this._search.clutter_text.connect('text-changed', () => {
            this._query = this._search.text.trim().toLowerCase();
            this._renderList();
        });
        this._controlsBox.add_child(this._search);

        this._filterBtns = new Map();
        const filters = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
        filters.layout_manager.homogeneous = true;
        for (const [id, label] of [
            ['all', 'Todos'], ['pinned', 'Fixados'], ['link', 'Links'],
            ['color', 'Cores'], ['image', 'Imagens'],
        ]) {
            const b = new St.Button({
                label,
                style_class: `button sd-cc-pill${id === 'all' ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => this._setFilter(id));
            filters.add_child(b);
            this._filterBtns.set(id, b);
        }
        this._controlsBox.add_child(filters);
        this.addWidget(this._controlsBox);

        // faixa discreta de dispositivos conectados no GSConnect / KDE Connect
        this._gsRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-box meny-clip-gs', visible: false});
        this._gsIcon = new St.Icon({icon_name: 'phone-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
        this._gsLabel = new St.Label({text: '', x_expand: true, y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-cc-sub'});
        const gsPush = new St.Button({
            label: 'Enviar atual',
            style_class: 'button sd-cc-pill',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        gsPush.connect('clicked', () => this._pushToGsConnect());
        this._gsRow.add_child(this._gsIcon);
        this._gsRow.add_child(this._gsLabel);
        this._gsRow.add_child(gsPush);
        this.addWidget(this._gsRow);

        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
        });
        this._scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            style_class: 'meny-thin-scroll',
            style: 'max-height: 360px;',
            visible: false,
        });
        this._scroll.set_child(this._list);
        this.addWidget(this._scroll);

        // clique do meio pausa/retoma rapidamente
        this.onStageEvent(event => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === 2) {
                this._togglePause();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._selection = global.display.get_selection();
        this._selection.connectObject('owner-changed', (_sel, type) => {
            if (type === Meta.SelectionType.SELECTION_CLIPBOARD)
                this._onClipboardChanged();
        }, this);

        this._bindShortcut();
        this._load();
        this._refreshGsConnect();
    }

    _bindShortcut() {
        try {
            Main.wm.addKeybinding(
                'clipboard-shortcut',
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => this.menu.toggle()
            );
            this._keyBound = true;
        } catch (e) {
            console.error(`[meny] atalho clipboard: ${e.message}`);
        }
    }

    _togglePause() {
        this._paused = !this._paused;
        this._icon.opacity = this._paused ? 130 : 255;
        this._pauseBtn.child.icon_name = this._paused ? 'media-playback-start-symbolic' : 'media-playback-pause-symbolic';
        this._pauseBtn.accessible_name = this._paused ? 'Retomar histórico' : 'Pausar histórico (modo privado)';
        if (this._paused)
            this._pauseBtn.add_style_class_name('sd-card-ico-btn-warn');
        else
            this._pauseBtn.remove_style_class_name('sd-card-ico-btn-warn');
        this._card.setActive(!this._paused);
        this._syncHeader();
    }

    _setFilter(id) {
        this._filter = id;
        for (const [k, btn] of this._filterBtns) {
            if (k === id)
                btn.add_style_class_name('sd-cc-pill-on');
            else
                btn.remove_style_class_name('sd-cc-pill-on');
        }
        this._renderList();
    }

    _onClipboardChanged() {
        if (this._destroyed)
            return;
        if (this._ignoreNext) {
            this._ignoreNext = false;
            return;
        }
        if (this._paused)
            return;
        const mimes = this._selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ?? [];
        if (!mimes.length || mimes.some(m => SECRET_MIMES.has(m)))
            return;

        // imagem tem prioridade se não houver texto útil
        const imgMime = IMAGE_MIMES.find(m => mimes.includes(m));
        const hasText = mimes.some(m => m === 'text/plain;charset=utf-8' || m === 'text/plain' || m === 'UTF8_STRING');

        if (imgMime && !hasText) {
            this._captureImage(imgMime);
            return;
        }
        if (hasText) {
            St.Clipboard.get_default().get_text(St.ClipboardType.CLIPBOARD, (_cb, text) => {
                if (this._destroyed || !text || !text.trim())
                    return;
                this._addText(text);
            });
        }
    }

    _captureImage(mime) {
        St.Clipboard.get_default().get_content(St.ClipboardType.CLIPBOARD, mime, (_cb, bytes) => {
            if (this._destroyed || !bytes || bytes.get_size() === 0 || bytes.get_size() > 8 * 1024 * 1024)
                return;
            const hash = hashBytes(bytes);
            const ext = mime.includes('jpeg') ? 'jpg' : (mime.includes('webp') ? 'webp' : 'png');
            const filename = `img-${hash}.${ext}`;
            const fullPath = GLib.build_filenamev([BASE_DIR, filename]);
            writeBytesPrivateAsync(fullPath, bytes).then(() => {
                if (this._destroyed)
                    return;
                this._addItem({
                    id: `img:${hash}`,
                    kind: 'image',
                    mime,
                    file: filename,
                    size: bytes.get_size(),
                    pinned: false,
                    ts: Date.now(),
                });
            }).catch(e => console.error(`[meny] clipboard imagem: ${e.message}`));
        });
    }

    _addText(text) {
        // Não persiste segredos/chaves de API óbvias no histórico em disco
        const secretRe = /\b(sbp_[A-Za-z0-9]{16,}|sb_secret_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z\-_]{30,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
        if (secretRe.test(text))
            return;
        const clean = text.length > 20000 ? text.slice(0, 20000) : text;
        const hash = hashBytes(new GLib.Bytes(ENC.encode(clean)));
        this._addItem({
            id: `txt:${hash}`,
            kind: classifyText(clean),
            text: clean,
            pinned: false,
            ts: Date.now(),
        });
    }

    _addItem(item) {
        const existingIdx = this._items.findIndex(it => it.id === item.id);
        if (existingIdx >= 0) {
            item.pinned = this._items[existingIdx].pinned;
            this._items.splice(existingIdx, 1);
        }
        this._items.unshift(item);
        this._trim();
        this._save();
        this._syncHeader();
        if (this.menu.isOpen)
            this._renderList();
    }

    _trim() {
        const max = Math.max(10, this._settings.get_int('clipboard-max-items'));
        const pinned = this._items.filter(it => it.pinned);
        const regular = this._items.filter(it => !it.pinned);
        const removed = regular.slice(max);
        this._items = [...pinned, ...regular.slice(0, max)]
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.ts - a.ts);
        for (const r of removed)
            this._deleteImageFile(r);
    }

    _deleteImageFile(item) {
        if (item.kind !== 'image' || !item.file)
            return;
        this._thumbCache.delete(item.file);
        try {
            Gio.File.new_for_path(GLib.build_filenamev([BASE_DIR, item.file])).delete_async(
                GLib.PRIORITY_DEFAULT, null, null);
        } catch (_e) { /* já removido */ }
    }

    _clearUnpinned() {
        const removed = this._items.filter(it => !it.pinned);
        for (const r of removed)
            this._deleteImageFile(r);
        this._items = this._items.filter(it => it.pinned);
        this._save();
        this._syncHeader();
        this._renderList();
    }

    _removeItem(item) {
        const i = this._items.indexOf(item);
        if (i < 0)
            return;
        this._items.splice(i, 1);
        this._deleteImageFile(item);
        this._save();
        this._syncHeader();
        this._renderList();
    }

    _togglePin(item) {
        item.pinned = !item.pinned;
        this._items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.ts - a.ts);
        this._save();
        this._syncHeader();
        this._renderList();
    }

    _copyBack(item) {
        this.menu.close(false);
        if (!this._paused)
            this._ignoreNext = true;
        if (item.kind === 'image' && item.file) {
            const path = GLib.build_filenamev([BASE_DIR, item.file]);
            Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
                try {
                    const [, bytes] = f.load_contents_finish(res);
                    St.Clipboard.get_default().set_content(
                        St.ClipboardType.CLIPBOARD, item.mime || 'image/png', new GLib.Bytes(bytes));
                } catch (e) {
                    console.error(`[meny] copiar imagem: ${e.message}`);
                }
            });
        } else if (item.text) {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, item.text);
        }
        item.ts = Date.now();
        this._items.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.ts - a.ts);
        this._save();
    }

    _copyTransformed(text, actionLabel) {
        if (!text)
            return;
        this.menu.close(false);
        if (!this._paused)
            this._ignoreNext = true;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
        try {
            const gicon = new Gio.ThemedIcon({name: 'edit-paste-symbolic'});
            const msg = `Copiado · ${actionLabel}`;
            if (Main.osdWindowManager.showAll)
                Main.osdWindowManager.showAll(gicon, msg, null, 1);
            else
                Main.osdWindowManager.show(-1, gicon, msg, null, 1);
        } catch (_e) {}
    }

    _safeItemImagePath(item) {
        if (!item?.file || typeof item.file !== 'string')
            return null;
        if (GLib.path_get_basename(item.file) !== item.file)
            return null;
        return GLib.build_filenamev([BASE_DIR, item.file]);
    }

    _runSmartAction(item, act) {
        if (act.type === 'transform') {
            const out = act.run?.();
            if (out)
                this._copyTransformed(out, act.label);
            return;
        }
        if (act.type === 'dropshelf') {
            this.menu.close(false);
            const srcPath = this._safeItemImagePath(item);
            if (!srcPath)
                return;
            if (!global._shelldeck?.dropShelf?.addPaths) {
                Main.notify('Drop Shelf', 'Ative o Drop Shelf nas preferências do ShellDeck.');
                return;
            }
            // Copia para diretório privado do usuário ($XDG_RUNTIME_DIR) com nome amigável
            // para que mover da Drop Shelf nunca remova o arquivo interno do histórico.
            const ext = item.mime === 'image/jpeg' ? 'jpg' : item.mime === 'image/webp' ? 'webp' : 'png';
            const runtimeDir = GLib.get_user_runtime_dir() || GLib.get_tmp_dir();
            const tmpPath = GLib.build_filenamev([runtimeDir, `shelldeck-clip-${Date.now()}.${ext}`]);
            const srcFile = Gio.File.new_for_path(srcPath);
            const dstFile = Gio.File.new_for_path(tmpPath);
            srcFile.copy_async(dstFile, Gio.FileCopyFlags.OVERWRITE, GLib.PRIORITY_DEFAULT, null, null, (f, res) => {
                if (this._destroyed)
                    return;
                try {
                    f.copy_finish(res);
                    global._shelldeck?.dropShelf?.addPaths?.([tmpPath], {autoOpen: true});
                } catch (e) {
                    console.error(`[meny] clipboard dropshelf copy: ${e.message}`);
                }
            });
            return;
        }
        if (act.type === 'gemini-text') {
            this.menu.close(false);
            if (global._shelldeck?.gemini?.askDirect)
                global._shelldeck.gemini.askDirect(act.prompt || item.text);
            else
                Main.notify('Gemini', 'Overlay do Gemini indisponível no momento.');
            return;
        }
        if (act.type === 'gemini-image') {
            this.menu.close(false);
            const path = this._safeItemImagePath(item);
            if (!path)
                return;
            Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, bytes] = f.load_contents_finish(res);
                    if (global._shelldeck?.gemini?.openWithImage)
                        global._shelldeck.gemini.openWithImage(bytes, '');
                    else
                        Main.notify('Gemini', 'Overlay do Gemini indisponível no momento.');
                } catch (e) {
                    console.error(`[meny] clipboard gemini image: ${e.message}`);
                }
            });
        }
    }

    // ---------------- GSConnect / KDE Connect ----------------
    _refreshGsConnect() {
        Gio.DBus.session.call(
            GSCONNECT_BUS, GSCONNECT_PATH, 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects',
            null, new GLib.VariantType('(a{oa{sa{sv}}})'), Gio.DBusCallFlags.NONE, 2000, null,
            (conn, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [objs] = conn.call_finish(res).deepUnpack();
                    const devs = [];
                    for (const [path, ifaces] of Object.entries(objs)) {
                        const dev = ifaces['org.gnome.Shell.Extensions.GSConnect.Device'];
                        if (!dev)
                            continue;
                        const connected = !!dev.Connected?.deepUnpack();
                        const paired = !!dev.Paired?.deepUnpack();
                        if (!connected || !paired)
                            continue;
                        devs.push({
                            path,
                            name: dev.Name?.deepUnpack() ?? 'Dispositivo',
                            type: dev.Type?.deepUnpack() ?? 'phone',
                        });
                    }
                    this._gsDevices = devs;
                } catch (_e) {
                    this._gsDevices = [];
                }
                this._syncGsRow();
            });
    }

    _syncGsRow() {
        const n = this._gsDevices.length;
        this._gsRow.visible = n > 0;
        if (n > 0) {
            const names = this._gsDevices.map(d => d.name).join(', ');
            this._gsLabel.text = `KDE Connect · ${names}`;
        }
        this._syncHeader();
    }

    _pushToGsConnect() {
        for (const d of this._gsDevices) {
            Gio.DBus.session.call(
                GSCONNECT_BUS, d.path, 'org.gtk.Actions', 'Activate',
                new GLib.Variant('(sava{sv})', ['clipboardPush', [], {}]),
                null, Gio.DBusCallFlags.NONE, 3000, null, null);
        }
        if (this._gsDevices.length)
            this._card.setDetail(`Enviado para ${this._gsDevices.map(d => d.name).join(', ')}`);
    }

    // ---------------- persistência assíncrona ----------------
    async _load() {
        try {
            const data = await readJsonAsync(HIST_FILE);
            if (!this._destroyed && Array.isArray(data))
                this._items = data;
        } catch (_e) { /* primeiro uso */ }
        if (!this._destroyed) {
            this._syncHeader();
            this._renderList();
        }
    }

    _save() {
        const bytes = new GLib.Bytes(ENC.encode(JSON.stringify(this._items)));
        writeBytesPrivateAsync(HIST_FILE, bytes)
            .catch(e => console.error(`[meny] salvar clipboard: ${e.message}`));
    }

    // ---------------- renderização ----------------
    _syncHeader() {
        const total = this._items.length;
        const hasUnpinned = this._items.some(it => !it.pinned);
        this._clearBtn.visible = hasUnpinned;
        this._controlsBox.visible = total > 0;

        if (this._paused) {
            this._card.setDetail('Pausado (modo privado)');
            return;
        }
        if (!total) {
            this._card.setDetail(this._gsDevices.length ? 'Vazio · KDE Connect conectado' : 'Vazio');
            return;
        }
        const gs = this._gsDevices.length ? ` · ${this._gsDevices.length} disp.` : '';
        this._card.setDetail(`${total} ${total === 1 ? 'item' : 'itens'}${gs}`);
    }

    _filtered() {
        return this._items.filter(it => {
            if (this._filter === 'pinned' && !it.pinned)
                return false;
            if (this._filter !== 'all' && this._filter !== 'pinned' && it.kind !== this._filter)
                return false;
            if (this._query) {
                const hay = it.text ?? it.file ?? '';
                const fuzzy = this._settings?.get_boolean('fuzzy-search-enabled') ?? true;
                if (!fuzzyMatch(hay, this._query, fuzzy))
                    return false;
            }
            return true;
        });
    }

    _renderList() {
        this._list.destroy_all_children();
        if (!this._items.length) {
            this._scroll.visible = false;
            return;
        }
        this._scroll.visible = true;
        const items = this._filtered();
        if (!items.length) {
            this._list.add_child(new St.Label({text: 'Nenhum item corresponde ao filtro.', style_class: 'agenda-empty'}));
            return;
        }
        for (const it of items)
            this._list.add_child(this._buildRow(it));
    }

    _buildRow(it) {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: `agenda-row meny-clip-row meny-clip-card${it.pinned ? ' meny-clip-pinned' : ''}`,
            x_expand: true,
        });
        const row = new St.BoxLayout({
            x_expand: true,
            style_class: 'meny-clip-row-top',
        });

        const mainBtn = new St.Button({
            style_class: 'meny-disk-main',
            can_focus: true,
            x_expand: true,
        });
        const content = new St.BoxLayout({x_expand: true, style_class: 'meny-clip-inner'});

        if (it.kind === 'color') {
            content.add_child(new St.Widget({
                style_class: 'meny-clip-swatch',
                y_align: Clutter.ActorAlign.CENTER,
                style: `background-color: ${it.text.trim()};`,
            }));
        } else if (it.kind === 'link') {
            content.add_child(new St.Icon({
                icon_name: 'web-browser-symbolic',
                icon_size: 16,
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        if (it.kind === 'image') {
            const thumb = new St.Widget({
                style_class: 'meny-clip-thumb',
                width: 96,
                height: 56,
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
            });
            this._loadThumb(it.file, thumb);
            content.add_child(thumb);
            const kb = Math.max(1, Math.round((it.size ?? 0) / 1024));
            content.add_child(new St.Label({
                text: `Imagem · ${kb} KB`,
                style_class: 'agenda-when',
                y_align: Clutter.ActorAlign.CENTER,
                x_expand: true,
            }));
        } else {
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-info'});
            const preview = it.text.replace(/\s+/g, ' ').trim().slice(0, 140);
            const lbl = new St.Label({text: preview, style_class: 'meny-clip-text'});
            lbl.clutter_text.line_wrap = true;
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(lbl);
            if (it.text.length > 140)
                col.add_child(new St.Label({text: `${it.text.length} caracteres`, style_class: 'agenda-when'}));
            content.add_child(col);
        }

        mainBtn.set_child(content);
        mainBtn.connect('clicked', () => this._copyBack(it));
        row.add_child(mainBtn);

        const actions = new St.BoxLayout({style_class: 'painel-mail-actions', y_align: Clutter.ActorAlign.CENTER});
        if (it.kind === 'link') {
            const open = new St.Button({
                style_class: 'icon-button flat painel-mail-action',
                can_focus: true,
                accessible_name: 'Abrir link',
                child: new St.Icon({icon_name: 'external-link-symbolic', icon_size: 13}),
            });
            open.connect('clicked', () => {
                this.menu.close(false);
                try {
                    Gio.AppInfo.launch_default_for_uri(it.text.trim(), global.create_app_launch_context(0, -1));
                } catch (e) {
                    console.error(`[meny] abrir link: ${e.message}`);
                }
            });
            actions.add_child(open);
        }
        const smartEnabled = this._settings?.get_boolean('clipboard-smart-actions-enabled') ?? true;
        let smartBar = null;
        if (smartEnabled && (it.kind === 'image' || it.text?.trim())) {
            smartBar = new St.BoxLayout({
                style_class: 'meny-clip-smart-bar',
                x_expand: true,
                visible: false,
            });
            let populated = false;

            const smartBtn = new St.Button({
                style_class: 'icon-button flat painel-mail-action',
                can_focus: true,
                accessible_name: 'Ações inteligentes',
                child: new St.Icon({icon_name: 'starred-symbolic', icon_size: 13}),
            });
            smartBtn.connect('clicked', () => {
                if (!populated) {
                    populated = true;
                    const smartActions = getSmartActions(it);
                    if (!smartActions.length) {
                        smartBar.add_child(new St.Label({
                            text: 'Sem ações extras para este item',
                            style_class: 'agenda-when',
                        }));
                    } else {
                        for (const act of smartActions) {
                            const chipInner = new St.BoxLayout({style_class: 'meny-clip-smart-chip-inner'});
                            chipInner.add_child(new St.Icon({
                                icon_name: act.icon,
                                icon_size: 11,
                                y_align: Clutter.ActorAlign.CENTER,
                            }));
                            chipInner.add_child(new St.Label({
                                text: act.label,
                                y_align: Clutter.ActorAlign.CENTER,
                            }));
                            const chipBtn = new St.Button({
                                style_class: 'button meny-clip-smart-chip',
                                can_focus: true,
                                child: chipInner,
                            });
                            chipBtn.connect('clicked', () => this._runSmartAction(it, act));
                            smartBar.add_child(chipBtn);
                        }
                    }
                }
                smartBar.visible = !smartBar.visible;
                if (smartBar.visible)
                    smartBtn.add_style_class_name('meny-clip-smart-active');
                else
                    smartBtn.remove_style_class_name('meny-clip-smart-active');
            });
            actions.add_child(smartBtn);
        }

        const pin = new St.Button({
            style_class: `icon-button flat painel-mail-action${it.pinned ? ' meny-clip-pin-on' : ''}`,
            can_focus: true,
            accessible_name: it.pinned ? 'Desafixar' : 'Fixar',
            child: new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 13}),
        });
        pin.connect('clicked', () => this._togglePin(it));
        actions.add_child(pin);

        const del = new St.Button({
            style_class: 'icon-button flat painel-mail-action',
            can_focus: true,
            accessible_name: 'Remover',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        del.connect('clicked', () => this._removeItem(it));
        actions.add_child(del);

        row.add_child(actions);
        card.add_child(row);
        if (smartBar)
            card.add_child(smartBar);
        return card;
    }

    _loadThumb(filename, actor) {
        const cached = this._thumbCache.get(filename);
        if (cached) {
            actor.content = cached;
            return;
        }
        const path = GLib.build_filenamev([BASE_DIR, filename]);
        Gio.File.new_for_path(path).load_contents_async(null, (f, res) => {
            if (this._destroyed || !actor.get_stage())
                return;
            try {
                const [, bytes] = f.load_contents_finish(res);
                const c = imageContent(new GLib.Bytes(bytes));
                if (c) {
                    this._thumbCache.set(filename, c);
                    actor.content = c;
                }
            } catch (_e) { /* imagem ausente */ }
        });
    }

    onOpen() {
        this._refreshGsConnect();
        this._syncHeader();
        this._renderList();
        if (this._items.length) {
            if (this._focusId)
                GLib.source_remove(this._focusId);
            this._focusId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._focusId = 0;
                if (!this._destroyed && this._search.get_stage())
                    global.stage.set_key_focus(this._search.clutter_text);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._keyBound)
            Main.wm.removeKeybinding('clipboard-shortcut');
        if (this._focusId)
            GLib.source_remove(this._focusId);
        this._focusId = 0;
        this._selection?.disconnectObject(this);
        this._selection = null;
        this._thumbCache.clear();
        super.destroy();
    }
});
