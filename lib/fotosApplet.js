// Applet Fotos (integração nativa ShellDeck <-> org.brunogama.Fotos).
// Exibe grade compacta com fotos recentes e "Neste dia" em container próprio no menu.box,
// com sequência de requisição contra race condition e codificação segura de URLs CSS.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {
    getOnThisDayPhotos,
    getRecentPhotos,
    openInFotos,
    readFotosSyncStatus,
    safeCssFileUrl,
    setDesktopWallpaper,
    triggerPhoneSync,
} from './fotosBridge.js';

const TAB_BASE = 'padding: 5px 10px; border-radius: 10px; font-size: 12px; font-weight: 600;';
const TAB_ON = `${TAB_BASE} background-color: rgba(255, 159, 10, 0.25); color: #ffffff;`;
const TAB_OFF = `${TAB_BASE} background-color: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.72);`;

export const FotosApplet = GObject.registerClass(
class FotosApplet extends Applet {
    _init(ctx, ext) {
        super._init('fotos', 'Fotos');
        this._ctx = ctx;
        this._ext = ext;
        this._destroyed = false;
        this._tab = 'recent'; // 'recent' | 'memories'
        this._reqSeq = 0;

        this._barIcon = new St.Icon({
            icon_name: 'image-x-generic-symbolic',
            icon_size: 15,
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._barIcon);

        this._card = new MenuCard({
            iconName: 'image-x-generic-symbolic',
            title: 'Fotos',
            detail: 'Biblioteca recente e Memórias',
        });

        this._card.addAction('view-refresh-symbolic', 'Sincronizar celular', () => {
            triggerPhoneSync().then(started => {
                Main.notify('Fotos', started ? 'Sincronização do celular iniciada.' : 'Abrindo Fotos…');
            });
        });
        this._card.addAction('document-open-symbolic', 'Abrir app Fotos', () => {
            this.menu.close(false);
            openInFotos(null);
        });

        this.menu.box.add_child(this._card);

        // Container próprio no menu.box (MenuCard não possui .body)
        this._bodyBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style: 'padding: 6px 10px 10px 10px; spacing: 8px;',
        });

        const tabsRow = new St.BoxLayout({
            style: 'spacing: 6px;',
            x_expand: true,
        });
        this._recentTabBtn = new St.Button({
            label: 'Recentes',
            style: TAB_ON,
            x_expand: true,
        });
        this._memTabBtn = new St.Button({
            label: 'Neste dia',
            style: TAB_OFF,
            x_expand: true,
        });
        this._recentTabBtn.connect('clicked', () => {
            this._tab = 'recent';
            this._updateTabStyles();
            this._refresh();
        });
        this._memTabBtn.connect('clicked', () => {
            this._tab = 'memories';
            this._updateTabStyles();
            this._refresh();
        });
        tabsRow.add_child(this._recentTabBtn);
        tabsRow.add_child(this._memTabBtn);
        this._bodyBox.add_child(tabsRow);

        // Grade compacta 3x3
        this._grid = new St.Widget({
            layout_manager: new Clutter.GridLayout({
                column_spacing: 6,
                row_spacing: 6,
                column_homogeneous: true,
            }),
            x_expand: true,
        });
        this._bodyBox.add_child(this._grid);

        this._emptyLbl = new St.Label({
            text: 'Abra o app Fotos para ver sua biblioteca.',
            visible: false,
            x_align: Clutter.ActorAlign.CENTER,
            style: 'padding: 14px 6px; font-size: 12px; color: rgba(255,255,255,0.68);',
        });
        this._bodyBox.add_child(this._emptyLbl);

        this._footerLbl = new St.Label({
            text: 'Clique: abrir · Botão direito: definir wallpaper',
            style: 'font-size: 11px; color: rgba(255,255,255,0.58);',
        });
        this._bodyBox.add_child(this._footerLbl);

        this.menu.box.add_child(this._bodyBox);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open && !this._destroyed)
                this._refresh();
        });
    }

    _updateTabStyles() {
        this._recentTabBtn.set_style(this._tab === 'recent' ? TAB_ON : TAB_OFF);
        this._memTabBtn.set_style(this._tab === 'memories' ? TAB_ON : TAB_OFF);
    }

    async _refresh() {
        if (this._destroyed)
            return;

        const seq = ++this._reqSeq;
        const tab = this._tab;

        const st = readFotosSyncStatus();
        const nowSec = Math.floor(Date.now() / 1000);
        const freshInFlight = st?.in_flight && (!st.updated_at || (nowSec - st.updated_at) < 300);
        if (freshInFlight)
            this._card.setDetail(st.message || 'Sincronizando…');
        else if (st?.last_summary)
            this._card.setDetail(st.last_summary);
        else
            this._card.setDetail('Biblioteca recente e Memórias');

        const items = tab === 'memories'
            ? await getOnThisDayPhotos()
            : await getRecentPhotos(9);

        if (this._destroyed || seq !== this._reqSeq)
            return;

        this._grid.destroy_all_children();

        if (items === null) {
            this._emptyLbl.text = 'Abra o app Fotos para ver sua biblioteca.';
            this._emptyLbl.visible = true;
            return;
        }

        if (items.length === 0) {
            this._emptyLbl.text = tab === 'memories'
                ? 'Sem memórias de anos anteriores para hoje.'
                : 'Nenhuma foto recente encontrada.';
            this._emptyLbl.visible = true;
            return;
        }

        this._emptyLbl.visible = false;
        const layout = this._grid.layout_manager;
        items.slice(0, 9).forEach((it, idx) => {
            const cssUrl = it.thumbnail ? safeCssFileUrl(it.thumbnail) : '';
            const tile = new St.Button({
                reactive: true,
                can_focus: true,
                style: `width: 86px; height: 86px; border-radius: 10px; background-size: cover; background-position: center; background-color: rgba(255,255,255,0.06);${cssUrl ? ` background-image: url("${cssUrl}");` : ''}`,
                accessible_name: it.name || 'Foto',
            });

            if (!cssUrl) {
                tile.set_child(new St.Icon({
                    icon_name: it.is_video ? 'video-x-generic-symbolic' : 'image-x-generic-symbolic',
                    icon_size: 24,
                    style: 'color: rgba(255,255,255,0.65);',
                }));
            } else if (it.years_ago) {
                const badge = new St.Label({
                    text: `${it.year}`,
                    style: 'background-color: rgba(0,0,0,0.65); color: #fff; font-size: 10px; font-weight: 700; padding: 1px 5px; border-radius: 6px; margin: 4px;',
                    x_align: Clutter.ActorAlign.START,
                    y_align: Clutter.ActorAlign.END,
                });
                tile.set_child(badge);
            }

            tile.connect('button-press-event', (_a, ev) => {
                if (ev.get_button() === 3 && !it.is_video) {
                    if (setDesktopWallpaper(it.path))
                        Main.notify('Fotos', `Wallpaper atualizado: ${it.name || ''}`);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            tile.connect('clicked', () => {
                this.menu.close(false);
                openInFotos(it.path);
            });

            layout.attach(tile, idx % 3, Math.floor(idx / 3), 1, 1);
        });
    }

    destroy() {
        this._destroyed = true;
        super.destroy();
    }
});
