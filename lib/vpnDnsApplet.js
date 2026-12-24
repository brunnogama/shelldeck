// Applet VPN e DNS: mostra o estado de cada VPN (interface, IP, gateway) e os servidores DNS em uso.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import NM from 'gi://NM';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';

function ipv4(a) {
    return a?.get_ip4_config()?.get_addresses()?.[0]?.get_address() ?? null;
}

function gateway(a) {
    return a?.get_ip4_config()?.get_gateway() || null;
}

function servers(a) {
    const out = [...(a?.get_ip4_config()?.get_nameservers() ?? []), ...(a?.get_ip6_config()?.get_nameservers() ?? [])];
    return out;
}

export const VpnDnsApplet = GObject.registerClass(
class VpnDnsApplet extends Applet {
    _init(_ctx) {
        super._init('vpndns', 'VPN e DNS');
        this._icon = new St.Icon({icon_name: 'network-vpn-disabled-symbolic', style_class: 'system-status-icon'});
        this._iconBox.add_child(this._icon);
        this._card = this.addWidget(new MenuCard({iconName: 'network-vpn-symbolic', title: 'VPN e DNS', detail: '…'}));
        this._body = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-list vpndns-body'});
        this.addWidget(this._body);
        this._resolved = '';
        this._watchedVpns = new Set();
        NM.Client.new_async(null, (_o, res) => {
            try {
                this._nm = NM.Client.new_finish(res);
                this._nm.connectObject(
                    'active-connection-added', () => this._render(),
                    'active-connection-removed', () => this._render(),
                    'notify::primary-connection', () => this._render(), this);
                this._render();
            } catch (e) {
                console.error(`[meny] vpn/dns: ${e.message}`);
            }
        });
    }

    onOpen() {
        this._render();
        this._readResolved();
    }

    _section(text) {
        this._body.add_child(new St.Label({text, style_class: 'agenda-day'}));
    }

    _line(parent, k, v, cls = 'casa-state') {
        const row = new St.BoxLayout({x_expand: true, style_class: 'vpndns-line'});
        row.add_child(new St.Label({text: k, style_class: 'casa-state', width: 96}));
        const val = new St.Label({text: v, style_class: cls, x_expand: true});
        val.clutter_text.line_wrap = true;
        row.add_child(val);
        parent.add_child(row);
    }

    _cardBox() {
        const b = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-row meny-bat-box'});
        this._body.add_child(b);
        return b;
    }

    _render() {
        if (!this._nm)
            return;
        for (const a of this._watchedVpns) {
            try { a.disconnectObject(this); } catch (_e) {}
        }
        this._watchedVpns.clear();
        this._body.destroy_all_children();
        const active = this._nm.get_active_connections();
        const vpns = active.filter(a => ['vpn', 'wireguard'].includes(a.get_connection_type()) ||
            a.get_vpn?.());
        for (const v of vpns) {
            v.connectObject('notify::state', () => this._render(), this);
            this._watchedVpns.add(v);
        }
        const all = this._nm.get_connections().filter(c => ['vpn', 'wireguard'].includes(c.get_connection_type()));

        this._icon.icon_name = vpns.length ? 'network-vpn-symbolic' : 'network-vpn-disabled-symbolic';
        if (vpns.length)
            this._icon.add_style_class_name('vpndns-on');
        else
            this._icon.remove_style_class_name('vpndns-on');
        this._card.setIcon(this._icon.icon_name);
        this._card.setTitle(vpns.length ? 'VPN conectada' : 'Sem VPN');
        this._card.setDetail(vpns.length ? vpns.map(a => a.get_id()).join(', ') : 'Tráfego direto, sem túnel');

        this._section('VPN');
        if (!all.length) {
            this._body.add_child(new St.Label({text: 'Nenhuma VPN configurada no NetworkManager.', style_class: 'casa-empty'}));
        } else {
            const box = this._cardBox();
            for (const c of all) {
                const a = active.find(x => x.get_uuid() === c.get_uuid());
                const on = a?.get_state() === NM.ActiveConnectionState.ACTIVATED;
                this._line(box, c.get_id(), on ? 'conectada' : 'desligada', on ? 'vpndns-ok' : 'casa-state');
                if (on) {
                    const dev = a.get_devices()?.[0];
                    this._line(box, '  interface', dev?.get_iface() ?? '—');
                    this._line(box, '  IP', ipv4(a) ?? '—');
                    const gw = gateway(a);
                    if (gw)
                        this._line(box, '  gateway', gw);
                }
            }
        }

        this._section('DNS em uso');
        let any = false;
        let dnsBox = null;
        for (const a of active) {
            if (a.get_connection_type() === 'loopback')
                continue;
            const list = servers(a);
            if (!list.length)
                continue;
            any = true;
            dnsBox ??= this._cardBox();
            this._line(dnsBox, a.get_id(), list.join('\n'), 'casa-name');
            const doms = a.get_ip4_config()?.get_searches?.() ?? [];
            if (doms.length)
                this._line(dnsBox, '  domínios', doms.join(', '));
        }
        if (!any)
            this._body.add_child(new St.Label({text: 'Sem servidores DNS informados pelas conexões.', style_class: 'casa-empty'}));
        if (this._resolved) {
            this._section('Resolvedor do sistema');
            const rBox = this._cardBox();
            const l = new St.Label({text: this._resolved, style_class: 'casa-state'});
            l.clutter_text.line_wrap = true;
            rBox.add_child(l);
        }
    }

    _readResolved() {
        try {
            const p = Gio.Subprocess.new(['resolvectl', 'dns'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            p.communicate_utf8_async(null, null, (proc, res) => {
                try {
                    const [, out] = proc.communicate_utf8_finish(res);
                    this._resolved = (out ?? '').trim().split('\n').filter(Boolean).slice(0, 6).join('\n');
                    this._render();
                } catch (_e) { /* sem resolvectl */ }
            });
        } catch (_e) { /* sem resolvectl */ }
    }

    destroy() {
        for (const a of this._watchedVpns ?? []) {
            try { a.disconnectObject(this); } catch (_e) {}
        }
        this._watchedVpns?.clear();
        this._nm?.disconnectObject(this);
        this._nm = null;
        super.destroy();
    }
});
