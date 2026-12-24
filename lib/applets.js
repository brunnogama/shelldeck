// Applets que reaproveitam os componentes do GNOME (Wi-Fi, Bluetooth, som,
// notificações, energia) e informações extras de bateria.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {BatteryHealthControls} from './batteryHealth.js';
import {MenuCard, pressToggle} from './card.js';
import {makeExpander} from './expander.js';
import {PowerProfileRow} from './powerProfileRow.js';
import {ScreenControls} from './screenControls.js';
import {WifiList} from './wifiList.js';
import {batteryPill, levelColor} from './batteryPill.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

/** Wi-Fi / rede cabeada / VPN. */
export const WifiApplet = GObject.registerClass(
class WifiApplet extends Applet {
    _init(ctx) {
        super._init('wifi', 'Rede');
        const net = ctx.qs._network;
        this.setFallbackIcon('network-wireless-offline-symbolic');
        this.adoptIndicator(ctx.mover, net);

        const items = net?.quickSettingsItems ?? [];
        const wifi = items.find(i => i.constructor.name === 'NMWirelessToggle');
        if (wifi) {
            this._card = this.addWidget(new MenuCard({
                iconName: 'network-wireless-symbolic', withSwitch: true,
            }));
            this._card.bindToggle(wifi, {
                title: 'Wi-Fi',
                detail: t => t.subtitle || (t.checked ? 'Não conectado' : 'Desligado'),
            });
        }
        // o item do GNOME segue vivo (cuida do liga/desliga), mas a lista de redes é a do Meny:
        // mostra todas as redes ao alcance, com botão de buscar e ícone das configurações
        this.adoptItems(ctx.mover, items.filter(i => i === wifi), {hidePill: true, autoOpen: false});
        this._wifiList = new WifiList(this._content, () => {
            this.menu.close(false);
            try {
                Gio.AppInfo.create_from_commandline('gnome-control-center wifi', null, Gio.AppInfoCreateFlags.NONE)
                    .launch([], null);
            } catch (e) {
                console.error(`[meny] configurações de Wi-Fi: ${e.message}`);
            }
        });
        this.adoptItems(ctx.mover, items.filter(i => i !== wifi));
    }

    onOpen() {
        this._wifiList?.collapse();
    }

    destroy() {
        this._wifiList?.destroy();
        this._wifiList = null;
        super.destroy();
    }
});

