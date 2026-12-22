// Applet Downloads: acompanha a pasta Downloads (arquivos em andamento e os mais recentes).
// Reconhece os parciais do Firefox (.part), Chrome/Edge/Brave (.crdownload) e Safari-like (.download).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

const PARTIAL = /\.(part|crdownload|download|opdownload)$/i;
const MAX_ITEMS = 12;

function fmtSize(b) {
    if (b >= 1073741824)
        return `${(b / 1073741824).toFixed(1)} GB`;
    if (b >= 1048576)
        return `${(b / 1048576).toFixed(1)} MB`;
    if (b >= 1024)
        return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
}

function ago(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60)
        return 'agora';
    if (s < 3600)
        return `há ${Math.floor(s / 60)} min`;
    if (s < 86400)
        return `há ${Math.floor(s / 3600)} h`;
    return `há ${Math.floor(s / 86400)} d`;
}

export const DownloadsApplet = GObject.registerClass(
class DownloadsApplet extends Applet {
    _init(ctx) {
        super._init('downloads', 'Downloads');
        this._settings = ctx.settings;
        this._items = [];
        this._sizes = new Map();   // arquivo parcial -> {size, t}
        this._partials = new Set();
        this._unseen = 0;
        this._destroyed = false;

        this._dir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ??
            GLib.build_filenamev([GLib.get_home_dir(), 'Downloads']);

        this._icon = new St.Icon({icon_name: 'folder-download-symbolic', style_class: 'system-status-icon', reactive: false});
        this._badge = new St.Widget({style_class: 'painel-mail-badge painel-mail-badge-dot', width: 8, height: 8,
            reactive: false, x_expand: true, y_expand: true, x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START, visible: false});
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), reactive: false});
        stack.add_child(this._icon);
        stack.add_child(this._badge);
        this._iconBox.add_child(stack);

        this._card = this.addWidget(new MenuCard({iconName: 'document-save-symbolic', title: 'Downloads', detail: ''}));
        this._card.addAction('folder-download-symbolic', 'Abrir a pasta Downloads', () => this._openFolder());
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        const scroll = new St.ScrollView({x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true, style_class: 'meny-thin-scroll', style: 'max-height: 400px;'});
        scroll.set_child(this._list);
        this.addWidget(scroll);

        const file = Gio.File.new_for_path(this._dir);
        if (file.query_exists(null)) {
            try {
                this._monitor = file.monitor_directory(Gio.FileMonitorFlags.NONE, null);
                this._monitor.connect('changed', () => this._scheduleScan());
            } catch (e) {
                console.error(`[meny] downloads: ${e.message}`);
            }
        }
        if (!this._monitor) {
            // sem pasta ou sem monitor de arquivos: confere de tempos em tempos
            this._slowId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
                this._scan();
                return GLib.SOURCE_CONTINUE;
            });
        }
        this._scan(true);
    }

    onOpen() {
        this._unseen = 0;
        this._syncBadge();
        this._scan();
    }

    _scheduleScan() {
        // enquanto há download ativo o _pollId já faz a varredura de 1 em 1 s
        if (this._scanId || this._pollId)
            return;
        this._scanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._scanId = 0;
            this._scan();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scan(first = false) {
        if (this._destroyed || this._scanning)
            return;
        this._scanning = true;
        const dir = Gio.File.new_for_path(this._dir);
        dir.enumerate_children_async('standard::name,standard::size,standard::content-type,standard::icon,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, null, (d, res) => {
                try {
                    const en = d.enumerate_children_finish(res);
                    const infos = [];
                    const nextBatch = () => {
                        if (this._destroyed) {
                            this._scanning = false;
                            en.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            return;
                        }
                        en.next_files_async(100, GLib.PRIORITY_DEFAULT, null, (e, r) => {
                            try {
                                const batch = e.next_files_finish(r);
                                if (batch.length) {
                                    infos.push(...batch);
                                    nextBatch();
                                    return;
                                }
                                e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                this._scanning = false;
                                if (!this._destroyed)
                                    this._apply(infos, first);
                            } catch (_err) {
                                this._scanning = false;
                                e.close_async(GLib.PRIORITY_DEFAULT, null, null);
                            }
                        });
                    };
                    nextBatch();
                } catch (_e) {
                    this._scanning = false;
                    if (!this._destroyed)
                        this._card.setDetail('Pasta de downloads indisponível');
                }
            });
    }

    _apply(infos, first) {
        const now = Date.now();
        const items = infos.filter(i => !i.get_name().startsWith('.') || PARTIAL.test(i.get_name())).map(i => {
            const name = i.get_name();
            const partial = PARTIAL.test(name);
            const mtime = i.get_modification_date_time()?.to_unix() * 1000 || now;
            return {name, partial, size: i.get_size(), mtime, icon: i.get_icon(), shown: name.replace(PARTIAL, '')};
        }).filter(it => !it.partial || now - it.mtime < 60 * 1000 || this._partials.has(it.name))
            .sort((a, b) => b.mtime - a.mtime).slice(0, MAX_ITEMS);

        // velocidade dos parciais
        for (const it of items.filter(x => x.partial)) {
            const prev = this._sizes.get(it.name);
            it.speed = prev && now > prev.t ? Math.max(0, (it.size - prev.size) / ((now - prev.t) / 1000)) : 0;
            this._sizes.set(it.name, {size: it.size, t: now});
        }
        const nowPartials = new Set(items.filter(x => x.partial).map(x => x.name));
        // um parcial sumiu e o arquivo final existe: download concluído
        if (!first) {
            for (const name of this._partials) {
                if (nowPartials.has(name))
                    continue;
                const finalName = name.replace(PARTIAL, '');
                const done = items.find(i => i.name === finalName);
                if (done) {
                    this._unseen++;
                    this._notifyDone(done);
                }
                this._sizes.delete(name);
            }
        }
        this._partials = nowPartials;
        this._items = items;
        if (this.menu.isOpen)
            this._render();
        this._syncBadge();
        this._syncPoll();
    }

    _syncPoll() {
        // enquanto há download em andamento, confere o tamanho a cada segundo
        if (this._partials.size && !this._pollId) {
            this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (!this._partials.size) {
                    this._pollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._scan();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _syncBadge() {
        const active = this._partials.size;
        this._badge.visible = active > 0 || this._unseen > 0;
        this._icon.icon_name = active ? 'folder-download-symbolic' : 'folder-download-symbolic';
        if (active)
            this._icon.add_style_class_name('agenda-urgent');
        else
            this._icon.remove_style_class_name('agenda-urgent');
        this._card.setDetail(active ? `${active} em andamento` : (this._items.length ? 'Recentes' : 'Nada por aqui'));
    }

    _render() {
        this._list.destroy_all_children();
        if (!this._items.length) {
            this._list.add_child(new St.Label({text: 'Nenhum download recente.', style_class: 'agenda-empty'}));
            return;
        }
        for (const it of this._items) {
            const row = new St.Button({style_class: 'agenda-row button', can_focus: true, x_expand: true});
            const box = new St.BoxLayout({x_expand: true, style_class: 'agenda-info'});
            box.add_child(new St.Icon({gicon: it.icon, icon_size: 24, y_align: Clutter.ActorAlign.CENTER}));
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
                style_class: 'agenda-info'});
            const title = new St.Label({text: it.shown, style_class: 'agenda-title'});
            title.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
            col.add_child(title);
            const sub = it.partial
                ? `Baixando · ${fmtSize(it.size)}${it.speed ? ` · ${fmtSize(it.speed)}/s` : ''}`
                : `${fmtSize(it.size)} · ${ago(it.mtime)}`;
            col.add_child(new St.Label({text: sub, style_class: 'agenda-when'}));
            box.add_child(col);
            row.set_child(box);
            row.connect('clicked', (_b, button) => {
                if (it.partial)
                    return;
                if (button === 3)
                    this._reveal(it.name);
                else
                    this._open(it.name);
            });
            row.button_mask = St.ButtonMask.ONE | St.ButtonMask.THREE;
            this._list.add_child(row);
        }
    }

    _open(name) {
        this.menu.close(false);
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(GLib.build_filenamev([this._dir, name])).get_uri(),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir download: ${e.message}`);
        }
    }

    _reveal(name) {
        this.menu.close(false);
        const uri = Gio.File.new_for_path(GLib.build_filenamev([this._dir, name])).get_uri();
        Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1', 'org.freedesktop.FileManager1',
            'ShowItems', new GLib.Variant('(ass)', [[uri], '']), null, Gio.DBusCallFlags.NONE, 3000, null, null);
    }

    _openFolder() {
        this.menu.close(false);
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(this._dir).get_uri(),
                global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir pasta: ${e.message}`);
        }
    }

    _notifyDone(it) {
        if (!this._settings.get_boolean('downloads-notify'))
            return;
        try {
            if (!this._src) {
                this._src = new MessageTray.Source({title: 'Downloads', iconName: 'folder-download-symbolic'});
                this._src.connect('destroy', () => (this._src = null));
                Main.messageTray.add(this._src);
            }
            const n = new MessageTray.Notification({source: this._src, title: 'Download concluído',
                body: `${it.shown} · ${fmtSize(it.size)}`, iconName: 'folder-download-symbolic'});
            n.connect('activated', () => this._open(it.name));
            n.addAction('Abrir', () => this._open(it.name));
            this._src.addNotification(n);
        } catch (e) {
            console.error(`[meny] aviso de download: ${e.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        this._monitor?.cancel();
        if (this._slowId)
            GLib.source_remove(this._slowId);
        this._slowId = 0;
        if (this._scanId)
            GLib.source_remove(this._scanId);
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._scanId = this._pollId = 0;
        this._src?.destroy();
        super.destroy();
    }
});
