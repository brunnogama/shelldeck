// Controles de mídia (MPRIS): Spotify, navegadores, players de vídeo etc.
// O ícone só aparece quando existe algum player aberto.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Applet} from './applet.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';

class Player {
    constructor(busName, onChange) {
        this.busName = busName;
        this._onChange = onChange;
        this.ready = false;
        this._cancellable = new Gio.Cancellable();

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            busName, MPRIS_PATH, 'org.mpris.MediaPlayer2.Player', this._cancellable,
            (_s, res) => {
                try {
                    this._player = Gio.DBusProxy.new_for_bus_finish(res);
                    this._player.connectObject('g-properties-changed',
                        () => this._onChange(), this);
                    this.ready = true;
                    this._onChange();
                } catch (_e) {
                    // player sumiu antes de responder
                }
            });
        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, null,
            busName, MPRIS_PATH, 'org.mpris.MediaPlayer2', this._cancellable,
            (_s, res) => {
                try {
                    this._root = Gio.DBusProxy.new_for_bus_finish(res);
                    this._onChange();
                } catch (_e) {
                    // idem
                }
            });
    }

    _p(name) {
        return this._player?.get_cached_property(name)?.deepUnpack();
    }

    get status() {
        return this._p('PlaybackStatus') ?? 'Stopped';
    }

    get title() {
        const meta = this._p('Metadata');
        return meta?.['xesam:title']?.deepUnpack() ?? '';
    }

    get artist() {
        const meta = this._p('Metadata');
        const a = meta?.['xesam:artist']?.deepUnpack();
        return Array.isArray(a) ? a.join(', ') : (a ?? '');
    }

    get artUrl() {
        return this._p('Metadata')?.['mpris:artUrl']?.deepUnpack() ?? '';
    }

    get identity() {
        return this._root?.get_cached_property('Identity')?.deepUnpack() ?? this.busName.slice(MPRIS_PREFIX.length);
    }

    get desktopEntry() {
        return this._root?.get_cached_property('DesktopEntry')?.deepUnpack() ?? '';
    }

    get canControl() {
        return this._p('CanControl') ?? true;
    }

    call(method) {
        this._player?.call(method, null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    destroy() {
        this._cancellable.cancel();
        this._player?.disconnectObject(this);
        this._player = null;
        this._root = null;
    }
}

export const MediaApplet = GObject.registerClass(
class MediaApplet extends Applet {
    _init(_ctx) {
        super._init('media', 'Mídia');
        this._players = new Map();

        this._icon = new St.Icon({
            icon_name: 'multimedia-player-symbolic',
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._icon);
        this._list = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'meny-media-list',
        });
        this._content.add_child(this._list);
        this.container.visible = false;

        this._nameWatch = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged',
            '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [name, oldOwner, newOwner] = params.deepUnpack();
                if (!name.startsWith(MPRIS_PREFIX))
                    return;
                if (newOwner && !oldOwner)
                    this._add(name);
                else if (!newOwner)
                    this._remove(name);
            });

        Gio.DBus.session.call('org.freedesktop.DBus', '/org/freedesktop/DBus',
            'org.freedesktop.DBus', 'ListNames', null, null,
            Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    const [names] = conn.call_finish(res).deepUnpack();
                    names.filter(n => n.startsWith(MPRIS_PREFIX)).forEach(n => this._add(n));
                } catch (e) {
                    console.error(`[meny] mídia: ${e.message}`);
                }
            });
    }

    // o painel mostra o applet ao inseri-lo; esconde de novo se não há player
    afterPlace() {
        this._rebuild();
    }

    _add(name) {
        if (this._players.has(name))
            return;
        this._players.set(name, new Player(name, () => this._rebuild()));
        this._rebuild();
    }

    _remove(name) {
        this._players.get(name)?.destroy();
        this._players.delete(name);
        this._rebuild();
    }

    _rebuild() {
        if (!this._list)
            return;
        this._list.destroy_all_children();
        const ready = [...this._players.values()].filter(p => p.ready);

        // ícone da barra acompanha o primeiro player tocando (ou o primeiro)
        const active = ready.find(p => p.status === 'Playing') ?? ready[0];
        this.container.visible = ready.length > 0;
        if (active) {
            this._icon.icon_name = active.status === 'Playing'
                ? 'media-playback-start-symbolic'
                : 'media-playback-pause-symbolic';
        }

        for (const p of ready)
            this._list.add_child(this._playerCard(p));
    }

    _playerCard(p) {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'meny-media-card',
        });

        const top = new St.BoxLayout({style_class: 'meny-media-top', x_expand: true});
        const appInfo = p.desktopEntry
            ? GioUnix.DesktopAppInfo.new(`${p.desktopEntry}.desktop`) : null;
        const icon = new St.Icon({
            icon_size: 40,
            style_class: 'meny-media-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const gicon = this._coverIcon(p) ?? appInfo?.get_icon();
        if (gicon)
            icon.gicon = gicon;
        else
            icon.icon_name = 'multimedia-player-symbolic';
        top.add_child(icon);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-media-text',
        });
        const title = new St.Label({
            text: p.title || p.identity,
            style_class: 'meny-media-title',
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const sub = new St.Label({
            text: [p.artist, p.title ? p.identity : ''].filter(Boolean).join(' · '),
            style_class: 'meny-media-detail',
        });
        sub.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(title);
        text.add_child(sub);
        top.add_child(text);
        card.add_child(top);

        const controls = new St.BoxLayout({
            style_class: 'meny-media-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });
        const btn = (iconName, method, big = false) => {
            const b = new St.Button({
                style_class: 'icon-button meny-media-btn',
                can_focus: true,
                child: new St.Icon({icon_name: iconName, icon_size: big ? 20 : 16}),
            });
            b.connect('clicked', () => p.call(method));
            return b;
        };
        controls.add_child(btn('media-skip-backward-symbolic', 'Previous'));
        controls.add_child(btn(p.status === 'Playing'
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic', 'PlayPause', true));
        controls.add_child(btn('media-skip-forward-symbolic', 'Next'));
        card.add_child(controls);
        return card;
    }

    _coverIcon(p) {
        const url = p.artUrl;
        if (url.startsWith('file://')) {
            try {
                return new Gio.FileIcon({file: Gio.File.new_for_uri(url)});
            } catch (_e) {
                return null;
            }
        }
        return null;
    }

    destroy() {
        if (this._nameWatch) {
            Gio.DBus.session.signal_unsubscribe(this._nameWatch);
            this._nameWatch = 0;
        }
        for (const p of this._players.values())
            p.destroy();
        this._players.clear();
        this._list = null;
        super.destroy();
    }
});
