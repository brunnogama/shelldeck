// Applet Casa: controla o Home Assistant direto da barra (luzes, tomadas, clima,
// aspirador, câmeras, mídia, sensores). Clique no cartão liga/desliga; clique
// direito abre os ajustes. O visual segue o estilo escolhido para todos os menus.
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {HaClient, loadConfig} from './casa/ha.js';

const POLL_OPEN_SECONDS = 4;
const MENU_INNER_W = 340; // largura útil da grade (px)
const SECTIONS = [
    ['Luzes', ['light']],
    ['Tomadas', ['switch', 'fan', 'input_boolean']],
    ['Ar-condicionado', ['climate']],
    ['Aspirador', ['vacuum']],
    ['Mídia', ['media_player']],
    ['Segurança', ['@safety']],
    ['Acesso', ['lock', 'cover']],
    ['Cenas e botões', ['scene', 'script', 'button']],
    ['Câmeras', ['camera', 'image']],
    ['Sensores', ['sensor', 'binary_sensor']],
];
const ICON_FOR = {
    light: 'bulb', switch: 'plug', input_boolean: 'switch', fan: 'fan', climate: 'ac', vacuum: 'vacuum',
    camera: 'camera', image: 'camera', media_player: 'speaker', lock: 'lock', cover: 'blinds',
    scene: 'scene', script: 'scene', button: 'scene', sensor: 'thermo', binary_sensor: 'shield',
};
const COLORS = [[0, 100], [28, 100], [50, 100], [120, 80], [180, 80], [215, 90], [270, 70], [320, 80]];


