// Painel compacto do ShellDeck: abre a partir da pílula, com três páginas (letra, tocando e recentes).
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { formatTime, smartUnpack, disableDockAutohide, restoreDockAutohide } from './utils.js';
import { LyricsWidget } from './uiLyricsWidget.js';

// medidas lógicas (multiplicadas pela escala da tela)
const PAGE_W = 392;
const PAGE_H = 150;
const GAP = 8;
const PAGE_LYRICS = 0;
const PAGE_PLAYER = 1;
const PAGE_RECENT = 2;

const label = (styleClass, text = '') => new St.Label({ style_class: styleClass, text });
const box = (params = {}) => new St.BoxLayout(params);
const column = (params = {}) => new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, ...params });
const artStyle = url => (url ? `background-image: url("${url}");` : '');

export const CompactPlayer = GObject.registerClass(
    class CompactPlayer extends St.Widget {
        _init(controller, pill) {
            const [width, height] = global.display.get_size();
            super._init({ name: 'sd-music-compact-layer', reactive: true, can_focus: true, x: 0, y: 0, width, height });

            this._controller = controller;
            this._pill = pill;
            this._settings = controller._settings;
            this._scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            this._page = PAGE_PLAYER;
            this._trackKey = null;
            this._lyricsKey = null;
            this._recentKey = null;
            this._artUrl = null;
            this._scrollLock = 0;
            this._lastSync = 0;
            this._seekLock = 0;
            this._closing = false;
            this._pressedOutside = false;

            this._box = column({ style_class: 'sd-music-compact', reactive: true });
            this.add_child(this._box);

            const pw = PAGE_W * this._scale;
            const ph = PAGE_H * this._scale;
            const viewport = new St.Widget({ clip_to_allocation: true, width: pw, height: ph });
            this._strip = box();
            viewport.add_child(this._strip);
            this._box.add_child(viewport);

            this._pages = [this._buildLyricsPage(), this._buildPlayerPage(), this._buildRecentPage()];
            for (const page of this._pages) {
                page.set_size(pw, ph);
                this._strip.add_child(page);
            }
            this._box.add_child(this._buildTabs());

            this._box.connect('captured-event', (_a, event) => this._onScroll(event));
            this.connect('key-press-event', (_a, event) => this._onKey(event));
            this.connect('button-press-event', (_a, event) => {
                this._pressedOutside = !this._isOver(this._box, event);
                // dentro do painel o evento precisa seguir, senão o St.Button não gera 'clicked'
                return this._pressedOutside ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
            });
            this.connect('button-release-event', (_a, event) => this._onRelease(event));
            this.connect('touch-event', (_a, event) => {
                if (event.type() === Clutter.EventType.TOUCH_END && !this._isOver(this._box, event))
                    this.close();
                return Clutter.EVENT_PROPAGATE;
            });
            this.connect('destroy', () => this._onDestroy());
        }

        _buildPlayerPage() {
            const page = box({ style: 'spacing: 14px;' });
            this._art = new St.Widget({ style_class: 'sd-mc-art', y_align: Clutter.ActorAlign.CENTER });
            page.add_child(this._art);

            const info = column({ x_expand: true, y_align: Clutter.ActorAlign.CENTER });
            this._title = label('sd-mc-title');
            this._artist = label('sd-mc-muted');
            info.add_child(this._title);
            info.add_child(this._artist);

            this._slider = new St.Widget({ style_class: 'sd-mc-slider', reactive: true, x_expand: true });
            this._sliderFill = new St.Widget({ style_class: 'sd-mc-slider-fill' });
            this._slider.add_child(this._sliderFill);
            this._slider.connect('button-release-event', (_a, event) => {
                this._seekAt(event);
                return Clutter.EVENT_STOP;
            });
            info.add_child(this._slider);

            const times = box();
            this._elapsed = label('sd-mc-muted');
            this._total = label('sd-mc-muted');
            this._total.x_expand = true;
            this._total.x_align = Clutter.ActorAlign.END;
            times.add_child(this._elapsed);
            times.add_child(this._total);
            info.add_child(times);

            const controls = box({ style: 'spacing: 6px;', x_align: Clutter.ActorAlign.CENTER });
            const c = this._controller;
            this._shuffle = this._button('media-playlist-shuffle-symbolic', 'Aleatório', () => c.toggleShuffle());
            this._prev = this._button('media-skip-backward-symbolic', 'Anterior', () => c.previous());
            this._play = this._button('media-playback-start-symbolic', 'Tocar ou pausar', () => c.togglePlayback());
            this._play.add_style_class_name('sd-mc-play');
            this._next = this._button('media-skip-forward-symbolic', 'Próxima', () => c.next());
            this._loop = this._button('media-playlist-repeat-symbolic', 'Repetir', () => c.toggleLoop());
            for (const b of [this._shuffle, this._prev, this._play, this._next, this._loop])
                controls.add_child(b);
            info.add_child(controls);

            page.add_child(info);
            return page;
        }

        _buildLyricsPage() {
            const page = new St.Widget({ layout_manager: new Clutter.BinLayout() });
            this._lyrics = new LyricsWidget(ms => this._seekTo(ms * 1000));
            this._lyrics.setTextColor(242, 238, 240);
            this._lyrics.showLoading();
            page.add_child(this._lyrics);
            return page;
        }

        _buildRecentPage() {
            this._recent = column({ style: 'spacing: 2px;' });
            return this._recent;
        }

        _buildTabs() {
            const row = box({ style_class: 'sd-mc-tabs', x_expand: true });
            this._tabs = ['Letra', 'Tocando', 'Recentes'].map((name, index) => {
                const tab = new St.Button({ style_class: 'sd-mc-tab', label: name, can_focus: true, x_expand: true });
                tab.connect('clicked', () => this._showPage(index));
                row.add_child(tab);
                return tab;
            });
            return row;
        }

        _button(iconName, name, onClick) {
            const button = new St.Button({
                style_class: 'sd-mc-btn',
                accessible_name: name,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({ icon_name: iconName, icon_size: 16 }),
            });
            button.connect('clicked', () => {
                onClick();
                this._refresh();
            });
            return button;
        }

        open() {
            if (!this._refresh()) {
                this.close();
                return;
            }
            disableDockAutohide();
            this._dockHeld = true;
            this._showPage(PAGE_PLAYER, false);
            this._controller._syncPosition(this._controller._getActivePlayer());
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                if (this._refresh())
                    return GLib.SOURCE_CONTINUE;
                this._timer = null;
                this.close();
                return GLib.SOURCE_REMOVE;
            });

            const below = this._place();
            this._box.set_pivot_point(0.5, below ? 0 : 1);
            this._box.opacity = 0;
            this._box.scale_x = 0.92;
            this._box.scale_y = 0.6;
            this._box.ease({
                opacity: 255,
                scale_x: 1,
                scale_y: 1,
                duration: 220,
                mode: Clutter.AnimationMode.EASE_OUT_EXPO,
            });
            this.grab_key_focus();
        }

        close() {
            if (this._closing)
                return;
            this._closing = true;
            this.reactive = false;
            this._box.ease({
                opacity: 0,
                scale_x: 0.92,
                scale_y: 0.6,
                duration: 140,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => this._controller?.closeCompact(this),
            });
        }

        // centraliza sob a pílula (ou acima, se ela estiver na parte de baixo da tela)
        _place() {
            const [px, py] = this._pill.get_transformed_position();
            const [pw, ph] = this._pill.get_transformed_size();
            const monitor = Main.layoutManager.findMonitorForActor(this._pill) ?? Main.layoutManager.primaryMonitor;
            const [, width] = this._box.get_preferred_width(-1);
            const [, height] = this._box.get_preferred_height(width);
            const gap = GAP * this._scale;
            const below = py + ph / 2 < monitor.y + monitor.height / 2;
            const x = Math.max(monitor.x + gap,
                Math.min(px + pw / 2 - width / 2, monitor.x + monitor.width - width - gap));
            const y = below ? py + ph + gap : py - height - gap;
            this._box.set_position(Math.round(x), Math.round(y));
            return below;
        }

        _showPage(index, animate = true) {
            this._page = Math.max(PAGE_LYRICS, Math.min(PAGE_RECENT, index));
            this._strip.remove_all_transitions();
            this._strip.ease({
                translation_x: -this._page * PAGE_W * this._scale,
                duration: animate ? 220 : 0,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._tabs.forEach((tab, i) => {
                if (i === this._page)
                    tab.add_style_pseudo_class('checked');
                else
                    tab.remove_style_pseudo_class('checked');
            });
            if (this._page === PAGE_LYRICS)
                this._loadLyrics();
        }

        // rolagem horizontal (dois dedos) troca de página; a vertical segue para a letra
        _onScroll(event) {
            if (event.type() !== Clutter.EventType.SCROLL)
                return Clutter.EVENT_PROPAGATE;
            const direction = event.get_scroll_direction();
            let step = 0;
            if (direction === Clutter.ScrollDirection.SMOOTH) {
                const [dx, dy] = event.get_scroll_delta();
                if (Math.abs(dx) <= Math.abs(dy))
                    return Clutter.EVENT_PROPAGATE;
                if (Math.abs(dx) > 0.3)
                    step = Math.sign(dx);
            } else if (direction === Clutter.ScrollDirection.LEFT) {
                step = -1;
            } else if (direction === Clutter.ScrollDirection.RIGHT) {
                step = 1;
            } else {
                return Clutter.EVENT_PROPAGATE;
            }
            const now = Date.now();
            if (step !== 0 && now - this._scrollLock > 450) {
                this._showPage(this._page + step);
                this._scrollLock = now;
            } else if (step !== 0) {
                this._scrollLock = now - 300;
            }
            return Clutter.EVENT_STOP;
        }

        _onKey(event) {
            const key = event.get_key_symbol();
            if (key === Clutter.KEY_Escape)
                this.close();
            else if (key === Clutter.KEY_Left)
                this._showPage(this._page - 1);
            else if (key === Clutter.KEY_Right)
                this._showPage(this._page + 1);
            else
                return Clutter.EVENT_PROPAGATE;
            return Clutter.EVENT_STOP;
        }

        // clique fora fecha; botão direito sobre a própria pílula troca para o menu completo
        _onRelease(event) {
            const outside = this._pressedOutside && !this._isOver(this._box, event);
            this._pressedOutside = false;
            if (!outside)
                return Clutter.EVENT_PROPAGATE;
            const openMenu = event.get_button() === 3 && this._isOver(this._pill, event) &&
                this._settings.get_string('action-right-click') === 'toggle_menu';
            const controller = this._controller;
            this.close();
            if (openMenu)
                controller.toggleMenu();
            return Clutter.EVENT_STOP;
        }

        _isOver(actor, event) {
            const [x, y] = event.get_coords();
            const [ax, ay] = actor.get_transformed_position();
            const [aw, ah] = actor.get_transformed_size();
            return x >= ax && x <= ax + aw && y >= ay && y <= ay + ah;
        }

        _metadata(player) {
            const m = player.Metadata ?? {};
            let artist = smartUnpack(m['xesam:artist']) ?? '';
            if (Array.isArray(artist))
                artist = artist.join(', ');
            return {
                title: smartUnpack(m['xesam:title']) ?? '',
                artist: artist.trim(),
                album: smartUnpack(m['xesam:album']) ?? '',
                url: smartUnpack(m['xesam:url']) ?? '',
                art: smartUnpack(m['mpris:artUrl']) ?? '',
                length: smartUnpack(m['mpris:length']) ?? 0,
                trackId: smartUnpack(m['mpris:trackid']) || '/org/mpris/MediaPlayer2/TrackList/NoTrack',
            };
        }

        _position(player, length) {
            const now = Date.now();
            let position = player._lastPosition || 0;
            if (player.PlaybackStatus === 'Playing')
                position += (now - (player._lastPositionTime || now)) * 1000;
            return length > 0 ? Math.min(position, length) : position;
        }

        // devolve false quando não há mais o que mostrar
        _refresh() {
            const controller = this._controller;
            const player = controller?._getActivePlayer();
            if (!player || Main.sessionMode.isLocked || !controller._pills().includes(this._pill))
                return false;

            const meta = this._metadata(player);
            const key = `${meta.title}||${meta.artist}`;
            if (key !== this._trackKey) {
                this._trackKey = key;
                this._title.text = meta.title || player._identity || '';
                this._artist.text = meta.artist;
                if (this._page === PAGE_LYRICS)
                    this._loadLyrics();
            }

            const art = this._pill._lastArtUrl || meta.art;
            if (art !== this._artUrl) {
                this._artUrl = art;
                this._art.style = artStyle(art);
            }

            this._play.child.icon_name = player.PlaybackStatus === 'Playing'
                ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
            this._mark(this._shuffle, player.get_cached_property('Shuffle') ? player.Shuffle : false);
            const loop = player.get_cached_property('LoopStatus') ? player.LoopStatus : 'None';
            this._mark(this._loop, loop !== 'None');
            this._loop.child.icon_name = loop === 'Track'
                ? 'media-playlist-repeat-song-symbolic' : 'media-playlist-repeat-symbolic';

            const now = Date.now();
            if (player.PlaybackStatus === 'Playing' && now - this._lastSync > 5000) {
                this._lastSync = now;
                controller._syncPosition(player);
            }
            if (now - this._seekLock > 1500)
                this._showPosition(this._position(player, meta.length), meta.length);

            this._fillRecent(meta);
            return true;
        }

        _mark(button, on) {
            if (on)
                button.add_style_pseudo_class('checked');
            else
                button.remove_style_pseudo_class('checked');
        }

        _showPosition(position, length) {
            const hours = length >= 3600000000 && this._settings.get_boolean('show-hours-format');
            this._elapsed.text = formatTime(position, hours);
            this._total.text = length > 0 ? formatTime(length, hours) : '--:--';
            const fraction = length > 0 ? Math.max(0, Math.min(1, position / length)) : 0;
            this._sliderFill.width = Math.round(this._slider.width * fraction);
            if (this._page === PAGE_LYRICS)
                this._lyrics.updatePosition(position / 1000);
        }

        _seekAt(event) {
            const player = this._controller._getActivePlayer();
            if (!player)
                return;
            const [x, y] = event.get_coords();
            const [ok, relX] = this._slider.transform_stage_point(x, y);
            const { length } = this._metadata(player);
            if (ok && length > 0 && this._slider.width > 0)
                this._seekTo(Math.floor(length * Math.max(0, Math.min(1, relX / this._slider.width))));
        }

        _seekTo(positionUs) {
            const player = this._controller._getActivePlayer();
            if (!player)
                return;
            const { trackId, length } = this._metadata(player);
            const position = Math.round(positionUs);
            player._lastPosition = position;
            player._lastPositionTime = Date.now();
            this._seekLock = Date.now();
            this._showPosition(position, length);
            this._controller._connection.call(
                player._busName, '/org/mpris/MediaPlayer2', 'org.mpris.MediaPlayer2.Player', 'SetPosition',
                new GLib.Variant('(ox)', [trackId, position]),
                null, Gio.DBusCallFlags.NONE, -1, null,
                (conn, res) => {
                    try {
                        conn.call_finish(res);
                    } catch (e) {
                        console.debug(`[shelldeck] SetPosition: ${e.message}`);
                    }
                });
        }

        async _loadLyrics() {
            const player = this._controller?._getActivePlayer();
            if (!player)
                return;
            const meta = this._metadata(player);
            const key = `${meta.title}||${meta.artist}`;
            if (key === this._lyricsKey)
                return;
            this._lyricsKey = key;
            this._lyrics.showLoading();
            const client = this._controller._lyricsClient;
            if (!meta.title || !client) {
                this._lyrics.showEmpty();
                return;
            }
            const m = player.Metadata ?? {};
            const embedded = smartUnpack(m['xesam:asText']);
            try {
                const result = await client.getLyrics(meta.title, meta.artist, meta.album,
                    Math.round(meta.length / 1000000), this._settings,
                    typeof embedded === 'string' && embedded.trim() ? embedded.trim() : null, meta.url);
                // o painel pode ter fechado ou a faixa mudado durante a busca
                if (this._closing || !this._controller || this._lyricsKey !== key)
                    return;
                const lines = Array.isArray(result) ? result : result?.lines;
                if (lines?.length) {
                    this._lyrics.setLyrics(lines, result.provider ?? null);
                    this._lyrics.updatePosition(this._position(player, meta.length) / 1000);
                } else {
                    this._lyrics.showEmpty();
                }
            } catch (e) {
                console.debug(`[shelldeck] letra: ${e.message}`);
                if (!this._closing && this._controller && this._lyricsKey === key)
                    this._lyrics.showError();
            }
        }

        // o MPRIS dos players comuns não expõe a fila: mostra as últimas faixas tocadas
        _fillRecent(current) {
            const tracks = (this._controller._trackHistory ?? [])
                .filter(t => t.artUrl && t.title !== current.title)
                .slice(0, 3);
            const key = tracks.map(t => `${t.title}|${t.artUrl}`).join('\n');
            if (key === this._recentKey)
                return;
            this._recentKey = key;
            this._recent.destroy_all_children();
            this._recent.add_child(label('sd-mc-muted', tracks.length ? 'Tocadas recentemente' : 'Nenhuma faixa recente'));
            for (const track of tracks) {
                const row = box({ style_class: 'sd-mc-row' });
                const art = new St.Widget({ style_class: 'sd-mc-thumb', y_align: Clutter.ActorAlign.CENTER });
                art.style = artStyle(track.artUrl);
                const text = column({ x_expand: true, y_align: Clutter.ActorAlign.CENTER });
                text.add_child(label('sd-mc-track', track.title));
                text.add_child(label('sd-mc-muted', track.artist ?? ''));
                row.add_child(art);
                row.add_child(text);
                this._recent.add_child(row);
            }
        }

        _onDestroy() {
            this._closing = true;
            if (this._timer) {
                GLib.Source.remove(this._timer);
                this._timer = null;
            }
            if (this._dockHeld) {
                this._dockHeld = false;
                restoreDockAutohide();
            }
            this._controller = null;
        }
    });
