// Applet Rede: velocidade ao vivo, IP local/público e liga/desliga de VPN (NetworkManager).
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import NM from 'gi://NM';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {getJson} from './http.js';
import {switchRow} from './rows.js';

function fmtRate(bps) {
    if (bps >= 1048576)
        return `${(bps / 1048576).toFixed(1)} MB/s`;
    if (bps >= 1024)
        return `${Math.round(bps / 1024)} KB/s`;
    return `${Math.round(bps)} B/s`;
}
const short = bps => (bps >= 1048576 ? `${(bps / 1048576).toFixed(1)}M` : `${Math.round(bps / 1024)}K`);

const DEC = new TextDecoder();

function readTotals() {
    try {
        const [, bytes] = GLib.file_get_contents('/proc/net/dev');
        let rx = 0, tx = 0;
        for (const line of DEC.decode(bytes).split('\n').slice(2)) {
            const [name, rest] = line.split(':');
            if (!rest || name.trim() === 'lo' || /^(veth|docker|br-|virbr)/.test(name.trim()))
                continue;
            const f = rest.trim().split(/\s+/).map(Number);
            rx += f[0];
            tx += f[8];
        }
        return {rx, tx, t: GLib.get_monotonic_time() / 1e6};
    } catch (_e) {
        return null;
    }
}

export const RedeApplet = GObject.registerClass(
class RedeApplet extends Applet {
    _init(ctx) {
        super._init('rede', 'Rede');
        this._settings = ctx.settings;
        this._prev = readTotals();
        this._rates = {down: 0, up: 0};
        this._vpnRows = new Map();

        this._icon = new St.Icon({icon_name: 'network-transmit-receive-symbolic', style_class: 'system-status-icon'});
        this._label = new St.Label({text: ' ', style_class: 'meny-monitor-label', y_align: Clutter.ActorAlign.CENTER});
        this._iconBox.add_child(this._icon);
        this._iconBox.add_child(this._label);

        this._card = this.addWidget(new MenuCard({iconName: 'network-transmit-receive-symbolic', title: 'Rede', detail: '…'}));
        const statsCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-net-card',
        });
        this._speed = new St.Label({style_class: 'casa-detail-big', x_align: Clutter.ActorAlign.CENTER});
        this._ipLocal = new St.Label({style_class: 'casa-state', x_align: Clutter.ActorAlign.CENTER});
        statsCard.add_child(this._speed);
        statsCard.add_child(this._ipLocal);
        this.addWidget(statsCard);
        const pubRow = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        this._pubBtn = new St.Button({label: 'Mostrar IP público', style_class: 'button casa-pill', can_focus: true, x_expand: true});
        this._pubBtn.connect('clicked', () => this._fetchPublicIp());
        pubRow.add_child(this._pubBtn);
        this.addWidget(pubRow);
        this._vpnBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list'});
        this.addWidget(this._vpnBox);

        this._tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._sample();
            return GLib.SOURCE_CONTINUE;
        });
        NM.Client.new_async(null, (_o, res) => {
            try {
                this._nm = NM.Client.new_finish(res);
                this._nm.connectObject('notify::primary-connection', () => this._refreshInfo(),
                    'active-connection-added', () => this._refreshVpn(),
                    'active-connection-removed', () => this._refreshVpn(), this);
                this._refreshInfo();
                this._refreshVpn();
            } catch (e) {
                console.error(`[meny] rede: ${e.message}`);
            }
        });
        this._settings.connectObject('changed::net-show-speed', () => this._sample(), this);
    }

    onOpen() {
        this._sample();
        this._refreshInfo();
        this._refreshVpn();
    }

    _sample() {
        const show = this._settings.get_boolean('net-show-speed');
        this._label.visible = show;
        if (!show && !this.menu.isOpen)
            return;
        const cur = readTotals();
        if (cur && this._prev) {
            const dt = Math.max(cur.t - this._prev.t, 0.5);
            this._rates = {down: (cur.rx - this._prev.rx) / dt, up: (cur.tx - this._prev.tx) / dt};
        }
        this._prev = cur;
        if (show)
            this._label.text = `↓${short(this._rates.down)} ↑${short(this._rates.up)}`;
        if (this.menu.isOpen)
            this._speed.text = `↓ ${fmtRate(this._rates.down)}   ↑ ${fmtRate(this._rates.up)}`;
    }

    _refreshInfo() {
        const c = this._nm?.get_primary_connection();
        if (!c) {
            this._card.setTitle('Sem conexão');
            this._card.setDetail('');
            this._ipLocal.text = '';
            return;
        }
        this._card.setTitle(c.get_id());
        const type = c.get_connection_type();
        this._card.setDetail(type.includes('wireless') ? 'Wi-Fi' : (type.includes('ethernet') ? 'Cabo' : type));
        const addr = c.get_ip4_config()?.get_addresses()?.[0]?.get_address();
        this._ipLocal.text = addr ? `IP local: ${addr}` : '';
    }

    async _fetchPublicIp() {
        this._pubBtn.label = 'Consultando…';
        try {
            const r = await getJson('https://api.ipify.org?format=json');
            this._pubBtn.label = `IP público: ${r.ip}`;
        } catch (_e) {
            this._pubBtn.label = 'Não foi possível consultar';
        }
    }

    _refreshVpn() {
        if (!this._nm)
            return;
        const vpns = this._nm.get_connections().filter(c => ['vpn', 'wireguard'].includes(c.get_connection_type()));
        const active = new Map(this._nm.get_active_connections().map(a => [a.get_uuid(), a]));
        const key = vpns.map(c => c.get_uuid()).join(',');
        if (key !== this._vpnKey) {
            this._vpnKey = key;
            this._vpnBox.destroy_all_children();
            this._vpnRows.clear();
            for (const conn of vpns) {
                const row = switchRow(conn.get_id(), want => this._toggleVpn(conn, want), 'VPN');
                this._vpnBox.add_child(row.actor);
                this._vpnRows.set(conn.get_uuid(), row);
            }
        }
        for (const conn of vpns) {
            const a = active.get(conn.get_uuid());
            this._vpnRows.get(conn.get_uuid())?.set(a?.get_state() === NM.ActiveConnectionState.ACTIVATED);
        }
    }

    _toggleVpn(conn, want) {
        if (!this._nm)
            return;
        if (want) {
            this._nm.activate_connection_async(conn, null, null, null, (c, res) => {
                try { c.activate_connection_finish(res); } catch (e) { console.error(`[meny] VPN: ${e.message}`); }
                this._refreshVpn();
            });
        } else {
            const a = this._nm.get_active_connections().find(x => x.get_uuid() === conn.get_uuid());
            if (a) {
                this._nm.deactivate_connection_async(a, null, (c, res) => {
                    try { c.deactivate_connection_finish(res); } catch (e) { console.error(`[meny] VPN: ${e.message}`); }
                    this._refreshVpn();
                });
            }
        }
    }

    destroy() {
        if (this._tick)
            GLib.source_remove(this._tick);
        this._tick = 0;
        this._nm?.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this._nm = null;
        super.destroy();
    }
});
