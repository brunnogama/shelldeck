// Applet Discos e Montagens: pendrives, HDs externos, montagens de rede e espaço livre do sistema (zero subprocessos).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

function fmtBytes(b) {
    if (b >= 1099511627776)
        return `${(b / 1099511627776).toFixed(2)} TB`;
    if (b >= 1073741824)
        return `${(b / 1073741824).toFixed(1)} GB`;
    if (b >= 1048576)
        return `${Math.round(b / 1048576)} MB`;
    return `${Math.round(b / 1024)} KB`;
}

function fsInfoAsync(file) {
    return new Promise(resolve => {
        file.query_filesystem_info_async('filesystem::size,filesystem::free,filesystem::used',
            GLib.PRIORITY_DEFAULT, null, (f, res) => {
                try {
                    const info = f.query_filesystem_info_finish(res);
                    const total = info.get_attribute_uint64('filesystem::size');
                    const free = info.get_attribute_uint64('filesystem::free');
                    const used = info.has_attribute('filesystem::used')
                        ? info.get_attribute_uint64('filesystem::used')
                        : Math.max(0, total - free);
                    resolve(total > 0 ? {total, free, used, pct: Math.min(100, Math.round(100 * used / total))} : null);
                } catch (_e) {
                    resolve(null);
                }
            });
    });
}

function fsIdOf(path) {
    try {
        return Gio.File.new_for_path(path)
            .query_info('id::filesystem', Gio.FileQueryInfoFlags.NONE, null)
            .get_attribute_string('id::filesystem');
    } catch (_e) {
        return null;
    }
}