function hsToRgb(h, sat) {
    const sl = sat / 100, l = 0.55;
    const a = sl * Math.min(l, 1 - l);
    const f = n => {
        const k = (n + h / 30) % 12;
        return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return `rgb(${f(0)}, ${f(8)}, ${f(4)})`;
}

const isSafety = e => e.domain === 'binary_sensor' &&
    (['smoke', 'gas', 'carbon_monoxide'].includes(e.deviceClass) ||
     /(?:^|[^a-z0-9])(fuma[cç]a|smoke|g[aá]s|gas|co2|carbon_monoxide)(?:$|[^a-z0-9])/i.test(`${e.name} ${e.id}`));

function sectionIndex(e) {
    const key = isSafety(e) ? '@safety' : e.domain;
    return SECTIONS.findIndex(s => s[1].includes(key));
}

function isOn(e) {
    if (e.unavailable)
        return false;
    switch (e.domain) {
    case 'climate': return e.state !== 'off';
    case 'vacuum': return e.state === 'cleaning' || e.state === 'returning';
    case 'media_player': return e.state === 'playing';
    case 'lock': return e.state === 'unlocked';
    case 'cover': return e.state === 'open' || e.state === 'opening';
    case 'binary_sensor': return e.state === 'on';
    case 'light': case 'switch': case 'fan': case 'input_boolean': return e.state === 'on';
    default: return false;
    }
}

const fmt = d => (Number.isInteger(d) ? `${d}` : d.toFixed(1));
const VAC = {cleaning: 'Limpando', docked: 'Na base', paused: 'Pausado', idle: 'Parado',
    returning: 'Voltando à base', error: 'Erro'};
const HVAC = {cool: 'Frio', heat: 'Calor', dry: 'Seco', fan_only: 'Ventilar', auto: 'Auto',
    heat_cool: 'Auto', off: 'Desligado'};
const FAN = {auto: 'Automático', sleep: 'Dormir', favorite: 'Favorito', low: 'Baixo', medium: 'Médio',
    high: 'Alto', silent: 'Silencioso', turbo: 'Turbo'};

function binaryText(e) {
    const on = e.state === 'on';
    switch (e.deviceClass) {
    case 'door': case 'window': case 'garage_door': case 'opening': return on ? 'Aberto' : 'Fechado';
    case 'motion': case 'occupancy': case 'presence': return on ? 'Detectado' : 'Livre';
    case 'moisture': return on ? 'Molhado' : 'Seco';
    case 'smoke': case 'gas': case 'carbon_monoxide': return on ? 'ALERTA' : 'Normal';
    case 'connectivity': return on ? 'Conectado' : 'Desconectado';
    default: return on ? 'Ligado' : 'Desligado';
    }
}

function stateText(e) {
    if (!e || e.unavailable)
        return 'Indisponível';
    switch (e.domain) {
    case 'light': return e.state === 'on' ? `Ligada${e.brightness != null ? ` · ${e.brightness}%` : ''}` : 'Desligada';
    case 'switch': case 'input_boolean': case 'fan': return e.state === 'on' ? 'Ligado' : 'Desligado';
    case 'climate': return e.state === 'off' ? 'Desligado' :
        `${HVAC[e.state] ?? e.state}${e.target != null ? ` · ${fmt(e.target)}°` : ''}`;
    case 'vacuum': return `${VAC[e.state] ?? e.state}${e.battery != null ? ` · ${e.battery}%` : ''}`;
    case 'media_player': return e.state === 'playing' ? (e.mediaTitle ?? 'Tocando') :
        (e.state === 'paused' ? 'Pausado' : 'Parado');
    case 'lock': return e.state === 'locked' ? 'Trancada' : 'Destrancada';
    case 'cover': return {open: 'Aberta', closed: 'Fechada', opening: 'Abrindo', closing: 'Fechando'}[e.state] ?? e.state;
    case 'camera': case 'image': return 'Ao vivo';
    case 'scene': case 'script': case 'button': return 'Acionar';
    case 'binary_sensor': return binaryText(e);
    default: return `${e.state}${e.unit ? ` ${e.unit}` : ''}`;
    }
}

function pixbufToContent(bytes) {
    const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
    const pb = GdkPixbuf.Pixbuf.new_from_stream(stream, null);
    stream.close(null);
    const image = new St.ImageContent({preferred_width: pb.get_width(), preferred_height: pb.get_height()});
    image.set_bytes(global.stage.context.get_backend().get_cogl_context(), pb.read_pixel_bytes(),
        pb.get_has_alpha() ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
        pb.get_width(), pb.get_height(), pb.get_rowstride());
    return image;
}

export const CasaApplet = GObject.registerClass(
class CasaApplet extends Applet {
    _init(ctx) {
        super._init('casa', 'Casa');
        this._ctx = ctx;
        this._settings = ctx.settings;
        this._client = new HaClient();
        this._states = new Map();
        this._areas = {};
        this._tiles = new Map();
        this._cameraImgs = new Map();
        this._detail = null;
        this._destroyed = false;
        this._pollId = 0;
        this._busy = false;
        this._failed = null;

        const files = ctx.extensionDir.get_child('assets').get_child('casa');
        this._iconCache = new Map();
        this._iconDir = files;

        this._icon = new St.Icon({style_class: 'system-status-icon', gicon: this._gicon('home')});
        this._iconBox.add_child(this._icon);

        this.menu.box.add_style_class_name('casa-menu');
        this._settings.connectObject(
            'changed::casa-cards', () => this._rebuild(),
            'changed::casa-names', () => this._rebuild(),
            'changed::casa-columns', () => this._rebuild(),
            this);

        this._card = this.addWidget(new MenuCard({
            iconName: 'dialog-information-symbolic', title: 'Casa', detail: 'Carregando…', withRefresh: true}));
        this._card.setIcon(this._gicon('home'));
        this._card.connect('refresh-clicked', () => this.refresh());
        if (this._ctx.openPrefs) {
            this._card.addAction('emblem-system-symbolic', 'Configurações da Casa', () => {
                this.menu.close(false);
                this._ctx.openPrefs?.();
            });
        }

        // Filtro rápido: Todos · Ligados
        this._casaFilter = 'all';
        this._casaFilterRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true, visible: false});
        this._casaFilterRow.layout_manager.homogeneous = true;
        this._casaFilterBtns = new Map();
        for (const [id, lbl] of [['all', 'Todos'], ['on', 'Ligados']]) {
            const b = new St.Button({
                label: lbl,
                style_class: `button sd-cc-pill${id === 'all' ? ' sd-cc-pill-on' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                this._casaFilter = id;
                for (const [k, btn] of this._casaFilterBtns) {
                    if (k === id) btn.add_style_class_name('sd-cc-pill-on');
                    else btn.remove_style_class_name('sd-cc-pill-on');
                }
                this._sync(true);
            });
            this._casaFilterRow.add_child(b);
            this._casaFilterBtns.set(id, b);
        }
        this.addWidget(this._casaFilterRow);

        this._main = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        this._content.add_child(this._main);
        this._detailBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, visible: false});
        this._content.add_child(this._detailBox);

        this._rebuild();
        // consulta em segundo plano (1 min) para avisar alarmes mesmo com o menu fechado
        this._bgId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            if (!this.menu.isOpen)
                this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._bgFirst = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 8, () => {
            this._bgFirst = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _gicon(name) {
        if (!this._iconCache.has(name)) {
            const f = this._iconDir.get_child(`casa-${name}-symbolic.svg`);
            this._iconCache.set(name, new Gio.FileIcon({file: f}));
        }
        return this._iconCache.get(name);
    }

    // ---------------- dados ----------------
    get _cards() {
        return this._settings.get_strv('casa-cards');
    }

    _name(e) {
        try {
            const custom = JSON.parse(this._settings.get_string('casa-names'));
            if (custom[e.id])
                return custom[e.id];
        } catch (_e) { /* sem nomes próprios */ }
        return e.name;
    }

    onOpen() {
        this.refresh();
        this._startPoll();
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen) {
            this._stopPoll();
            this._closeDetail();
        }
    }

    _startPoll() {
        this._stopPoll();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_OPEN_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPoll() {
        if (this._pollId)
            GLib.source_remove(this._pollId);
        this._pollId = 0;
    }

    async refresh() {
        if (this._busy || this._destroyed)
            return;
        if (!loadConfig()) {
            this._showSetup();
            return;
        }
        this._busy = true;
        try {
            const all = await this._client.states();
            if (this._destroyed)
                return;
            this._failed = null;
            this._states = new Map(all.map(e => [e.id, e]));
            if (!Object.keys(this._areas).length)
                this._client.areas(this._cards).then(a => { this._areas = a; });
            this._sync();
        } catch (e) {
            if (this._destroyed)
                return;
            this._failed = e.message;
            this._card.setDetail(`Sem conexão: ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    _showSetup() {
        this._main.destroy_all_children();
        this._body = null;
        this._scroll = null;
        this._signature = null;
        this._tiles.clear();
        this._card.setDetail('Não configurado');
        const label = new St.Label({
            text: 'Informe o endereço e o token do Home Assistant em Configurações do ShellDeck → Casa.',
            style_class: 'casa-empty', x_expand: true});
        label.clutter_text.line_wrap = true;
        this._main.add_child(label);
        const btn = new St.Button({label: 'Abrir configurações', style_class: 'button casa-pill', x_align: Clutter.ActorAlign.CENTER});
        btn.connect('clicked', () => { this.menu.close(false); this._ctx.openPrefs?.(); });
        this._main.add_child(btn);
    }

    // ---------------- grade ----------------
    _rebuild() {
        if (this._destroyed)
            return;
        this._closeDetail();
        this._main.destroy_all_children();
        this._body = null;
        this._scroll = null;
        this._signature = null;
        this._tiles.clear();
        this._cameraImgs.clear();
        const cards = this._cards;
        if (!loadConfig()) {
            this._showSetup();
            return;
        }
        if (!cards.length) {
            this._card.setDetail('Nenhum cartão');
            const label = new St.Label({
                text: 'Escolha os dispositivos em Configurações do ShellDeck → Casa.',
                style_class: 'casa-empty', x_expand: true});
            this._main.add_child(label);
            return;
        }
        const scroll = new St.ScrollView({
            style_class: 'casa-scroll', x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true});
        const scenes = cards.filter(id => id.startsWith('scene.') || id.startsWith('script.'));
        if (scenes.length) {
            const srow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
            for (const id of scenes.slice(0, 5)) {
                const b = new St.Button({style_class: 'button sd-cc-pill', can_focus: true, label: this._sceneName(id)});
                b.connect('clicked', () => this._act(id.split('.')[0], 'turn_on', id));
                srow.add_child(b);
            }
            this._main.add_child(srow);
        }
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-body'});
        scroll.set_child(this._body);
        this._scroll = scroll;
        this._main.add_child(scroll);
        this._lightsOff = null;
        this._sync(true);
    }

    _sync(force = false) {
        const cards = this._cards;
        const known = cards.map(id => this._states.get(id)).filter(Boolean);
        const on = known.filter(isOn).length;
        this._card.setActive(!this._failed && on > 0);
        this._card.setDetail(this._failed ? `Sem conexão: ${this._failed}` :
            (on ? `${on} ${on === 1 ? 'ligado' : 'ligados'}` : 'Tudo desligado'));
        if (this._casaFilterRow)
            this._casaFilterRow.visible = known.length > 0;
        const onBtn = this._casaFilterBtns?.get('on');
        if (onBtn)
            onBtn.label = on > 0 ? `Ligados (${on})` : 'Ligados';
        this._icon.opacity = on ? 255 : 190;
        // alarme: detector de fumaça/gás ligado deixa o ícone vermelho e avisa uma vez
        const alarms = known.filter(e => isSafety(e) && e.state === 'on' && e.deviceClass !== 'connectivity');
        if (alarms.length)
            this._icon.add_style_class_name('casa-bar-alert');
        else
            this._icon.remove_style_class_name('casa-bar-alert');
        this._alarmed ??= new Set();
        for (const e of alarms) {
            if (!this._alarmed.has(e.id)) {
                this._alarmed.add(e.id);
                this._alert(this._name(e), 'Alerta no detector!');
            }
        }
        for (const id of [...this._alarmed]) {
            if (!alarms.some(e => e.id === id))
                this._alarmed.delete(id);
        }

        if (!this._body) {
            if (loadConfig() && cards.length)
                this._rebuild();
            return;
        }
        const shown = this._casaFilter === 'on' ? known.filter(isOn) : known;
        const signature = `${this._casaFilter}|` + shown.map(e => e.id).join(',') + `|${known.length}`;
        if (force || signature !== this._signature || (shown.length && !this._body.get_n_children())) {
            this._signature = signature;
            this._buildGrid(shown);
        }
        for (const [id, t] of this._tiles)
            t.update(this._states.get(id));
        this._updateLightsOff();
        this._detail?.update?.(this._states.get(this._detail.id));
        this._refreshCameras();
    }

    _buildGrid(entities) {
        if (!this._body)
            return;
        const cols = Math.max(2, Math.min(4, this._settings.get_int('casa-columns')));
        this._body.destroy_all_children();
        this._tiles.clear();
        this._cameraImgs.clear();
        if (!entities.length) {
            this._body.add_child(new St.Label({
                text: this._casaFilter === 'on' ? 'Nenhum dispositivo ligado no momento.' : 'Nenhum dispositivo disponível.',
                style_class: 'sd-devports-empty',
            }));
            return;
        }
        const tileW = Math.floor((MENU_INNER_W - (cols - 1) * 8) / cols);
        const bySection = SECTIONS.map(() => []);
        for (const e of entities) {
            const i = sectionIndex(e);
            if (i >= 0)
                bySection[i].push(e);
        }
        SECTIONS.forEach(([title], i) => {
            const items = bySection[i];
            if (!items.length)
                return;
            const head = new St.BoxLayout({style_class: 'casa-section-head', x_expand: true});
            head.add_child(new St.Label({text: title, style_class: 'casa-section', x_expand: true,
                y_align: Clutter.ActorAlign.CENTER}));
            if (title === 'Luzes') {
                this._lightsOff = new St.Button({label: 'Apagar todas', style_class: 'button casa-pill', visible: false});
                this._lightsOff.connect('clicked', () => this._allLightsOff());
                head.add_child(this._lightsOff);
            }
            this._body.add_child(head);

            const layout = new Clutter.GridLayout({column_spacing: 8, row_spacing: 8});
            const grid = new St.Widget({layout_manager: layout, x_expand: true, style_class: 'casa-grid'});
            let col = 0, row = 0;
            for (const e of items) {
                const wide = e.domain === 'camera' || e.domain === 'image';
                const span = wide ? Math.min(2, cols) : 1;
                if (col + span > cols) {
                    col = 0;
                    row++;
                }
                const tile = this._makeTile(e);
                tile.actor.set_width(tileW * span + 8 * (span - 1));
                layout.attach(tile.actor, col, row, span, 1);
                this._tiles.set(e.id, tile);
                col += span;
                if (col >= cols) {
                    col = 0;
                    row++;
                }
            }
            this._body.add_child(grid);
        });
        const rows = Math.ceil(entities.length / cols);
        this._scroll.style = `max-height: ${Math.min(520, 40 + rows * 96 + 60)}px;`;
    }

    _alert(title, body) {
        try {
            if (!this._alertSource) {
                this._alertSource = new MessageTray.Source({title: 'Casa', iconName: 'dialog-warning-symbolic'});
                this._alertSource.connect('destroy', () => (this._alertSource = null));
                Main.messageTray.add(this._alertSource);
            }
            const n = new MessageTray.Notification({source: this._alertSource, title, body,
                iconName: 'dialog-warning-symbolic', urgency: MessageTray.Urgency.CRITICAL});
            this._alertSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] alerta da casa: ${e.message}`);
        }
    }

    _sceneName(id) {
        const e = this._states.get(id);
        return e ? this._name(e) : id.split('.')[1].replace(/_/g, ' ');
    }

    _updateLightsOff() {
        if (!this._lightsOff)
            return;
        const any = this._cards.some(id => id.startsWith('light.') && this._states.get(id)?.state === 'on');
        this._lightsOff.visible = any;
    }

    async _allLightsOff() {
        const ids = this._cards.filter(id => id.startsWith('light.') && this._states.get(id)?.state === 'on');
        if (ids.length)
            await this._act('light', 'turn_off', ids.join(','));
    }

    // ---------------- cartão ----------------
    _makeTile(e) {
        const wide = e.domain === 'camera' || e.domain === 'image';
        const actor = new St.Button({
            style_class: 'casa-tile', can_focus: true, reactive: true,
            button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.SECONDARY,
        });
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-tile-box'});
        actor.set_child(box);

        let image = null;
        if (wide) {
            image = new St.Widget({style_class: 'casa-camera', x_expand: true, height: 92,
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT});
            box.add_child(image);
            this._cameraImgs.set(e.id, image);
        }
        const circle = new St.Bin({style_class: 'casa-icon', y_align: Clutter.ActorAlign.CENTER});
        const icon = new St.Icon({gicon: this._gicon(ICON_FOR[e.domain] ?? 'switch'), icon_size: 15});
        circle.set_child(icon);
        const room = new St.Label({style_class: 'casa-room', x_expand: true, x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER});
        room.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        if (!wide) {
            const top = new St.BoxLayout({x_expand: true});
            top.add_child(circle);
            top.add_child(room);
            box.add_child(top);
        }
        const name = new St.Label({style_class: 'casa-name'});
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const state = new St.Label({style_class: 'casa-state'});
        state.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        if (wide) {
            const line = new St.BoxLayout({x_expand: true});
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
            col.add_child(name);
            col.add_child(state);
            line.add_child(circle);
            line.add_child(col);
            box.add_child(line);
        } else {
            box.add_child(name);
            box.add_child(state);
        }

        actor.connect('clicked', (_b, button) => {
            const cur = this._states.get(e.id) ?? e;
            if (button === 3)
                this._openDetail(cur);
            else
                this._toggle(cur);
        });

        const tile = {
            actor,
            update: ent => {
                const cur = ent ?? e;
                name.text = this._name(cur);
                state.text = stateText(ent);
                room.text = this._areas[cur.id] ?? '';
                const on = ent ? isOn(ent) : false;
                for (const [cls, v] of [['casa-on', on], ['casa-off', !on], ['casa-unavailable', !ent || ent.unavailable],
                    ['casa-light', ent?.domain === 'light'], ['casa-alert', ent && isSafety(ent) && ent.state === 'on']]) {
                    if (v)
                        actor.add_style_class_name(cls);
                    else
                        actor.remove_style_class_name(cls);
                }
            },
        };
        tile.update(e);
        return tile;
    }

    async _toggle(e) {
        const svc = {
            light: 'toggle', switch: 'toggle', fan: 'toggle', input_boolean: 'toggle', cover: 'toggle',
            climate: e.state === 'off' ? 'turn_on' : 'turn_off',
            vacuum: e.state === 'cleaning' || e.state === 'returning' ? 'pause' : 'start',
            lock: e.state === 'locked' ? 'unlock' : 'lock',
            media_player: 'media_play_pause', scene: 'turn_on', script: 'turn_on', button: 'press',
        }[e.domain];
        if (!svc) {
            if (e.domain === 'camera' || e.domain === 'image')
                this._openDetail(e);
            return;
        }
        await this._act(e.domain, svc, e.id);
    }

    async _act(domain, service, entityId, extra = {}) {
        let ok = false;
        try {
            ok = await this._client.call(domain, service, entityId, extra);
        } catch (_e) { /* trata abaixo */ }
        if (this._destroyed)
            return false;
        if (!ok)
            this._card.setDetail('O Home Assistant não respondeu');
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
        return ok;
    }

    // ---------------- câmeras ----------------
    async _refreshCameras() {
        for (const [id, actor] of this._cameraImgs) {
            if (this._cameraBusy?.has(id))
                continue;
            (this._cameraBusy ??= new Set()).add(id);
            try {
                const bytes = await this._client.cameraImage(id);
                if (bytes && !this._destroyed && actor.get_stage())
                    actor.content = pixbufToContent(bytes);
            } catch (e) { console.error(`[meny] câmera ${id}: ${e.message}`); } finally {
                this._cameraBusy.delete(id);
            }
        }
    }

    // ---------------- ajustes de um dispositivo ----------------
    _openDetail(e) {
        this._closeDetail();
        const d = this._buildDetail(e);
        this._detail = d;
        this._detailBox.add_child(d.actor);
        this._main.visible = false;
        this._detailBox.visible = true;
    }

    _closeDetail() {
        if (!this._detail)
            return;
        this._detail.destroy?.();
        this._detailBox.destroy_all_children();
        this._detail = null;
        this._detailBox.visible = false;
        this._main.visible = true;
    }

    _pill(label, cb, active = false) {
        const b = new St.Button({label, style_class: 'button casa-pill', can_focus: true});
        if (active)
            b.add_style_class_name('casa-pill-on');
        b.connect('clicked', cb);
        return b;
    }

    _slider(value, onCommit) {
        const s = new Slider(value);
        s.x_expand = true;
        s.add_style_class_name('casa-slider');
        s.connect('drag-begin', () => (s._dragging = true));
        s.connect('drag-end', () => {
            s._dragging = false;
            onCommit(s.value);
        });
        return s;
    }

    _buildDetail(e) {
        const root = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-detail'});
        const head = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-head'});
        const back = new St.Button({style_class: 'icon-button casa-back', can_focus: true,
            child: new St.Icon({icon_name: 'go-previous-symbolic', icon_size: 16})});
        back.connect('clicked', () => this._closeDetail());
        head.add_child(back);
        const titles = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const title = new St.Label({text: this._name(e), style_class: 'casa-detail-title'});
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const sub = new St.Label({text: stateText(e), style_class: 'casa-state'});
        titles.add_child(title);
        titles.add_child(sub);
        head.add_child(titles);
        root.add_child(head);

        const body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'casa-detail-body'});
        root.add_child(body);
        const row = () => {
            const r = new St.BoxLayout({x_expand: true, style_class: 'casa-detail-row'});
            body.add_child(r);
            return r;
        };
        const sliders = [];
        const id = e.id;
        const power = (label, on) => {
            const r = row();
            r.add_child(this._pill(label, () => this._toggle(this._states.get(id) ?? e), on));
            return r;
        };
        let camera = null;

        switch (e.domain) {
        case 'light': {
            power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e));
            if (e.brightness !== null || e.state === 'on') {
                body.add_child(new St.Label({text: 'Brilho', style_class: 'casa-detail-label'}));
                const s = this._slider((e.brightness ?? 100) / 100, v =>
                    this._act('light', 'turn_on', id, {brightness_pct: Math.max(1, Math.round(v * 100))}));
                body.add_child(s);
                sliders.push([s, ent => (ent.brightness ?? 100) / 100]);
            }
            if (e.colorModes.some(m => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww', 'color_temp'].includes(m))) {
                body.add_child(new St.Label({text: 'Cor', style_class: 'casa-detail-label'}));
                const r = row();
                for (const [label, k] of [['Quente', 2700], ['Neutra', 4000], ['Fria', 6500]])
                    r.add_child(this._pill(label, () => this._act('light', 'turn_on', id, {color_temp_kelvin: k})));
                if (e.colorModes.some(m => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(m))) {
                    const sw = row();
                    for (const hs of COLORS) {
                        const b = new St.Button({style_class: 'casa-swatch', can_focus: true,
                            style: `background-color: ${hsToRgb(hs[0], hs[1])};`});
                        b.connect('clicked', () => this._act('light', 'turn_on', id, {hs_color: hs}));
                        sw.add_child(b);
                    }
                }
            }
            break;
        }
        case 'climate': {
            const r = row();
            r.add_child(this._pill('−', () => this._act('climate', 'set_temperature', id,
                {temperature: (this._states.get(id)?.target ?? e.target ?? 24) - e.step})));
            const temp = new St.Label({text: e.target != null ? `${fmt(e.target)}°` : '—', style_class: 'casa-temp',
                x_expand: true, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
            r.add_child(temp);
            r.add_child(this._pill('+', () => this._act('climate', 'set_temperature', id,
                {temperature: (this._states.get(id)?.target ?? e.target ?? 24) + e.step})));
            if (e.current != null)
                body.add_child(new St.Label({text: `Temperatura atual: ${fmt(e.current)}°`, style_class: 'casa-state'}));
            const modes = row();
            for (const m of e.modes) {
                modes.add_child(this._pill(HVAC[m] ?? m, () => this._act('climate', 'set_hvac_mode', id, {hvac_mode: m}),
                    e.state === m));
            }
            break;
        }
        case 'fan': {
            power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e));
            if (e.presetModes.length) {
                const r = row();
                for (const m of e.presetModes)
                    r.add_child(this._pill(FAN[m.toLowerCase()] ?? m, () => this._act('fan', 'set_preset_mode', id, {preset_mode: m}), e.preset === m));
            }
            break;
        }
        case 'vacuum': {
            const r = row();
            r.add_child(this._pill('Iniciar', () => this._act('vacuum', 'start', id)));
            r.add_child(this._pill('Pausar', () => this._act('vacuum', 'pause', id)));
            const r2 = row();
            r2.add_child(this._pill('Voltar à base', () => this._act('vacuum', 'return_to_base', id)));
            r2.add_child(this._pill('Localizar', () => this._act('vacuum', 'locate', id)));
            break;
        }
        case 'media_player': {
            const info = new St.Label({text: e.mediaTitle ? `${e.mediaTitle}${e.mediaArtist ? ` — ${e.mediaArtist}` : ''}` : 'Nada tocando',
                style_class: 'casa-state'});
            info.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            body.add_child(info);
            const r = row();
            r.add_child(this._pill('⏮', () => this._act('media_player', 'media_previous_track', id)));
            r.add_child(this._pill(e.state === 'playing' ? 'Pausar' : 'Tocar', () => this._act('media_player', 'media_play_pause', id), e.state === 'playing'));
            r.add_child(this._pill('⏭', () => this._act('media_player', 'media_next_track', id)));
            if (e.volume !== null) {
                body.add_child(new St.Label({text: 'Volume', style_class: 'casa-detail-label'}));
                const s = this._slider(e.volume, v => this._act('media_player', 'volume_set', id, {volume_level: Math.round(v * 100) / 100}));
                body.add_child(s);
                sliders.push([s, ent => ent.volume ?? 0]);
            }
            break;
        }
        case 'camera': case 'image': {
            camera = new St.Widget({style_class: 'casa-camera casa-camera-big', x_expand: true, height: 220,
                content_gravity: Clutter.ContentGravity.RESIZE_ASPECT});
            body.add_child(camera);
            this._cameraImgs.set(id, camera);
            this._refreshCameras();
            this._liveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                this._refreshCameras();
                return GLib.SOURCE_CONTINUE;
            });
            break;
        }
        case 'lock': power(e.state === 'locked' ? 'Destrancar' : 'Trancar', e.state !== 'locked'); break;
        case 'cover': {
            const r = row();
            r.add_child(this._pill('Abrir', () => this._act('cover', 'open_cover', id)));
            r.add_child(this._pill('Parar', () => this._act('cover', 'stop_cover', id)));
            r.add_child(this._pill('Fechar', () => this._act('cover', 'close_cover', id)));
            break;
        }
        case 'switch': case 'input_boolean': power(isOn(e) ? 'Desligar' : 'Ligar', isOn(e)); break;
        default:
            body.add_child(new St.Label({text: stateText(e), style_class: 'casa-detail-big'}));
        }

        return {
            id, actor: root,
            update: ent => {
                if (!ent)
                    return;
                sub.text = stateText(ent);
                for (const [s, get] of sliders) {
                    if (!s._dragging)
                        s.value = get(ent);
                }
            },
            destroy: () => {
                if (this._liveId)
                    GLib.source_remove(this._liveId);
                this._liveId = 0;
                if (camera)
                    this._cameraImgs.delete(id);
            },
        };
    }

    destroy() {
        this._destroyed = true;
        if (this._bgId)
            GLib.source_remove(this._bgId);
        if (this._bgFirst)
            GLib.source_remove(this._bgFirst);
        this._bgId = this._bgFirst = 0;
        this._alertSource?.destroy();
        this._stopPoll();
        this._settings?.disconnectObject(this);
        this._client?.destroy();
        this._client = null;
        super.destroy();
    }
});