/** Bluetooth: dispositivos conectados e pareados. */
export const BluetoothApplet = GObject.registerClass(
class BluetoothApplet extends Applet {
    _init(ctx) {
        super._init('bluetooth', 'Bluetooth');
        const bt = ctx.qs._bluetooth;
        const toggle = bt?.quickSettingsItems?.[0];

        // O indicador padrão some quando o Bluetooth está desligado; aqui o
        // ícone fica sempre visível e muda conforme o estado.
        this._icon = new St.Icon({
            icon_name: 'bluetooth-disabled-symbolic',
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._icon);
        const btIcon = () => toggle?.checked
            ? 'bluetooth-active-symbolic' : 'bluetooth-disabled-symbolic';
        toggle?.connectObject('notify::checked',
            () => (this._icon.icon_name = btIcon()), this);
        this._icon.icon_name = btIcon();

        this._card = this.addWidget(new MenuCard({
            iconName: 'bluetooth-disabled-symbolic', withSwitch: true,
        }));
        if (toggle) {
            this._card.bindToggle(toggle, {
                title: 'Bluetooth',
                icon: t => (t.checked ? 'bluetooth-active-symbolic' : 'bluetooth-disabled-symbolic'),
                detail: t => t.subtitle || (t.checked ? 'Ligado' : 'Desligado'),
            });
        }
        // Lista própria de dispositivos (BlueZ): um item por aparelho, com bateria e conectar/desconectar.
        // Não usa o submenu do GNOME, onde outras extensões (Quick Connect, Battery Meter) duplicam a lista.
        this._buildDevices();
        this.addLinkButton('Configurações de Bluetooth', 'gnome-control-center bluetooth', 'preferences-system-symbolic');
    }

    _buildDevices() {
        this._devBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
            style_class: 'meny-battery-list'});
        this.addWidget(this._devBox);
        this._devs = new Map();
        this._btDebounceId = 0;
        this._batSub = Gio.DBus.system.signal_subscribe('org.bluez', 'org.freedesktop.DBus.Properties',
            'PropertiesChanged', null, null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
                try {
                    const [ifaceName, changed] = params.deep_unpack();
                    if (ifaceName !== 'org.bluez.Device1' && ifaceName !== 'org.bluez.Battery1')
                        return;
                    const relevant = Object.prototype.hasOwnProperty.call(changed, 'Connected') ||
                        Object.prototype.hasOwnProperty.call(changed, 'Percentage') ||
                        Object.prototype.hasOwnProperty.call(changed, 'Paired');
                    if (!relevant)
                        return;
                    if (!this.menu.isOpen && !Object.prototype.hasOwnProperty.call(changed, 'Connected'))
                        return;
                    this._scheduleReadDevices();
                } catch (_e) {}
            });
        this._readDevices();
    }

    _scheduleReadDevices() {
        if (this._btDebounceId)
            return;
        this._btDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._btDebounceId = 0;
            if (!this._destroyed)
                this._readDevices();
            return GLib.SOURCE_REMOVE;
        });
    }

    onOpen() {
        this._readDevices();
    }

    _readDevices() {
        Gio.DBus.system.call('org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', null,
            new GLib.VariantType('(a{oa{sa{sv}}})'), Gio.DBusCallFlags.NONE, 3000, null, async (c, r) => {
                try {
                    const [objs] = c.call_finish(r).deepUnpack();
                    const list = [];
                    for (const [path, props] of Object.entries(objs)) {
                        const dev = props['org.bluez.Device1'];
                        if (!dev || !dev.Paired?.deepUnpack())
                            continue;
                        list.push({
                            path, name: dev.Alias?.deepUnpack() ?? dev.Name?.deepUnpack() ?? '?',
                            address: dev.Address?.deepUnpack() ?? '',
                            connected: !!dev.Connected?.deepUnpack(), icon: dev.Icon?.deepUnpack() ?? '',
                            pct: props['org.bluez.Battery1']?.Percentage?.deepUnpack() ?? null,
                        });
                    }
                    // bateria que o BlueZ não informa + periféricos sem Bluetooth (ex.: mouse/teclado com dongle USB)
                    const extras = await this._fillFromUpower(list);
                    this._showDevices(list, extras);
                } catch (_e) {
                    this._devBox.destroy_all_children();
                }
            });
    }

    async _fillFromUpower(list) {
        const UP_TYPES = {3: 'UPS', 5: 'Mouse', 6: 'Teclado', 7: 'Monitor', 17: 'Fone', 18: 'Headset', 22: 'Controle', 23: 'Caneta'};
        const call = (path, iface, method, args, type) => new Promise((resolve, reject) =>
            Gio.DBus.system.call('org.freedesktop.UPower', path, iface, method, args, type,
                Gio.DBusCallFlags.NONE, 3000, null, (c, r) => {
                    try { resolve(c.call_finish(r)); } catch (e) { reject(e); }
                }));
        const extras = [];
        try {
            const [paths] = (await call('/org/freedesktop/UPower', 'org.freedesktop.UPower', 'EnumerateDevices',
                null, new GLib.VariantType('(ao)'))).deepUnpack();
            for (const p of paths) {
                if (p.includes('DisplayDevice') || p.includes('line_power'))
                    continue;
                const [all] = (await call(p, 'org.freedesktop.DBus.Properties', 'GetAll',
                    new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']), new GLib.VariantType('(a{sv})'))).deepUnpack();
                const type = all.Type?.deepUnpack() ?? 0;
                if (type === 2) // bateria principal do notebook
                    continue;
                const present = all.IsPresent?.deepUnpack() ?? true;
                const pct = Math.round(all.Percentage?.deepUnpack() ?? -1);
                if (!present || pct < 0)
                    continue;
                const native = `${all.NativePath?.deepUnpack() ?? ''} ${all.Serial?.deepUnpack() ?? ''}`.toLowerCase();
                let matched = false;
                for (const d of list) {
                    const mac = d.address.toLowerCase();
                    if (mac && (native.includes(mac) || native.includes(mac.replace(/:/g, '_')) ||
                        native.includes(mac.replace(/:/g, '-')))) {
                        if (d.pct === null)
                            d.pct = pct;
                        matched = true;
                    }
                }
                if (!matched) {
                    extras.push({
                        name: all.Model?.deepUnpack() || UP_TYPES[type] || 'Periférico',
                        icon: all.IconName?.deepUnpack() || 'input-gaming-symbolic',
                        pct,
                    });
                }
            }
        } catch (_e) { /* sem UPower: segue sem bateria */ }
        return extras;
    }

    _showDevices(list, extras = []) {
        // um por endereço/caminho, conectados primeiro
        list.sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
        this._devBox.destroy_all_children();
        for (const d of list) {
            const row = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles meny-switch-row'});
            const name = new St.Label({text: d.name, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            row.add_child(new St.Icon({icon_name: `${d.icon || 'bluetooth'}-symbolic`, fallback_icon_name: 'bluetooth-active-symbolic',
                icon_size: 16, y_align: Clutter.ActorAlign.CENTER}));
            row.add_child(name);
            if (d.connected && d.pct !== null) {
                const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
                bat.add_child(batteryPill(d.pct));
                const [r, g, b] = levelColor(d.pct);
                const lbl = new St.Label({text: `${d.pct}%`, style_class: 'casa-name', y_align: Clutter.ActorAlign.CENTER,
                    style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`});
                bat.add_child(lbl);
                row.add_child(bat);
            }
            const sw = new PopupMenu.Switch(d.connected);
            const btn = new St.Button({style_class: 'meny-card-switch', can_focus: true, child: sw, y_align: Clutter.ActorAlign.CENTER});
            btn.connect('clicked', () => this._connect(d.path, !d.connected));
            row.add_child(btn);
            this._devBox.add_child(row);
        }
        if (extras.length) {
            this._devBox.add_child(new St.Label({text: 'Outros periféricos', style_class: 'agenda-day'}));
            for (const p of extras) {
                const row = new St.BoxLayout({x_expand: true, style_class: 'agenda-row'});
                row.add_child(new St.Icon({icon_name: p.icon, icon_size: 16, y_align: Clutter.ActorAlign.CENTER}));
                row.add_child(new St.Label({text: p.name, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
                const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
                bat.add_child(batteryPill(p.pct));
                const [r, g, b] = levelColor(p.pct);
                bat.add_child(new St.Label({text: `${p.pct}%`, style_class: 'casa-name', y_align: Clutter.ActorAlign.CENTER,
                    style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`}));
                row.add_child(bat);
                this._devBox.add_child(row);
            }
        }
    }

    _connect(path, on) {
        Gio.DBus.system.call('org.bluez', path, 'org.bluez.Device1', on ? 'Connect' : 'Disconnect', null, null,
            Gio.DBusCallFlags.NONE, 30000, null, (c, r) => {
                try { c.call_finish(r); } catch (e) { console.error(`[meny] bluetooth: ${e.message}`); }
                this._readDevices();
            });
    }

    destroy() {
        this._destroyed = true;
        if (this._btDebounceId) {
            GLib.source_remove(this._btDebounceId);
            this._btDebounceId = 0;
        }
        if (this._batSub)
            Gio.DBus.system.signal_unsubscribe(this._batSub);
        this._batSub = 0;
        super.destroy();
    }
});

/** Volume de saída/entrada e escolha de dispositivos. */
export const SoundApplet = GObject.registerClass(
class SoundApplet extends Applet {
    _init(ctx) {
        super._init('sound', 'Som');
        this.setFallbackIcon('audio-volume-high-symbolic');
        this.adoptIndicator(ctx.mover, ctx.qs._volumeOutput);

        this._outputSlider = ctx.qs._volumeOutput?.quickSettingsItems?.[0];
        this._card = this.addWidget(new MenuCard({iconName: 'audio-volume-high-symbolic'}));
        this._card.setTitle('Som');
        const syncCard = () => {
            const it = this._outputSlider;
            if (!it)
                return;
            this._card.setIcon(it.gicon ?? it.iconName);
            const pct = Math.round((it.slider?.value ?? 0) * 100);
            this._card.setDetail(pct === 0 ? 'Mudo' : `Volume ${pct}%`);
        };
        this._outputSlider?.connectObject(
            'notify::icon-name', syncCard, 'notify::gicon', syncCard, this);
        this._outputSlider?.slider?.connectObject('notify::value', syncCard, this);
        syncCard();

        const current = it => {
            try {
                const mi = it.menu._getMenuItems().find(m => m._ornament === PopupMenu.Ornament.CHECK);
                return mi?.label?.text ?? '';
            } catch (_e) {
                return '';
            }
        };
        this.adoptItems(ctx.mover, ctx.qs._volumeOutput?.quickSettingsItems,
            {dropdown: {title: 'Saída de som', icon: 'audio-speakers-symbolic', detail: current}});
        this.adoptItems(ctx.mover, ctx.qs._volumeInput?.quickSettingsItems,
            {dropdown: {title: 'Entrada de som', icon: 'audio-input-microphone-symbolic', detail: current}});

        // roda do mouse muda o volume; clique do meio liga/desliga o mudo
        this.onStageEvent(event => this._onStageEvent(event));
    }
});

SoundApplet.prototype._onStageEvent = function (event) {
    const type = event.type();
    if (type !== Clutter.EventType.SCROLL &&
        type !== Clutter.EventType.BUTTON_PRESS)
        return Clutter.EVENT_PROPAGATE;
    if (type === Clutter.EventType.BUTTON_PRESS) {
        if (event.get_button() !== 2)
            return Clutter.EVENT_PROPAGATE;
        this._outputSlider?.emit('icon-clicked');
        return Clutter.EVENT_STOP;
    }

    const slider = this._outputSlider?.slider;
    if (!slider)
        return Clutter.EVENT_PROPAGATE;
    const dir = event.get_scroll_direction();
    let delta = 0;
    if (dir === Clutter.ScrollDirection.UP)
        delta = 0.05;
    else if (dir === Clutter.ScrollDirection.DOWN)
        delta = -0.05;
    else if (dir === Clutter.ScrollDirection.SMOOTH)
        delta = -event.get_scroll_delta()[1] * 0.02;
    if (!delta)
        return Clutter.EVENT_PROPAGATE;
    slider.value = Math.max(0, Math.min(slider.maximum_value ?? 1, slider.value + delta));
    return Clutter.EVENT_STOP;
};

/** Sino: não perturbe + lista de notificações. */
export const NotificationsApplet = GObject.registerClass(
class NotificationsApplet extends Applet {
    _init(ctx) {
        super._init('notifications', 'Notificações');
        this._ctx = ctx;

        this._icon = new St.Icon({
            icon_name: 'preferences-system-notifications-symbolic',
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._icon);

        this._settings = new Gio.Settings({
            schema_id: 'org.gnome.desktop.notifications',
        });
        this._settings.connectObject('changed::show-banners',
            () => this._syncIcon(), this);
        this._syncIcon();

        const dnd = ctx.qs._doNotDisturb?.quickSettingsItems?.[0];
        this._card = this.addWidget(new MenuCard({
            iconName: 'preferences-system-notifications-symbolic', withSwitch: true,
        }));
        if (dnd) {
            this._card.bindToggle(dnd, {
                title: 'Não perturbe',
                icon: t => (t.checked ? 'notifications-disabled-symbolic'
                    : 'preferences-system-notifications-symbolic'),
                detail: t => (t.checked ? 'Ativado — banners silenciados' : 'Desativado'),
            });
        }
        this.adoptItems(ctx.mover, ctx.qs._doNotDisturb?.quickSettingsItems,
            {autoOpen: false, hidePill: true});

        this._buildProfiles(ctx, dnd);
        this._buildSmartNotifHub();

        // clique do meio liga/desliga o Não perturbe
        this.onStageEvent(event => {
            if (event.type() === Clutter.EventType.BUTTON_PRESS &&
                event.get_button() === 2) {
                if (dnd)
                    pressToggle(dnd);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        if (ctx.settings.get_boolean('notifications-in-bell')) {
            this._listBox = new St.BoxLayout({
                x_expand: true,
                style_class: 'painel-messages',
            });
            this._content.add_child(this._listBox);
            if (ctx.calendar.takeMessageList(this._listBox)) {
                const list = this._listBox.get_first_child();
                list.setCaptureContainer?.(this.menu.actor);
                this._tuneMessageList(list);
            }
        }
    }

    // Perfis: Normal / Foco / Reunião (Não perturbe e som de saída)
    _buildProfiles(ctx, dnd) {
        const profiles = [
            ['normal', 'Normal', 'user-available-symbolic'],
            ['foco', 'Foco', 'weather-clear-night-symbolic'],
            ['reuniao', 'Reunião', 'camera-web-symbolic'],
        ];
        const row = new St.BoxLayout({style_class: 'meny-profiles', x_expand: true});
        this._profileButtons = new Map();
        const current = ctx.settings.get_string('profile');

        for (const [id, label, icon] of profiles) {
            const inner = new St.BoxLayout({style_class: 'painel-link-box'});
            inner.add_child(new St.Icon({icon_name: icon, icon_size: 14}));
            inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const btn = new St.Button({
                style_class: 'button meny-profile',
                can_focus: true,
                x_expand: true,
                toggle_mode: false,
                child: inner,
            });
            if (id === current)
                btn.add_style_pseudo_class('checked');
            btn.connect('clicked', () => this._applyProfile(ctx, dnd, id));
            row.add_child(btn);
            this._profileButtons.set(id, btn);
        }
        this._content.add_child(row);
    }

    _applyProfile(ctx, dnd, id) {
        const wantDnd = id !== 'normal';
        if (dnd && dnd.checked !== wantDnd)
            pressToggle(dnd);

        // Reunião também silencia a saída de som (e Normal desfaz só o que ele fez)
        const stream = ctx.qs._volumeOutput?.quickSettingsItems?.[0]?._stream;
        if (stream) {
            if (id === 'reuniao') {
                if (!stream.isMuted) {
                    stream.change_is_muted(true);
                    this._mutedByProfile = true;
                }
            } else if (this._mutedByProfile) {
                stream.change_is_muted(false);
                this._mutedByProfile = false;
            }
        }

        ctx.settings.set_string('profile', id);
        for (const [pid, btn] of this._profileButtons) {
            if (pid === id)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
    }

    // ── Notificações Inteligentes: Agrupamento por App + Soneca (15m / 1h) ──
    _snoozeFilePath() {
        return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'shelldeck-notif-snooze.json']);
    }

    _saveSnoozes() {
        try {
            const data = this._snoozed.map(({id, app, title, body, wakeAtSec}) => ({id, app, title, body, wakeAtSec}));
            GLib.file_set_contents(this._snoozeFilePath(), JSON.stringify(data));
        } catch (_e) {}
    }

    _loadSnoozes() {
        try {
            const p = this._snoozeFilePath();
            if (!GLib.file_test(p, GLib.FileTest.IS_REGULAR)) return;
            const [ok, bytes] = GLib.file_get_contents(p);
            if (!ok) return;
            const arr = JSON.parse(new TextDecoder().decode(bytes));
            if (!Array.isArray(arr)) return;
            for (const s of arr) {
                if (!s || typeof s.title !== 'string' || !Number.isFinite(s.wakeAtSec)) continue;
                const id = this._snoozeSeq++;
                this._snoozed.push({id, app: s.app || 'Sistema', title: s.title, body: s.body || '', wakeAtSec: s.wakeAtSec});
            }
        } catch (_e) {}
    }

    _checkDueSnoozes() {
        if (this._smartDestroyed || !this._snoozed.length || Main.sessionMode.isLocked)
            return;
        const now = Math.floor(Date.now() / 1000);
        const due = this._snoozed.filter(x => x.wakeAtSec <= now);
        if (!due.length) return;
        this._snoozed = this._snoozed.filter(x => x.wakeAtSec > now);
        this._saveSnoozes();
        for (const item of due)
            Main.notify(`⏰ Soneca: ${item.title}`, item.body || item.app);
        this._renderSmartNotifs();
    }

    _buildSmartNotifHub() {
        this._smartDestroyed = false;
        this._notifGroups = new Map(); // appTitle -> {app, count, lastTitle, lastBody, lastTs, notifRef}
        this._snoozed = [];            // {id, app, title, body, wakeAtSec}
        this._trackedSources = new Set();
        this._snoozeSeq = 1;
        this._loadSnoozes();

        // Verifica por relógio real a cada 15s (sobrevive a suspensão e rebuild sem deriva de monotonic clock)
        this._snoozeTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            if (this._smartDestroyed) {
                this._snoozeTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._checkDueSnoozes();
            return GLib.SOURCE_CONTINUE;
        });

        this._smartExp = makeExpander('Agrupadas & Soneca', 'alarm-symbolic');
        this._smartBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-smart-notif-box',
        });
        this._smartExp.content.add_child(this._smartBox);
        this.addWidget(this._smartExp.actor);

        const trackSource = src => {
            if (!src || this._trackedSources.has(src)) return;
            this._trackedSources.add(src);
            src.connectObject(
                'notification-added', (_s, notif) => this._recordNotification(src, notif),
                'destroy', () => this._trackedSources.delete(src),
                this
            );
            for (const n of src.notifications ?? [])
                this._recordNotification(src, n);
        };

        try {
            for (const src of Main.messageTray.getSources?.() ?? [])
                trackSource(src);
            Main.messageTray.connectObject('source-added', (_t, src) => trackSource(src), this);
        } catch (_e) {}

        this._renderSmartNotifs();
    }

    _recordNotification(src, notif) {
        if (this._smartDestroyed || !notif) return;
        const app = (src?.title || 'Sistema').trim();
        const title = (notif.title || app).trim();
        const body = (notif.body || '').trim();
        if (!title && !body) return;
        if (title.startsWith('⏰ Soneca:')) return;

        const now = Math.floor(Date.now() / 1000);
        const prev = this._notifGroups.get(app);
        if (prev) {
            prev.count += 1;
            prev.lastTitle = title;
            prev.lastBody = body;
            prev.lastTs = now;
            prev.notifRef = notif;
        } else {
            this._notifGroups.set(app, {
                app,
                count: 1,
                lastTitle: title,
                lastBody: body,
                lastTs: now,
                notifRef: notif,
            });
            // Mantém no máximo 20 apps no histórico recente
            if (this._notifGroups.size > 20) {
                const oldestKey = this._notifGroups.keys().next().value;
                this._notifGroups.delete(oldestKey);
            }
        }
        this._renderSmartNotifs();
    }

    _snoozeGroup(group, minutes) {
        if (!group || this._smartDestroyed) return;
        try { group.notifRef?.destroy?.(); } catch (_e) {}
        const app = group.app;
        const title = group.lastTitle || app;
        const body = group.lastBody || '';
        this._notifGroups.delete(app);

        const id = this._snoozeSeq++;
        const wakeAtSec = Math.floor(Date.now() / 1000) + minutes * 60;
        this._snoozed.push({id, app, title, body, wakeAtSec});
        this._saveSnoozes();
        Main.notify('Notificação adiada', `${title} voltará em ${minutes >= 60 ? '1 hora' : `${minutes} min`}.`);
        this._renderSmartNotifs();
    }

    _wakeSnooze(item, deliver) {
        this._snoozed = this._snoozed.filter(x => x.id !== item.id);
        this._saveSnoozes();
        if (deliver && !this._smartDestroyed)
            Main.notify(`⏰ Soneca: ${item.title}`, item.body || item.app);
        this._renderSmartNotifs();
    }

    _renderSmartNotifs() {
        if (!this._smartBox || this._smartDestroyed) return;
        const gCount = this._notifGroups.size;
        const sCount = this._snoozed.length;
        const parts = [];
        if (gCount > 0) parts.push(`${gCount} ${gCount === 1 ? 'app' : 'apps'}`);
        if (sCount > 0) parts.push(`${sCount} em soneca`);
        this._smartExp?.setDetail(parts.join(' · ') || 'Vazio');

        this._smartBox.destroy_all_children();
        const now = Math.floor(Date.now() / 1000);

        if (sCount > 0) {
            this._smartBox.add_child(new St.Label({text: 'Em soneca', style_class: 'agenda-day'}));
            for (const item of this._snoozed) {
                const remMin = Math.max(1, Math.ceil((item.wakeAtSec - now) / 60));
                const row = new St.BoxLayout({style_class: 'sd-devports-row', x_expand: true});
                const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                info.add_child(new St.Label({text: item.title, style_class: 'sd-devports-proc'}));
                info.add_child(new St.Label({text: `${item.app} · em ${remMin} min`, style_class: 'sd-devports-sub'}));
                row.add_child(info);

                const wakeBtn = new St.Button({
                    label: 'Agora',
                    style_class: 'button sd-snooze-btn',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                wakeBtn.connect('clicked', () => this._wakeSnooze(item, true));
                const delBtn = new St.Button({
                    style_class: 'button sd-dl-act',
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
                });
                delBtn.connect('clicked', () => this._wakeSnooze(item, false));
                row.add_child(wakeBtn);
                row.add_child(delBtn);
                this._smartBox.add_child(row);
            }
        }

        const groups = [...this._notifGroups.values()].sort((a, b) => b.lastTs - a.lastTs);
        if (groups.length > 0) {
            this._smartBox.add_child(new St.Label({text: 'Recentes agrupadas', style_class: 'agenda-day'}));
            for (const g of groups.slice(0, 8)) {
                const row = new St.BoxLayout({style_class: 'sd-devports-row', x_expand: true});
                const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                const hdr = g.count > 1 ? `${g.app} (×${g.count})` : g.app;
                info.add_child(new St.Label({text: hdr, style_class: 'sd-devports-proc'}));
                info.add_child(new St.Label({
                    text: (g.lastBody || g.lastTitle).slice(0, 68),
                    style_class: 'sd-devports-sub',
                }));
                row.add_child(info);

                for (const mins of [15, 60]) {
                    const sb = new St.Button({
                        label: mins === 60 ? '1h' : '15m',
                        style_class: 'button sd-snooze-btn',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    sb.connect('clicked', () => this._snoozeGroup(g, mins));
                    row.add_child(sb);
                }
                this._smartBox.add_child(row);
            }
        } else if (sCount === 0) {
            this._smartBox.add_child(new St.Label({
                text: 'Nenhuma notificação recente para agrupar ou adiar.',
                style_class: 'sd-devports-empty',
            }));
        }
    }

    onOpen() {
        this._checkDueSnoozes();
        this._renderSmartNotifs();
    }

    // Ajustes na lista de notificações do GNOME (só enquanto está no sino):
    // "Limpar" só com notificações, aviso centralizado quando vazio e barra de
    // rolagem só quando precisa.
    _tuneMessageList(list) {
        try {
            const placeholder = list._placeholder;
            const clear = list._clearButton;
            const scroll = list._scrollView;
            this._listTuned = {
                list, placeholder, clear, scroll,
                label: placeholder._label.text,
                overlay: scroll.overlay_scrollbars,
                policy: scroll.vscrollbar_policy,
            };

            list.add_style_class_name('meny-message-list');
            placeholder._label.text = 'Sem notificações';
            placeholder.set({
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            placeholder._icon.x_align = Clutter.ActorAlign.CENTER;

            scroll.set({
                overlay_scrollbars: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
            });

            const sync = () => (clear.visible = !placeholder.visible);
            placeholder.connectObject('notify::visible', sync, this);
            sync();
        } catch (e) {
            console.error(`[meny] lista de notificações: ${e.message}`);
        }
    }

    _untuneMessageList() {
        const t = this._listTuned;
        this._listTuned = null;
        if (!t)
            return;
        try {
            t.placeholder.disconnectObject(this);
            t.list.remove_style_class_name('meny-message-list');
            t.placeholder._label.text = t.label;
            t.placeholder.set({x_expand: false, y_expand: false,
                x_align: Clutter.ActorAlign.FILL, y_align: Clutter.ActorAlign.FILL});
            t.scroll.set({overlay_scrollbars: t.overlay, vscrollbar_policy: t.policy});
            t.clear.visible = true;
        } catch (e) {
            console.error(`[meny] restaurar lista de notificações: ${e.message}`);
        }
    }

    _syncIcon() {
        const on = this._settings.get_boolean('show-banners');
        this._icon.icon_name = on
            ? 'preferences-system-notifications-symbolic'
            : 'notifications-disabled-symbolic';
    }

    destroy() {
        this._smartDestroyed = true;
        if (this._snoozeTickId) {
            GLib.source_remove(this._snoozeTickId);
            this._snoozeTickId = 0;
        }
        this._snoozed = [];
        for (const src of this._trackedSources ?? []) {
            try { src.disconnectObject(this); } catch (_e) {}
        }
        this._trackedSources?.clear();
        try { Main.messageTray.disconnectObject(this); } catch (_e) {}
        this._untuneMessageList();
        this._ctx.calendar.releaseMessageList();
        this._settings?.disconnectObject(this);
        this._settings = null;
        super.destroy();
    }
});

function formatDuration(seconds) {
    const total = Math.round(seconds / 60);
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h > 0 && m > 0)
        return `${h} h ${m} min`;
    if (h > 0)
        return `${h} h`;
    return `${Math.max(m, 1)} min`;
}

// Estados do UPower
const UP = {CHARGING: 1, DISCHARGING: 2, EMPTY: 3, FULL: 4, PENDING_CHARGE: 5,
    PENDING_DISCHARGE: 6};

/** Cartão com o estado da bateria (percentual, tempo restante etc.). */
const BatteryCard = GObject.registerClass(
class BatteryCard extends MenuCard {
    _init(onState = null) {
        super._init({iconName: 'battery-symbolic'});
        this._onState = onState;

        this._proxy = null;
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/DisplayDevice',
            'org.freedesktop.UPower.Device', null,
            (_src, res) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    this._proxy.connectObject('g-properties-changed',
                        () => this._sync(), this);
                    this._sync();
                } catch (e) {
                    this.setTitle('Bateria indisponível');
                    console.error(`[meny] UPower: ${e}`);
                }
            });
        this.connect('destroy', () => {
            this._proxy?.disconnectObject(this);
            this._proxy = null;
        });
    }

    _prop(name) {
        return this._proxy?.get_cached_property(name)?.deepUnpack();
    }

    _sync() {
        if (!this._proxy || !this._prop('IsPresent')) {
            this.setTitle('Sem bateria');
            this.setDetail('Alimentação por tomada');
            return;
        }
        const pct = Math.round(this._prop('Percentage') ?? 0);
        const state = this._prop('State');
        const toFull = this._prop('TimeToFull') ?? 0;
        const toEmpty = this._prop('TimeToEmpty') ?? 0;
        const rate = this._prop('EnergyRate') ?? 0;

        const icon = this._prop('IconName') ?? 'battery-symbolic';
        this.setIcon(icon);
        this.setTitle(`Bateria ${pct}%`);

        let detail;
        switch (state) {
        case UP.CHARGING:
            detail = toFull > 0
                ? `Carregando — ${formatDuration(toFull)} para completar`
                : 'Carregando';
            break;
        case UP.DISCHARGING:
            detail = toEmpty > 0
                ? `Na bateria — ${formatDuration(toEmpty)} restantes`
                : 'Na bateria';
            break;
        case UP.FULL:
            detail = 'Carga completa';
            break;
        case UP.PENDING_CHARGE:
            detail = 'Conectado — carregamento limitado';
            break;
        case UP.EMPTY:
            detail = 'Bateria esgotada';
            break;
        default:
            detail = 'Conectado à tomada';
        }
        if (rate > 0.1)
            detail += ` · ${rate.toFixed(1)} W`;
        this.setDetail(detail);
        this._onState?.(pct, state, icon);
    }
});

/** Bateria, modo de energia, brilho e ações do sistema (bloquear, desligar). */
export const PowerApplet = GObject.registerClass(
class PowerApplet extends Applet {
    _init(ctx) {
        super._init('power', 'Energia');
        this.setFallbackIcon('battery-symbolic');
        this.adoptIndicator(ctx.mover, ctx.qs._system);

        // Mantém o indicador monocromático original do GNOME oculto quando a pílula colorida está visível
        this._nativeSysInd = ctx.qs._system;
        const hideNativeBat = () => {
            if (!this._batPill?.visible)
                return;
            for (const c of this._iconBox.get_children()) {
                if (c !== this._batPill && c.visible)
                    c.visible = false;
            }
        };
        ctx.qs._system?.connectObject('notify::visible', hideNativeBat, this);

        // Pílula estilizada colorida de bateria na barra (carregando = verde, baixa = âmbar/vermelho)
        this._batPill = new St.BoxLayout({style_class: 'sd-bar-pill sd-bat-pill', visible: false});
        this._batIcon = new St.Icon({icon_name: 'battery-good-symbolic', icon_size: 15, style_class: 'sd-bar-icon'});
        this._batLbl = new St.Label({text: '', y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-bar-lbl'});
        this._batPill.add_child(this._batIcon);
        this._batPill.add_child(this._batLbl);
        this._iconBox.add_child(this._batPill);

        this.addWidget(new BatteryCard((pct, state, iconName) => {
            if (!this._batPill)
                return;
            this._batPill.visible = true;
            hideNativeBat();
            this._batIcon.icon_name = iconName || 'battery-good-symbolic';
            this._batLbl.text = `${pct}%`;
            for (const cls of ['sd-bat-charging', 'sd-bat-limit', 'sd-bat-warn', 'sd-bat-crit'])
                this._batPill.remove_style_class_name(cls);
            if (state === UP.CHARGING || state === UP.FULL)
                this._batPill.add_style_class_name('sd-bat-charging');
            else if (state === UP.PENDING_CHARGE)
                this._batPill.add_style_class_name('sd-bat-limit');
            else if (pct <= 15)
                this._batPill.add_style_class_name('sd-bat-crit');
            else if (pct <= 30)
                this._batPill.add_style_class_name('sd-bat-warn');
        }));
        // modo de energia: menu suspenso de uma linha (no lugar do bloco do GNOME)
        this._profile = new PowerProfileRow(this._content);
        // brilho: só o controle deslizante (sem o cartão "Brilho / Tela embutida" que o GNOME abre embaixo)
        this.adoptItems(ctx.mover, ctx.qs._brightness?.quickSettingsItems, {autoOpen: false});
        for (const it of ctx.qs._brightness?.quickSettingsItems ?? []) {
            if ('menuEnabled' in it)
                it.menuEnabled = false; // sem a setinha que abriria o cartão de brilho
        }
        // saúde da bateria e limite de carga (recolhido, só quando há bateria no notebook)
        this._health = makeExpander('Saúde e limite de carga', 'battery-good-symbolic');
        this._healthCtl = new BatteryHealthControls(this._health.content, t => this._health.setDetail(t));
        if (this._healthCtl.available)
            this.addWidget(this._health.actor);
        // tela e teclado ficam recolhidos num bloco só (modo noturno, tema escuro, rotação, luz do teclado)
        this._screen = makeExpander('Tela e teclado', 'video-display-symbolic');
        this.addWidget(this._screen.actor);
        this._screenCtl = new ScreenControls(this._screen.content, t => this._screen.setDetail(t));

        // roda do mouse sobre o ícone ajusta o brilho
        const brightness = ctx.qs._brightness?.quickSettingsItems?.[0]?.slider;
        this.onStageEvent(event => {
            if (!brightness || event.type() !== Clutter.EventType.SCROLL)
                return Clutter.EVENT_PROPAGATE;
            const dir = event.get_scroll_direction();
            let delta = 0;
            if (dir === Clutter.ScrollDirection.UP)
                delta = 0.05;
            else if (dir === Clutter.ScrollDirection.DOWN)
                delta = -0.05;
            else if (dir === Clutter.ScrollDirection.SMOOTH)
                delta = -event.get_scroll_delta()[1] * 0.02;
            if (!delta)
                return Clutter.EVENT_PROPAGATE;
            brightness.value = Math.max(0.02, Math.min(1, brightness.value + delta));
            return Clutter.EVENT_STOP;
        });
    }

    onOpen() {
        this._healthCtl?.sync();
        this._screenCtl?.sync();
        this._profile?.collapse();
        this._profile?.read();
    }

    destroy() {
        if (this._nativeSysInd) {
            try { this._nativeSysInd.disconnectObject(this); } catch (_e) {}
            try { this._nativeSysInd.visible = true; } catch (_e) {}
            this._nativeSysInd = null;
        }
        this._healthCtl?.destroy();
        this._healthCtl = null;
        this._profile?.destroy();
        this._profile = null;
        this._screenCtl?.destroy();
        this._screenCtl = null;
        super.destroy();
    }
});