export const DiscosApplet = GObject.registerClass(
class DiscosApplet extends Applet {
    _init(_ctx) {
        super._init('discos', 'Discos e montagens');
        this._destroyed = false;
        this._busy = false;

        this._pill = new St.BoxLayout({style_class: 'sd-bar-pill sd-disk-pill'});
        this._icon = new St.Icon({
            icon_name: 'drive-harddisk-symbolic',
            icon_size: 14,
        });
        this._pctLbl = new St.Label({
            text: '',
            style_class: 'sd-bar-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._badge = new St.Widget({
            style_class: 'sd-sp-dot-on',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._pill.add_child(this._icon);
        this._pill.add_child(this._pctLbl);
        this._pill.add_child(this._badge);
        this._iconBox.add_child(this._pill);

        // Atualiza percentual do disco raiz na pílula da barra
        fsInfoAsync(Gio.File.new_for_path('/')).then(info => {
            if (this._destroyed || !info) return;
            this._pctLbl.text = `${info.pct}%`;
            this._pctLbl.visible = true;
            if (info.pct >= 85) this._pill.add_style_class_name('sd-bat-crit');
            else if (info.pct >= 70) this._pill.add_style_class_name('sd-bat-warn');
        });

        this._card = this.addWidget(new MenuCard({
            iconName: 'drive-harddisk-symbolic',
            title: 'Discos e montagens',
            detail: '…',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => this.refresh());

        this._body = new St.BoxLayout({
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
            style: 'max-height: 380px;',
        });
        scroll.set_child(this._body);
        this.addWidget(scroll);

        this._vm = Gio.VolumeMonitor.get();
        this._vm.connectObject(
            'mount-added', () => this._queue(),
            'mount-removed', () => this._queue(),
            'volume-added', () => this._queue(),
            'volume-removed', () => this._queue(),
            this);
        this.refresh();
    }

    onOpen() {
        this.refresh();
    }

    _queue() {
        if (this._qid || this._destroyed)
            return;
        this._qid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._qid = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    async refresh() {
        if (this._busy || this._destroyed)
            return;
        this._busy = true;
        try {
            const mounts = this._vm.get_mounts().filter(m => !m.is_shadowed() && (m.can_eject() || m.can_unmount()));
            const unmounted = this._vm.get_volumes().filter(v => !v.get_mount() && v.can_mount());

            const mountEntries = await Promise.all(mounts.map(async m => ({
                mount: m,
                name: m.get_name(),
                icon: m.get_icon(),
                root: m.get_root(),
                space: await fsInfoAsync(m.get_root()),
            })));

            const sysPaths = [['Sistema (/)', '/']];
            const home = GLib.get_home_dir();
            const rootId = fsIdOf('/');
            const homeId = fsIdOf(home);
            if (homeId && homeId !== rootId)
                sysPaths.push(['Pasta pessoal (/home)', home]);

            const sysEntries = await Promise.all(sysPaths.map(async ([name, path]) => {
                const f = Gio.File.new_for_path(path);
                return {name, path, file: f, space: await fsInfoAsync(f)};
            }));

            if (this._destroyed)
                return;
            this._render(mountEntries, unmounted, sysEntries);
        } catch (e) {
            console.error(`[meny] discos: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    _bar(pct) {
        const track = new St.Widget({
            style_class: 'meny-disk-track',
            x_expand: true,
            height: 5,
        });
        const color = pct >= 92 ? '#ff453a' : pct >= 85 ? '#ff9f0a' : '#30d158';
        const fill = new St.Widget({
            style_class: 'meny-disk-fill',
            height: 5,
            style: `background-color: ${color};`,
        });
        track.add_child(fill);
        track.connect('notify::allocation', () => {
            const w = track.width;
            if (w > 0)
                fill.width = Math.max(4, Math.round(w * (pct / 100)));
        });
        return track;
    }

    _render(mounts, unmounted, sys) {
        const extCount = mounts.length + unmounted.length;
        this._badge.visible = extCount > 0;
        if (mounts.length)
            this._card.setDetail(`${mounts.length} unidade${mounts.length > 1 ? 's' : ''} conectada${mounts.length > 1 ? 's' : ''}`);
        else if (sys[0]?.space)
            this._card.setDetail(`${fmtBytes(sys[0].space.free)} livres no sistema`);
        else
            this._card.setDetail('Nenhum disco externo');

        this._body.destroy_all_children();

        if (mounts.length || unmounted.length) {
            this._body.add_child(new St.Label({text: 'Externos e rede', style_class: 'agenda-day'}));
            for (const m of mounts)
                this._body.add_child(this._mountRow(m));
            for (const v of unmounted)
                this._body.add_child(this._volumeRow(v));
        }

        this._body.add_child(new St.Label({text: 'Armazenamento interno', style_class: 'agenda-day'}));
        for (const s of sys) {
            if (s.space)
                this._body.add_child(this._sysRow(s));
        }
    }

    _mountRow(m) {
        const wrap = new St.BoxLayout({style_class: 'agenda-row', x_expand: true});
        const mainBtn = new St.Button({can_focus: true, x_expand: true, style_class: 'meny-disk-main'});
        const box = new St.BoxLayout({x_expand: true, style_class: 'agenda-info'});
        box.add_child(new St.Icon({gicon: m.icon, icon_size: 22, y_align: Clutter.ActorAlign.CENTER}));

        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER, style_class: 'meny-disk-col'});
        const title = new St.Label({text: m.name, style_class: 'agenda-title'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(title);
        if (m.space) {
            col.add_child(new St.Label({
                text: `${fmtBytes(m.space.free)} livres de ${fmtBytes(m.space.total)} (${m.space.pct}%)`,
                style_class: 'agenda-when',
            }));
            col.add_child(this._bar(m.space.pct));
        } else {
            col.add_child(new St.Label({text: 'Montado', style_class: 'agenda-when'}));
        }
        box.add_child(col);
        mainBtn.set_child(box);
        mainBtn.connect('clicked', () => this._openFile(m.root));
        wrap.add_child(mainBtn);

        const ejectBtn = new St.Button({
            style_class: 'icon-button flat',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: `Ejetar ${m.name}`,
            child: new St.Icon({icon_name: 'media-eject-symbolic', icon_size: 16}),
        });
        ejectBtn.connect('clicked', () => this._eject(m.mount, m.name));
        wrap.add_child(ejectBtn);
        return wrap;
    }

    _volumeRow(v) {
        const wrap = new St.BoxLayout({style_class: 'agenda-row', x_expand: true});
        wrap.add_child(new St.Icon({gicon: v.get_icon(), icon_size: 22, y_align: Clutter.ActorAlign.CENTER}));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER, style_class: 'agenda-info'});
        col.add_child(new St.Label({text: v.get_name(), style_class: 'agenda-title'}));
        col.add_child(new St.Label({text: 'Não montado', style_class: 'agenda-when'}));
        wrap.add_child(col);
        const btn = new St.Button({
            label: 'Montar',
            style_class: 'button casa-pill',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        btn.connect('clicked', () => {
            btn.label = 'Montando…';
            v.mount(Gio.MountMountFlags.NONE, null, null, (vol, res) => {
                try {
                    vol.mount_finish(res);
                } catch (e) {
                    Main.notify('Discos', `Não foi possível montar ${v.get_name()}: ${e.message}`);
                }
                this._queue();
            });
        });
        wrap.add_child(btn);
        return wrap;
    }

    _sysRow(s) {
        const row = new St.Button({style_class: 'agenda-row button', can_focus: true, x_expand: true});
        const box = new St.BoxLayout({x_expand: true, style_class: 'agenda-info'});
        box.add_child(new St.Icon({icon_name: 'drive-harddisk-symbolic', icon_size: 22, y_align: Clutter.ActorAlign.CENTER}));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER, style_class: 'meny-disk-col'});
        col.add_child(new St.Label({text: s.name, style_class: 'agenda-title'}));
        col.add_child(new St.Label({
            text: `${fmtBytes(s.space.free)} livres de ${fmtBytes(s.space.total)} (${s.space.pct}%)`,
            style_class: 'agenda-when',
        }));
        col.add_child(this._bar(s.space.pct));
        box.add_child(col);
        row.set_child(box);
        row.connect('clicked', () => this._openFile(s.file));
        return row;
    }

    _openFile(file) {
        this.menu.close(false);
        try {
            Gio.AppInfo.launch_default_for_uri(file.get_uri(), global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`[meny] abrir disco: ${e.message}`);
        }
    }

    _eject(mount, name) {
        const done = (ok, err) => {
            if (ok)
                Main.notify('Disco removido com segurança', `${name} já pode ser desconectado.`);
            else
                Main.notify('Não foi possível ejetar', `${name}: ${err}`);
            this._queue();
        };
        if (mount.can_eject()) {
            mount.eject_with_operation(Gio.MountUnmountFlags.NONE, null, null, (m, res) => {
                try {
                    m.eject_with_operation_finish(res);
                    done(true);
                } catch (e) {
                    done(false, e.message);
                }
            });
        } else {
            mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, null, (m, res) => {
                try {
                    m.unmount_with_operation_finish(res);
                    done(true);
                } catch (e) {
                    done(false, e.message);
                }
            });
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._qid)
            GLib.source_remove(this._qid);
        this._qid = 0;
        this._vm?.disconnectObject(this);
        this._vm = null;
        super.destroy();
    }
});
