// Applets que reaproveitam os componentes do GNOME (Wi-Fi, Bluetooth, som,
// notificações, energia) e informações extras de bateria.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import NM from 'gi://NM';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Applet} from './applet.js';
import {AudioDeckPanel} from './audioDeck.js';
import {BatteryHealthControls} from './batteryHealth.js';
import {MenuCard, makeGroupBox, pressToggle} from './card.js';
import {makeExpander} from './expander.js';
import {extractOtpCode} from './galaxyConfig.js';
import {getJson} from './http.js';
import {PowerProfileRow} from './powerProfileRow.js';
import {
    NOTIF_CATEGORIES,
    classifyNotification,
    extractConversationSender,
    formatConversationSummary,
    formatSnoozeDuration,
    minutesUntilTomorrow9am,
} from './notificationSmart.js';
import {switchRow} from './rows.js';
import {ScreenControls} from './screenControls.js';
import {WifiList} from './wifiList.js';
import {batteryPill, levelColor} from './batteryPill.js';

const NET_DEC = new TextDecoder();

function fmtNetRate(bps) {
    if (bps >= 1048576)
        return `${(bps / 1048576).toFixed(1)} MB/s`;
    if (bps >= 1024)
        return `${Math.round(bps / 1024)} KB/s`;
    return `${Math.round(bps)} B/s`;
}

const shortNetRate = bps => {
    if (bps >= 1048576) {
        const mb = bps / 1048576;
        return mb >= 99.95 ? `${Math.round(mb)}M` : `${mb.toFixed(1)}M`;
    }
    return `${Math.round(bps / 1024)}K`;
};

function readNetTotals() {
    try {
        const [, bytes] = GLib.file_get_contents('/proc/net/dev');
        let rx = 0, tx = 0;
        for (const line of NET_DEC.decode(bytes).split('\n').slice(2)) {
            const [name, rest] = line.split(':');
            const iface = name.trim();
            if (!rest || iface === 'lo' || /^(veth|docker|podman|cni|br-|virbr|tun|tap|wg|tailscale)/.test(iface))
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

function nmIpv4(a) {
    return a?.get_ip4_config()?.get_addresses()?.[0]?.get_address() ?? null;
}

function nmGateway(a) {
    return a?.get_ip4_config()?.get_gateway() || null;
}

function nmDnsServers(a) {
    return [
        ...(a?.get_ip4_config()?.get_nameservers() ?? []),
        ...(a?.get_ip6_config()?.get_nameservers() ?? []),
    ];
}

/** Wi-Fi, rede cabeada, velocidade ao vivo, IP local/público, VPN e DNS (NetworkManager). */
export const WifiApplet = GObject.registerClass(
class WifiApplet extends Applet {
    _init(ctx) {
        super._init('wifi', 'Wi-Fi, Rede, VPN e DNS');
        this._settings = ctx.settings;
        this._destroyed = false;
        this._prevNet = readNetTotals();
        this._rates = {down: 0, up: 0};
        this._downHist = Array(24).fill(0);
        this._upHist = Array(24).fill(0);
        this._vpnRows = new Map();
        this._watchedActive = new Set();
        this._vpnKey = null;
        this._resolvedDns = '';
        this._fetchingIp = false;

        const net = ctx.qs._network;
        this._netIndicator = net?._primaryIndicator ?? null;
        this._wifiSignalLevel = -1;
        this.setFallbackIcon('network-wireless-offline-symbolic');
        this.adoptIndicator(ctx.mover, net);

        // Ícone vetorial Cairo para sinal Wi-Fi: evita barras escuras de SVGs (ex.: WhiteSur)
        // quando o tema usa <g fill> + opacity com icon-shadow escuro na barra superior.
        if (this._netIndicator) {
            this._wifiIconArea = new St.DrawingArea({
                width: 16,
                height: 16,
                style_class: 'system-status-icon',
                y_align: Clutter.ActorAlign.CENTER,
                visible: false,
            });
            this._wifiIconArea.connect('repaint', area => this._paintWifiIcon(area));
            this._wifiIconArea.connect('style-changed', () => this._wifiIconArea.queue_repaint());
            this._iconBox.add_child(this._wifiIconArea);
            this._netIndicator.connectObject(
                'notify::icon-name', () => this._syncWifiIcon(),
                'notify::visible', () => this._syncWifiIcon(),
                this
            );
            this._syncWifiIcon();
        }

        // Velocidade ao vivo compacta na barra (opcional via 'net-show-speed')
        this._speedPill = new St.BoxLayout({
            style_class: 'sd-bar-pill sd-net-pill',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._speedPill.layout_manager.homogeneous = true;
        this._downLbl = new St.Label({
            text: '↓0K',
            style_class: 'sd-bar-lbl sd-net-val sd-res-temp',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._upLbl = new St.Label({
            text: '↑0K',
            style_class: 'sd-bar-lbl sd-net-val sd-res-cpu',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._speedPill.add_child(this._downLbl);
        this._speedPill.add_child(this._upLbl);
        this._iconBox.add_child(this._speedPill);
        this._syncFallback();

        const items = net?.quickSettingsItems ?? [];
        const wifi = items.find(i => i.constructor.name === 'NMWirelessToggle');
        const openWifiPrefs = () => {
            this.menu.close(false);
            try {
                Gio.AppInfo.create_from_commandline('gnome-control-center wifi', null, Gio.AppInfoCreateFlags.NONE)
                    .launch([], null);
            } catch (e) {
                console.error(`[meny] configurações de Wi-Fi: ${e.message}`);
            }
        };
        if (wifi) {
            this._card = this.addWidget(new MenuCard({
                iconName: 'network-wireless-symbolic', withSwitch: true,
            }));
            this._card.bindToggle(wifi, {
                title: 'Wi-Fi',
                detail: t => t.subtitle || (t.checked ? 'Não conectado' : 'Desligado'),
            });
            this._speedToggleBtn = this._card.addToggleAction(
                'network-transmit-receive-symbolic',
                'Mostrar velocidade (↓/↑) na barra',
                this._settings.get_boolean('net-show-speed'),
                () => this._settings.set_boolean('net-show-speed', !this._settings.get_boolean('net-show-speed'))
            );
            this._card.addAction('emblem-system-symbolic', 'Configurações de Wi-Fi', openWifiPrefs);
        } else {
            this._card = this.addWidget(new MenuCard({
                iconName: 'network-transmit-receive-symbolic', title: 'Rede', detail: '…',
            }));
            this._speedToggleBtn = this._card.addToggleAction(
                'network-transmit-receive-symbolic',
                'Mostrar velocidade (↓/↑) na barra',
                this._settings.get_boolean('net-show-speed'),
                () => this._settings.set_boolean('net-show-speed', !this._settings.get_boolean('net-show-speed'))
            );
            this._card.addAction('emblem-system-symbolic', 'Configurações de Rede', () => {
                this.menu.close(false);
                try {
                    Gio.AppInfo.create_from_commandline('gnome-control-center network', null, Gio.AppInfoCreateFlags.NONE)
                        .launch([], null);
                } catch (e) {
                    console.error(`[meny] configurações de Rede: ${e.message}`);
                }
            });
        }
        this._hasWifiToggle = !!wifi;

        // O item do GNOME segue vivo (cuida do liga/desliga), mas Wi-Fi e VPN usam as listas próprias do ShellDeck
        this.adoptItems(ctx.mover, items.filter(i => i === wifi || i.constructor.name === 'NMVpnToggle'), {hidePill: true, autoOpen: false});
        this._wifiList = new WifiList(this._content, openWifiPrefs);
        this.adoptItems(ctx.mover, items.filter(i => i !== wifi && i.constructor.name !== 'NMVpnToggle'));

        // Bloco unificado de velocidade ao vivo, IP local/público e gráfico Cairo
        const statsCard = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box meny-net-card',
        });
        const speedRow = new St.BoxLayout({x_expand: true, style_class: 'sd-net-speed-row'});
        speedRow.layout_manager.homogeneous = true;
        this._speedDownLbl = new St.Label({text: '↓ 0 B/s', style_class: 'sd-net-speed-val sd-res-temp', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        this._speedUpLbl = new St.Label({text: '↑ 0 B/s', style_class: 'sd-net-speed-val sd-res-cpu', x_expand: true, x_align: Clutter.ActorAlign.CENTER});
        speedRow.add_child(this._speedDownLbl);
        speedRow.add_child(this._speedUpLbl);
        this._ipLocalLbl = new St.Label({style_class: 'casa-state', x_align: Clutter.ActorAlign.CENTER, visible: false});
        this._graph = new St.DrawingArea({style_class: 'sd-sp-graph', x_expand: true, height: 52});
        this._graph.connect('repaint', area => this._drawNetGraph(area));
        statsCard.add_child(speedRow);
        statsCard.add_child(this._ipLocalLbl);
        statsCard.add_child(this._graph);
        this.addWidget(statsCard);

        const pubRow = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-pill-row'});
        this._pubBtn = new St.Button({
            label: 'Mostrar IP público',
            style_class: 'button sd-cc-pill',
            can_focus: true,
            x_expand: true,
        });
        this._pubBtn.connect('clicked', () => this._fetchPublicIp());
        pubRow.add_child(this._pubBtn);
        this.addWidget(pubRow);

        // Lista própria de VPNs / WireGuard (NetworkManager) + detalhes (interface, IP, gateway)
        this._vpnBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
            visible: false,
        });
        this.addWidget(this._vpnBox);

        // Seção recolhível unificada de VPN (detalhes) e DNS (conexões + resolvectl)
        this._dnsExp = makeExpander('VPN e DNS', 'network-vpn-symbolic');
        this._dnsBody = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list vpndns-body',
        });
        this._dnsExp.content.add_child(this._dnsBody);
        this.addWidget(this._dnsExp.actor);

        this._tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
            this._sampleNet();
            return GLib.SOURCE_CONTINUE;
        });
        this._settings.connectObject('changed::net-show-speed', () => this._sampleNet(), this);
        this._sampleNet();

        NM.Client.new_async(null, (_o, res) => {
            try {
                const nm = NM.Client.new_finish(res);
                if (this._destroyed)
                    return;
                this._nm = nm;
                this._nm.connectObject(
                    'notify::primary-connection', () => { this._refreshNetInfo(); this._refreshDns(); },
                    'active-connection-added', () => { this._refreshVpn(); this._refreshDns(); },
                    'active-connection-removed', () => { this._refreshVpn(); this._refreshDns(); },
                    'connection-added', () => this._refreshVpn(),
                    'connection-removed', () => this._refreshVpn(),
                    this
                );
                this._refreshNetInfo();
                this._refreshVpn();
                this._refreshDns();
            } catch (e) {
                console.error(`[meny] rede/vpn: ${e.message}`);
            }
        });
    }

    _syncFallback() {
        if (!this._fallback)
            return;
        const others = this._iconBox.get_children()
            .filter(c => c !== this._fallback && c !== this._speedPill);
        this._fallback.visible = !others.some(c => c.visible);
    }

    _sampleNet() {
        if (this._destroyed)
            return;
        const show = this._settings.get_boolean('net-show-speed');
        if (this._speedPill)
            this._speedPill.visible = show;
        this._speedToggleBtn?.setActive?.(show);
        if (!show && !this.menu.isOpen) {
            // Não acumula tráfego velho enquanto ocioso; evita leitura falsa e histórico obsoleto ao reabrir
            this._prevNet = null;
            this._rates = {down: 0, up: 0};
            this._downHist.fill(0);
            this._upHist.fill(0);
            return;
        }
        const cur = readNetTotals();
        if (cur && this._prevNet) {
            const dt = cur.t - this._prevNet.t;
            if (dt > 0 && dt <= 10) {
                this._rates = {
                    down: Math.max(0, (cur.rx - this._prevNet.rx) / Math.max(dt, 0.5)),
                    up: Math.max(0, (cur.tx - this._prevNet.tx) / Math.max(dt, 0.5)),
                };
            } else {
                this._rates = {down: 0, up: 0};
            }
        } else {
            this._rates = {down: 0, up: 0};
        }
        this._prevNet = cur;
        this._downHist.push(this._rates.down);
        this._upHist.push(this._rates.up);
        if (this._downHist.length > 24) this._downHist.shift();
        if (this._upHist.length > 24) this._upHist.shift();

        if (show) {
            this._downLbl.text = `↓${shortNetRate(this._rates.down)}`;
            this._upLbl.text = `↑${shortNetRate(this._rates.up)}`;
        }
        if (this.menu.isOpen) {
            this._speedDownLbl.text = `↓ ${fmtNetRate(this._rates.down)}`;
            this._speedUpLbl.text = `↑ ${fmtNetRate(this._rates.up)}`;
            this._graph.queue_repaint();
        }
    }

    _drawNetGraph(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const peak = Math.max(65536, ...this._downHist, ...this._upHist);
            for (const [hist, r, g, b] of [
                [this._upHist, 0.39, 0.82, 1.0],
                [this._downHist, 0.19, 0.82, 0.35],
            ]) {
                if (hist.length < 2) continue;
                const step = w / (hist.length - 1);
                const pts = hist.map((v, i) => [i * step, h - Math.min(1, v / peak) * (h - 6) - 3]);
                const grad = new Cairo.LinearGradient(0, 0, 0, h);
                grad.addColorStopRGBA(0, r, g, b, 0.32);
                grad.addColorStopRGBA(1, r, g, b, 0.02);
                cr.newPath();
                cr.moveTo(pts[0][0], h);
                for (const [x, y] of pts) cr.lineTo(x, y);
                cr.lineTo(pts[pts.length - 1][0], h);
                cr.closePath();
                cr.setSource(grad);
                cr.fill();
                cr.newPath();
                pts.forEach(([x, y], i) => (i === 0 ? cr.moveTo(x, y) : cr.lineTo(x, y)));
                cr.setSourceRGBA(r, g, b, 0.95);
                cr.setLineWidth(1.8);
                cr.stroke();
            }
        } finally {
            cr.$dispose();
        }
    }

    _refreshNetInfo() {
        const c = this._nm?.get_primary_connection();
        if (!c) {
            if (!this._hasWifiToggle) {
                this._card.setTitle('Sem conexão');
                this._card.setDetail('');
            }
            this._ipLocalLbl.text = '';
            this._ipLocalLbl.visible = false;
            return;
        }
        const type = c.get_connection_type() ?? '';
        const typeLabel = type.includes('wireless') ? 'Wi-Fi' : (type.includes('ethernet') ? 'Cabo' : type);
        if (!this._hasWifiToggle) {
            this._card.setTitle(c.get_id() || 'Rede');
            this._card.setDetail(typeLabel);
        }
        const addr = c.get_ip4_config()?.get_addresses()?.[0]?.get_address();
        this._ipLocalLbl.text = addr ? `IP local: ${addr}${typeLabel ? ` · ${typeLabel}` : ''}` : '';
        this._ipLocalLbl.visible = !!this._ipLocalLbl.text;
    }

    async _fetchPublicIp() {
        if (this._destroyed || this._fetchingIp)
            return;
        this._fetchingIp = true;
        this._pubBtn.reactive = false;
        this._pubBtn.label = 'Consultando…';
        try {
            const r = await getJson('https://api.ipify.org?format=json');
            if (this._destroyed)
                return;
            this._pubBtn.label = this.menu.isOpen ? `IP público: ${r.ip}` : 'Mostrar IP público';
        } catch (_e) {
            if (this._destroyed)
                return;
            this._pubBtn.label = this.menu.isOpen ? 'Não foi possível consultar' : 'Mostrar IP público';
        } finally {
            this._fetchingIp = false;
            if (!this._destroyed && this._pubBtn)
                this._pubBtn.reactive = true;
        }
    }

    _watchActiveVpns() {
        for (const a of this._watchedActive) {
            try { a.disconnectObject(this); } catch (_e) {}
        }
        this._watchedActive.clear();
        for (const a of this._nm?.get_active_connections() ?? []) {
            if (['vpn', 'wireguard'].includes(a.get_connection_type()) || a.get_vpn?.()) {
                a.connectObject('notify::state', () => { this._refreshVpn(); this._refreshDns(); }, this);
                this._watchedActive.add(a);
            }
        }
    }

    _refreshVpn() {
        if (!this._nm || this._destroyed)
            return;
        this._watchActiveVpns();
        const vpns = this._nm.get_connections().filter(c => ['vpn', 'wireguard'].includes(c.get_connection_type()));
        const active = new Map(this._nm.get_active_connections().map(a => [a.get_uuid(), a]));
        const key = vpns.map(c => `${c.get_uuid()}:${c.get_id()}`).join(',');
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
        this._vpnBox.visible = vpns.length > 0;
        for (const conn of vpns) {
            const a = active.get(conn.get_uuid());
            this._vpnRows.get(conn.get_uuid())?.set(a?.get_state() === NM.ActiveConnectionState.ACTIVATED);
        }
    }

    _dnsLine(parent, k, v, cls = 'casa-state') {
        const row = new St.BoxLayout({x_expand: true, style_class: 'vpndns-line'});
        row.add_child(new St.Label({text: k, style_class: 'casa-state', width: 92}));
        const val = new St.Label({text: v, style_class: cls, x_expand: true});
        val.clutter_text.line_wrap = true;
        row.add_child(val);
        parent.add_child(row);
    }

    _refreshDns() {
        if (!this._nm || this._destroyed || !this._dnsBody)
            return;
        this._dnsBody.destroy_all_children();
        const active = this._nm.get_active_connections();
        const activeVpns = active.filter(a =>
            (['vpn', 'wireguard'].includes(a.get_connection_type()) || a.get_vpn?.()) &&
            a.get_state() === NM.ActiveConnectionState.ACTIVATED
        );
        const allVpns = this._nm.get_connections().filter(c => ['vpn', 'wireguard'].includes(c.get_connection_type()));

        // Resumo na linha do expander
        let firstDns = '';
        for (const a of active) {
            if (a.get_connection_type() === 'loopback')
                continue;
            const s = nmDnsServers(a);
            if (s.length) {
                firstDns = s[0];
                break;
            }
        }
        const vpnSummary = activeVpns.length
            ? activeVpns.map(a => a.get_id()).join(', ')
            : (firstDns ? `DNS ${firstDns}` : 'Sem VPN');
        this._dnsExp?.setDetail(vpnSummary);

        const mkBox = () => {
            const b = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-row meny-bat-box'});
            this._dnsBody.add_child(b);
            return b;
        };

        // Detalhes de VPN (interface, IP, gateway)
        this._dnsBody.add_child(new St.Label({text: 'VPN', style_class: 'agenda-day'}));
        if (!allVpns.length) {
            this._dnsBody.add_child(new St.Label({text: 'Nenhuma VPN configurada no NetworkManager.', style_class: 'casa-empty'}));
        } else {
            const box = mkBox();
            for (const c of allVpns) {
                const a = active.find(x => x.get_uuid() === c.get_uuid());
                const on = a?.get_state() === NM.ActiveConnectionState.ACTIVATED;
                this._dnsLine(box, c.get_id(), on ? 'conectada' : 'desligada', on ? 'vpndns-ok' : 'casa-state');
                if (on) {
                    const dev = a.get_devices()?.[0];
                    this._dnsLine(box, '  interface', dev?.get_iface() ?? '—');
                    this._dnsLine(box, '  IP', nmIpv4(a) ?? '—');
                    const gw = nmGateway(a);
                    if (gw)
                        this._dnsLine(box, '  gateway', gw);
                }
            }
        }

        // Servidores DNS em uso por conexão
        this._dnsBody.add_child(new St.Label({text: 'DNS em uso', style_class: 'agenda-day'}));
        let anyDns = false;
        let dnsBox = null;
        for (const a of active) {
            if (a.get_connection_type() === 'loopback')
                continue;
            const list = nmDnsServers(a);
            if (!list.length)
                continue;
            anyDns = true;
            dnsBox ??= mkBox();
            this._dnsLine(dnsBox, a.get_id(), list.join('\n'), 'casa-name');
            const doms = a.get_ip4_config()?.get_searches?.() ?? [];
            if (doms.length)
                this._dnsLine(dnsBox, '  domínios', doms.join(', '));
        }
        if (!anyDns)
            this._dnsBody.add_child(new St.Label({text: 'Sem servidores DNS informados pelas conexões.', style_class: 'casa-empty'}));

        if (this._resolvedDns) {
            this._dnsBody.add_child(new St.Label({text: 'Resolvedor do sistema', style_class: 'agenda-day'}));
            const rBox = mkBox();
            const l = new St.Label({text: this._resolvedDns, style_class: 'casa-state'});
            l.clutter_text.line_wrap = true;
            rBox.add_child(l);
        }
    }

    _readResolvedDns() {
        try {
            const p = Gio.Subprocess.new(['resolvectl', 'dns'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            p.communicate_utf8_async(null, null, (proc, res) => {
                if (this._destroyed)
                    return;
                try {
                    const [, out] = proc.communicate_utf8_finish(res);
                    this._resolvedDns = (out ?? '')
                        .replace(/\r?\n[ \t]+/g, ' ')
                        .trim()
                        .split('\n')
                        .map(l => l.trim())
                        .filter(l => l && !l.endsWith(':'))
                        .slice(0, 6)
                        .join('\n');
                    this._refreshDns();
                } catch (_e) { /* sem resolvectl */ }
            });
        } catch (_e) { /* sem resolvectl */ }
    }

    _toggleVpn(conn, want) {
        if (!this._nm || this._destroyed)
            return;
        if (want) {
            this._nm.activate_connection_async(conn, null, null, null, (c, res) => {
                try { c.activate_connection_finish(res); } catch (e) { console.error(`[meny] VPN: ${e.message}`); }
                if (!this._destroyed)
                    this._refreshVpn();
            });
        } else {
            const a = this._nm.get_active_connections().find(x => x.get_uuid() === conn.get_uuid());
            if (a) {
                this._nm.deactivate_connection_async(a, null, (c, res) => {
                    try { c.deactivate_connection_finish(res); } catch (e) { console.error(`[meny] VPN: ${e.message}`); }
                    if (!this._destroyed)
                        this._refreshVpn();
                });
            }
        }
    }

    _wifiLevelFromIcon(name) {
        if (!name || !name.startsWith('network-wireless-signal-'))
            return -1;
        if (name.includes('excellent')) return 4;
        if (name.includes('good')) return 3;
        if (name.includes('ok')) return 2;
        if (name.includes('weak')) return 1;
        if (name.includes('none')) return 0;
        return -1;
    }

    _syncWifiIcon() {
        const ind = this._netIndicator;
        const area = this._wifiIconArea;
        if (!ind || !area)
            return;
        const level = ind.visible ? this._wifiLevelFromIcon(ind.icon_name) : -1;
        this._wifiSignalLevel = level;
        if (level >= 0) {
            ind.opacity = 0;
            ind.set_style('width: 0px; icon-size: 0px; margin: 0px; padding: 0px;');
            area.visible = true;
            area.queue_repaint();
        } else {
            area.visible = false;
            ind.opacity = 255;
            ind.set_style(null);
        }
        this._syncFallback();
    }

    _paintWifiIcon(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            const s = Math.min(w, h);
            const fg = area.get_theme_node().get_foreground_color();
            const r = fg.red / 255;
            const g = fg.green / 255;
            const b = fg.blue / 255;
            const baseA = (fg.alpha / 255) || 0.95;
            const level = this._wifiSignalLevel;

            const cx = w / 2;
            const cy = h * 0.78;
            const a1 = -Math.PI * 0.78;
            const a2 = -Math.PI * 0.22;

            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(Math.max(1.4, s * 0.105));

            const radii = [s * 0.22, s * 0.40, s * 0.58];
            for (let i = 0; i < radii.length; i++) {
                const active = level >= i + 2;
                cr.setSourceRGBA(r, g, b, active ? baseA : baseA * 0.32);
                cr.arc(cx, cy, radii[i], a1, a2);
                cr.stroke();
            }

            // Ponto inferior
            cr.setSourceRGBA(r, g, b, level >= 1 ? baseA : baseA * 0.32);
            cr.arc(cx, cy, Math.max(1.15, s * 0.085), 0, Math.PI * 2);
            cr.fill();
        } finally {
            cr.$dispose();
        }
    }

    onOpen() {
        this._wifiList?.collapse();
        this._dnsExp?.setOpen(false);
        this._sampleNet();
        this._refreshNetInfo();
        this._refreshVpn();
        this._refreshDns();
        this._readResolvedDns();
    }

    onClose() {
        if (!this._destroyed && this._pubBtn)
            this._pubBtn.label = 'Mostrar IP público';
    }

    destroy() {
        this._destroyed = true;
        if (this._tick) {
            GLib.source_remove(this._tick);
            this._tick = 0;
        }
        for (const a of this._watchedActive ?? []) {
            try { a.disconnectObject(this); } catch (_e) {}
        }
        this._watchedActive?.clear();
        this._nm?.disconnectObject(this);
        this._nm = null;
        this._settings?.disconnectObject(this);
        if (this._netIndicator) {
            try { this._netIndicator.disconnectObject(this); } catch (_e) {}
            try {
                this._netIndicator.opacity = 255;
                this._netIndicator.set_style(null);
            } catch (_e) {}
            this._netIndicator = null;
        }
        this._wifiIconArea?.destroy();
        this._wifiIconArea = null;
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
            iconName: 'bluetooth-disabled-symbolic', withSwitch: true, withRefresh: true,
        }));
        this._btToggle = toggle;
        if (toggle) {
            this._card.bindToggle(toggle, {
                title: 'Bluetooth',
                icon: t => (t.checked ? 'bluetooth-active-symbolic' : 'bluetooth-disabled-symbolic'),
                detail: t => t.subtitle || (t.checked ? 'Ligado' : 'Desligado'),
            });
        }
        this._card.connect('refresh-clicked', () => this._readDevices());
        this._card.addAction('emblem-system-symbolic', 'Configurações de Bluetooth', () => {
            this.menu.close(false);
            try {
                Gio.AppInfo.create_from_commandline('gnome-control-center bluetooth', null, Gio.AppInfoCreateFlags.NONE)
                    .launch([], null);
            } catch (e) {
                console.error(`[meny] bluetooth prefs: ${e.message}`);
            }
        });
        // Lista própria de dispositivos (BlueZ) em cartões Control Center Glass
        this._buildDevices();
    }

    _buildDevices() {
        this._cancellable = new Gio.Cancellable();
        this._devBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-list',
        });
        this._devScroll = new St.ScrollView({
            style_class: 'sd-cc-scroll meny-thin-scroll',
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            child: this._devBox,
        });
        this.addWidget(this._devScroll);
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
        if (this._destroyed) return;
        Gio.DBus.system.call('org.bluez', '/', 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', null,
            new GLib.VariantType('(a{oa{sa{sv}}})'), Gio.DBusCallFlags.NONE, 3000, this._cancellable, async (c, r) => {
                if (this._destroyed) return;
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
                    const extras = await this._fillFromUpower(list);
                    if (!this._destroyed)
                        this._showDevices(list, extras);
                } catch (_e) {
                    if (!this._destroyed)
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
        if (this._destroyed) return;
        list.sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
        const connCount = list.filter(d => d.connected).length;
        if (this._btToggle?.checked) {
            this._card.setDetail(connCount > 0
                ? `${connCount} conectado${connCount > 1 ? 's' : ''}`
                : 'Nenhum conectado');
        }

        this._devBox.destroy_all_children();
        if (!list.length && !extras.length) {
            this._devBox.add_child(new St.Label({
                text: this._btToggle?.checked ? 'Nenhum dispositivo pareado.' : 'Bluetooth desligado.',
                style_class: 'sd-devports-empty',
            }));
            return;
        }
        for (const d of list) {
            const row = new St.BoxLayout({
                x_expand: true,
                style_class: `sd-cc-row${d.connected ? ' sd-cc-row-active' : ''}`,
            });
            row.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: `${d.icon || 'bluetooth'}-symbolic`,
                    fallback_icon_name: 'bluetooth-active-symbolic',
                    icon_size: 15,
                }),
            }));
            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const name = new St.Label({text: d.name, style_class: 'sd-cc-title'});
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(name);
            col.add_child(new St.Label({
                text: d.connected ? 'Conectado' : 'Pareado',
                style_class: 'sd-cc-sub',
            }));
            row.add_child(col);

            if (d.connected && d.pct !== null) {
                const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
                bat.add_child(batteryPill(d.pct));
                const [r, g, b] = levelColor(d.pct);
                bat.add_child(new St.Label({
                    text: `${d.pct}%`,
                    style_class: 'casa-name',
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`,
                }));
                row.add_child(bat);
            }
            const sw = new PopupMenu.Switch(d.connected);
            const btn = new St.Button({
                style_class: 'meny-card-switch',
                can_focus: true,
                child: sw,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: d.connected ? `Desconectar ${d.name}` : `Conectar ${d.name}`,
            });
            btn.connect('clicked', () => this._connect(d.path, !d.connected));
            row.add_child(btn);
            this._devBox.add_child(row);
        }
        if (extras.length) {
            this._devBox.add_child(new St.Label({text: 'Outros periféricos', style_class: 'agenda-day'}));
            for (const p of extras) {
                const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
                row.add_child(new St.Bin({
                    style_class: 'sd-cc-ico-badge',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({icon_name: p.icon, icon_size: 15}),
                }));
                const lbl = new St.Label({text: p.name, style_class: 'sd-cc-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);
                const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
                bat.add_child(batteryPill(p.pct));
                const [r, g, b] = levelColor(p.pct);
                bat.add_child(new St.Label({
                    text: `${p.pct}%`,
                    style_class: 'casa-name',
                    y_align: Clutter.ActorAlign.CENTER,
                    style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`,
                }));
                row.add_child(bat);
                this._devBox.add_child(row);
            }
        }
    }

    _connect(path, on) {
        Gio.DBus.system.call('org.bluez', path, 'org.bluez.Device1', on ? 'Connect' : 'Disconnect', null, null,
            Gio.DBusCallFlags.NONE, 30000, this._cancellable, (c, r) => {
                try { c.call_finish(r); } catch (e) { console.error(`[meny] bluetooth: ${e.message}`); }
                if (!this._destroyed)
                    this._readDevices();
            });
    }

    destroy() {
        this._destroyed = true;
        try { this._cancellable?.cancel(); } catch (_e) {}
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
        this.connect('button-press-event', (_a, event) => {
            if (event.get_button() === 2) {
                global._shelldeck?.audioDeck?.toggleMicMute?.();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this.setFallbackIcon('audio-volume-high-symbolic');
        this.adoptIndicator(ctx.mover, ctx.qs._volumeOutput);

        this._outputSlider = ctx.qs._volumeOutput?.quickSettingsItems?.[0];
        this._card = this.addWidget(new MenuCard({iconName: 'audio-volume-high-symbolic', title: 'Som'}));

        this._muteBtn = this._card.addAction('audio-volume-muted-symbolic', 'Silenciar / Ativar som', () => {
            this._outputSlider?.emit('icon-clicked');
        });
        this._card.addAction('emblem-system-symbolic', 'Configurações de Som', () => {
            this.menu.close(false);
            try {
                Gio.AppInfo.create_from_commandline('gnome-control-center sound', null, Gio.AppInfoCreateFlags.NONE)
                    .launch([], null);
            } catch (e) {
                console.error(`[meny] som prefs: ${e.message}`);
            }
        });

        // Pílulas rápidas de volume (Mudo · 25% · 50% · 75% · 100%)
        const presets = [[0, 'Mudo'], [0.25, '25%'], [0.5, '50%'], [0.75, '75%'], [1.0, '100%']];
        const presetRow = new St.BoxLayout({style_class: 'sd-cc-pill-row', x_expand: true});
        presetRow.layout_manager.homogeneous = true;
        this._volBtns = [];
        for (const [val, lbl] of presets) {
            const b = new St.Button({
                label: lbl,
                style_class: 'button sd-cc-pill',
                can_focus: true,
                x_expand: true,
            });
            b.connect('clicked', () => {
                const it = this._outputSlider;
                if (!it?.slider) return;
                if (val === 0) {
                    const stream = it._stream;
                    if (stream && !stream.isMuted)
                        stream.change_is_muted(true);
                    else
                        it.slider.value = 0;
                } else {
                    const stream = it._stream;
                    if (stream?.isMuted)
                        stream.change_is_muted(false);
                    it.slider.value = val;
                }
            });
            presetRow.add_child(b);
            this._volBtns.push({val, btn: b});
        }
        this.addWidget(presetRow);

        const syncCard = () => {
            const it = this._outputSlider;
            if (!it)
                return;
            this._card.setIcon(it.gicon ?? it.iconName);
            const pct = Math.round((it.slider?.value ?? 0) * 100);
            const muted = pct === 0 || Boolean(it._stream?.isMuted);
            this._card.setDetail(muted ? 'Silenciado' : `Volume ${pct}%`);
            this._card.setActive(!muted);
            if (muted) {
                this._muteBtn.add_style_class_name('sd-card-ico-btn-warn');
            } else {
                this._muteBtn.remove_style_class_name('sd-card-ico-btn-warn');
            }
            const effVal = muted ? 0 : (it.slider?.value ?? 0);
            let nearest = null;
            let bestDiff = Infinity;
            for (const p of this._volBtns) {
                const d = Math.abs(effVal - p.val);
                if (d < bestDiff) { bestDiff = d; nearest = p; }
            }
            for (const p of this._volBtns) {
                if (p === nearest && bestDiff <= 0.13)
                    p.btn.add_style_class_name('sd-cc-pill-on');
                else
                    p.btn.remove_style_class_name('sd-cc-pill-on');
            }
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

        // Audio Deck: VU Meter ao vivo, privacidade de microfone e mixer por aplicativo
        this._audioDeck = new AudioDeckPanel(ctx.settings, () => Boolean(this.menu?.isOpen));
        this.addWidget(this._audioDeck.actor);

        // roda do mouse muda o volume; clique do meio liga/desliga o mudo
        this.onStageEvent(event => this._onStageEvent(event));
    }

    onOpen() {
        this._audioDeck?.onOpen();
    }

    onClose() {
        this._audioDeck?.onClose();
    }

    destroy() {
        this._audioDeck?.destroy();
        this._audioDeck = null;
        super.destroy();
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

function writePrivateJsonAsync(path, data) {
    try {
        const f = Gio.File.new_for_path(path);
        const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(data)));
        f.replace_contents_bytes_async(
            bytes,
            null,
            false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
            null,
            (file, res) => {
                try { file.replace_contents_finish(res); } catch (_e) {}
            }
        );
    } catch (_e) {}
}

function readJsonAsync(path, cancellable) {
    return new Promise(resolve => {
        try {
            const f = Gio.File.new_for_path(path);
            f.load_contents_async(cancellable, (file, res) => {
                try {
                    const [, bytes] = file.load_contents_finish(res);
                    resolve(JSON.parse(new TextDecoder().decode(bytes)));
                } catch (_e) {
                    resolve(null);
                }
            });
        } catch (_e) {
            resolve(null);
        }
    });
}

function redactOtpText(title, body) {
    const otp = extractOtpCode(title, body);
    if (!otp) return {title, body};
    const re = new RegExp(otp.split('').join('[- ]?'), 'g');
    return {
        title: title.replace(re, '••••••'),
        body: body.replace(re, '••••••'),
    };
}

function fmtNotifTime(unixSec) {
    try {
        const dt = GLib.DateTime.new_from_unix_local(unixSec);
        const now = GLib.DateTime.new_now_local();
        if (!dt || !now) return '';
        if (dt.get_year() === now.get_year() && dt.get_day_of_year() === now.get_day_of_year())
            return dt.format('%H:%M');
        return dt.format('%d/%m %H:%M');
    } catch (_e) {
        return '';
    }
}

/** Sino: não perturbe + lista de notificações + barra compacta de ícones + histórico. */
export const NotificationsApplet = GObject.registerClass(
class NotificationsApplet extends Applet {
    _init(ctx) {
        super._init('notifications', 'Notificações');
        this._ctx = ctx;
        this._activeView = 'list'; // 'list' | 'smart' | 'history'
        this._dnd = ctx.qs._doNotDisturb?.quickSettingsItems?.[0] ?? null;
        this._ioCancellable = new Gio.Cancellable();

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

        const dnd = this._dnd;
        this._card = this.addWidget(new MenuCard({
            iconName: 'preferences-system-notifications-symbolic', withSwitch: true,
        }));
        if (dnd) {
            this._card.bindToggle(dnd, {
                title: 'Não perturbe',
                icon: t => (t.checked ? 'notifications-disabled-symbolic'
                    : 'preferences-system-notifications-symbolic'),
                detail: t => (t.checked ? 'Silenciado' : ''),
            });
        }
        this.adoptItems(ctx.mover, ctx.qs._doNotDisturb?.quickSettingsItems,
            {autoOpen: false, hidePill: true});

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

        // Área principal 1: lista nativa de notificações do GNOME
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

        // Áreas principais 2 e 3: Agrupadas & Soneca + Histórico completo (alternadas pelos ícones)
        this._buildSmartNotifHub();
        // Barra única de ícones no rodapé: [Agrupadas] [Histórico] ... [Limpar?] | [Normal] [Foco] [Reunião]
        this._buildIconToolbar(ctx, dnd);
        this._syncActiveView();
    }

    _makeToolbarIconBtn(iconName, hintLabel, onClick, extraClass = '') {
        const btn = new St.Button({
            style_class: `button sd-notif-ico-btn${extraClass ? ` ${extraClass}` : ''}`,
            can_focus: true,
            accessible_name: hintLabel,
            child: new St.Icon({icon_name: iconName, icon_size: 15}),
        });
        btn.connect('clicked', onClick);
        btn.connect('enter-event', () => {
            if (this._toolbarHint) this._toolbarHint.text = hintLabel;
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            if (this._toolbarHint && this._toolbarHint.text === hintLabel)
                this._toolbarHint.text = '';
            return Clutter.EVENT_PROPAGATE;
        });
        return btn;
    }

    // Barra compacta de ícones: Agrupadas & Soneca, Histórico, Limpar (condicional) e Perfis à direita do Limpar
    _buildIconToolbar(ctx, dnd) {
        const bar = new St.BoxLayout({style_class: 'sd-notif-toolbar', x_expand: true});

        this._smartBtn = this._makeToolbarIconBtn(
            'alarm-symbolic',
            'Agrupadas e Soneca',
            () => this._toggleView('smart')
        );
        this._historyBtn = this._makeToolbarIconBtn(
            'document-open-recent-symbolic',
            'Histórico',
            () => this._toggleView('history')
        );
        bar.add_child(this._smartBtn);
        bar.add_child(this._historyBtn);

        this._toolbarHint = new St.Label({
            text: '',
            style_class: 'sd-notif-toolbar-hint',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._toolbarHint.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        bar.add_child(this._toolbarHint);

        // Botão Limpar em formato de ícone (visível somente quando houver notificações)
        this._clearIconBtn = this._makeToolbarIconBtn(
            'edit-clear-all-symbolic',
            'Limpar',
            () => this._onClearClicked(),
            'sd-notif-clear-btn'
        );
        this._clearIconBtn.visible = false;
        bar.add_child(this._clearIconBtn);

        bar.add_child(new St.Widget({
            style_class: 'sd-notif-sep',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        // Perfis Normal / Foco / Reunião como ícones ao lado direito do Limpar
        const profiles = [
            ['normal', 'Normal', 'user-available-symbolic'],
            ['foco', 'Foco', 'weather-clear-night-symbolic'],
            ['reuniao', 'Reunião', 'camera-web-symbolic'],
        ];
        this._profileButtons = new Map();
        const current = ctx.settings.get_string('profile');
        for (const [id, label, icon] of profiles) {
            const btn = this._makeToolbarIconBtn(
                icon,
                label,
                () => this._applyProfile(ctx, dnd, id),
                'sd-notif-prof-btn'
            );
            if (id === current)
                btn.add_style_pseudo_class('checked');
            bar.add_child(btn);
            this._profileButtons.set(id, btn);
        }

        this._toolbar = bar;
        this._content.add_child(bar);
        this._syncClearVisibility();
    }

    _toggleView(view) {
        this._activeView = this._activeView === view ? 'list' : view;
        this._syncActiveView();
    }

    _syncActiveView() {
        const v = this._activeView;
        if (this._listBox)
            this._listBox.visible = v === 'list';
        if (this._smartWrap)
            this._smartWrap.visible = v === 'smart';
        if (this._historyWrap)
            this._historyWrap.visible = v === 'history';

        if (this._smartBtn) {
            if (v === 'smart') this._smartBtn.add_style_pseudo_class('checked');
            else this._smartBtn.remove_style_pseudo_class('checked');
        }
        if (this._historyBtn) {
            if (v === 'history') this._historyBtn.add_style_pseudo_class('checked');
            else this._historyBtn.remove_style_pseudo_class('checked');
        }

        if (v === 'smart') this._renderSmartNotifs();
        if (v === 'history') this._renderHistory();
        this._syncClearVisibility();
    }

    _syncClearVisibility() {
        if (!this._clearIconBtn || this._smartDestroyed) return;
        if (this._activeView === 'history') {
            this._clearIconBtn.visible = this._history.length > 0;
        } else if (this._activeView === 'smart') {
            this._clearIconBtn.visible = this._notifGroups.size > 0;
        } else if (this._activeView === 'list') {
            const hasActive = Boolean(this._listTuned && !this._listTuned.placeholder.visible);
            this._clearIconBtn.visible = hasActive;
        } else {
            this._clearIconBtn.visible = false;
        }
    }

    _showUndoClearBar(snapshot) {
        if (this._undoClearTimerId) {
            GLib.source_remove(this._undoClearTimerId);
            this._undoClearTimerId = 0;
        }
        this._undoClearSnapshot = snapshot;
        if (this._undoClearBar) {
            this._undoClearLbl.text = snapshot.kind === 'history'
                ? `Histórico limpo (${snapshot.items.length})`
                : `Grupos limpos (${snapshot.groups.size})`;
            this._undoClearBar.visible = true;
        }
        this._undoClearTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
            this._undoClearTimerId = 0;
            this._undoClearSnapshot = null;
            if (this._undoClearBar)
                this._undoClearBar.visible = false;
            return GLib.SOURCE_REMOVE;
        });
    }

    _undoLastClear() {
        const snap = this._undoClearSnapshot;
        if (!snap || this._smartDestroyed)
            return;
        if (this._undoClearTimerId) {
            GLib.source_remove(this._undoClearTimerId);
            this._undoClearTimerId = 0;
        }
        this._undoClearSnapshot = null;
        if (this._undoClearBar)
            this._undoClearBar.visible = false;

        if (snap.kind === 'history') {
            this._historyCleared = false;
            // Mescla o snapshot com eventuais notificações chegadas durante os 5s
            const seen = new Set(this._history.map(x => `${x.app}|${x.title}|${x.body}|${x.ts}`));
            for (const it of snap.items) {
                const k = `${it.app}|${it.title}|${it.body}|${it.ts}`;
                if (!seen.has(k)) {
                    seen.add(k);
                    this._history.push(it);
                }
            }
            this._history.sort((a, b) => b.ts - a.ts);
            if (this._history.length > 150)
                this._history.length = 150;
            this._scheduleSaveHistory(true);
            this._renderHistory();
        } else if (snap.kind === 'smart') {
            for (const [k, v] of snap.groups.entries()) {
                if (!this._notifGroups.has(k))
                    this._notifGroups.set(k, v);
            }
            this._renderSmartNotifs();
        }
        this._syncClearVisibility();
    }

    _onClearClicked() {
        if (this._smartDestroyed) return;
        if (this._activeView === 'history') {
            if (this._history.length > 0)
                this._showUndoClearBar({kind: 'history', items: [...this._history]});
            this._historyCleared = true;
            this._history = [];
            this._scheduleSaveHistory(true);
            this._renderHistory();
            this._syncClearVisibility();
            return;
        }
        if (this._activeView === 'smart') {
            if (this._notifGroups.size > 0)
                this._showUndoClearBar({kind: 'smart', groups: new Map(this._notifGroups)});
            this._notifGroups.clear();
            this._renderSmartNotifs();
            this._syncClearVisibility();
            return;
        }
        if (this._activeView === 'list' && this._listTuned) {
            try {
                if (this._listTuned.clear)
                    this._listTuned.clear.emit('clicked', 1);
                if (!this._listTuned.placeholder.visible)
                    this._listTuned.list?._notificationSection?.clear?.();
            } catch (_e) {
                try { this._listTuned.list?._notificationSection?.clear?.(); } catch (_e2) {}
            }
            this._syncClearVisibility();
        }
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

    // ── Notificações Inteligentes: Agrupamento por App + Soneca + Histórico ──
    _snoozeFilePath() {
        return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'shelldeck-notif-snooze.json']);
    }

    _historyFilePath() {
        return GLib.build_filenamev([GLib.get_user_runtime_dir(), 'shelldeck-notif-history.json']);
    }

    _saveSnoozes() {
        const data = this._snoozed.map(({id, app, title, body, wakeAtSec}) => ({id, app, title, body, wakeAtSec}));
        writePrivateJsonAsync(this._snoozeFilePath(), data);
    }

    _scheduleSaveHistory(immediate = false) {
        if (this._histSaveTimerId) {
            GLib.source_remove(this._histSaveTimerId);
            this._histSaveTimerId = 0;
        }
        if (immediate) {
            const data = this._history.slice(0, 150).map(({id, app, title, body, ts}) => ({id, app, title, body, ts}));
            writePrivateJsonAsync(this._historyFilePath(), data);
            return;
        }
        this._histSaveTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 300, () => {
            this._histSaveTimerId = 0;
            if (this._smartDestroyed) return GLib.SOURCE_REMOVE;
            const data = this._history.slice(0, 150).map(({id, app, title, body, ts}) => ({id, app, title, body, ts}));
            writePrivateJsonAsync(this._historyFilePath(), data);
            return GLib.SOURCE_REMOVE;
        });
    }

    async _loadPersistedAsync() {
        const [snoozes, hist] = await Promise.all([
            readJsonAsync(this._snoozeFilePath(), this._ioCancellable),
            readJsonAsync(this._historyFilePath(), this._ioCancellable),
        ]);
        if (this._smartDestroyed) return;

        if (Array.isArray(snoozes)) {
            for (const s of snoozes) {
                if (!s || typeof s.title !== 'string' || !Number.isFinite(s.wakeAtSec)) continue;
                const id = this._snoozeSeq++;
                this._snoozed.push({
                    id,
                    app: String(s.app || 'Sistema').slice(0, 64),
                    title: s.title.slice(0, 120),
                    body: String(s.body || '').slice(0, 280),
                    wakeAtSec: s.wakeAtSec,
                });
            }
        }
        if (Array.isArray(hist) && !this._historyCleared) {
            const loaded = [];
            for (const h of hist.slice(0, 150)) {
                if (!h || typeof h.title !== 'string' || !Number.isFinite(h.ts)) continue;
                loaded.push({
                    id: this._histSeq++,
                    app: String(h.app || 'Sistema').slice(0, 64),
                    title: h.title.slice(0, 120),
                    body: String(h.body || '').slice(0, 280),
                    ts: h.ts,
                });
            }
            if (loaded.length) {
                // Mescla com eventuais notificações capturadas antes do load terminar, sem duplicar
                const seen = new Set(this._history.map(x => `${x.app}|${x.title}|${x.body}|${Math.floor(x.ts / 10)}`));
                for (const item of loaded) {
                    const k = `${item.app}|${item.title}|${item.body}|${Math.floor(item.ts / 10)}`;
                    if (!seen.has(k)) {
                        seen.add(k);
                        this._history.push(item);
                    }
                }
                this._history.sort((a, b) => b.ts - a.ts);
                if (this._history.length > 150) this._history.length = 150;
            }
        }
        this._renderSmartNotifs();
        this._renderHistory();
        this._syncClearVisibility();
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
        this._notifGroups = new Map(); // app -> {app, count, category, lastTitle, lastBody, lastTs, notifRef, expanded, threads: Map}
        this._snoozed = [];            // {id, app, title, body, wakeAtSec}
        this._history = [];            // {id, app, title, body, ts, category, sender}
        this._recentDedup = new Map(); // key -> tsMs
        this._trackedSources = new Set();
        this._snoozeSeq = 1;
        this._histSeq = 1;
        this._histSaveTimerId = 0;
        this._undoClearTimerId = 0;
        this._undoClearSnapshot = null;
        this._historyCleared = false;
        this._smartCategory = 'all';
        this._historyCategory = 'all';
        this._historyQuery = '';

        this._loadPersistedAsync().catch(() => {});

        // Verifica por relógio real a cada 15s (sobrevive a suspensão e rebuild sem deriva de monotonic clock)
        this._snoozeTickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 15, () => {
            if (this._smartDestroyed) {
                this._snoozeTickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._checkDueSnoozes();
            return GLib.SOURCE_CONTINUE;
        });

        const buildCatBar = (getActive, onPick) => {
            const bar = new St.BoxLayout({style_class: 'sd-notif-cat-bar', x_expand: true});
            const btns = new Map();
            const sync = () => {
                const cur = getActive();
                for (const [id, b] of btns.entries()) {
                    if (id === cur) b.add_style_pseudo_class('checked');
                    else b.remove_style_pseudo_class('checked');
                }
            };
            for (const [id, label] of NOTIF_CATEGORIES) {
                const b = new St.Button({
                    label,
                    style_class: 'button sd-notif-cat-pill',
                    can_focus: true,
                    x_expand: true,
                });
                b.connect('clicked', () => {
                    onPick(id);
                    sync();
                });
                bar.add_child(b);
                btns.set(id, b);
            }
            sync();
            return bar;
        };

        // Barra temporária "Desfazer limpar" (5s)
        this._undoClearBar = new St.BoxLayout({
            style_class: 'sd-notif-undo-bar',
            x_expand: true,
            visible: false,
        });
        this._undoClearLbl = new St.Label({
            text: 'Limpo',
            style_class: 'sd-devports-sub',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const undoBtn = new St.Button({
            label: 'Desfazer',
            style_class: 'button sd-snooze-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        undoBtn.connect('clicked', () => this._undoLastClear());
        this._undoClearBar.add_child(this._undoClearLbl);
        this._undoClearBar.add_child(undoBtn);
        this._content.add_child(this._undoClearBar);

        // Painel 1: Agrupadas & Soneca (dentro de ScrollView -> BoxLayout)
        this._smartWrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-notif-panel',
            visible: false,
        });
        this._smartHdrLbl = new St.Label({text: 'Agrupadas & Soneca', style_class: 'sd-notif-panel-hdr'});
        this._smartWrap.add_child(this._smartHdrLbl);
        this._smartWrap.add_child(buildCatBar(
            () => this._smartCategory,
            cat => { this._smartCategory = cat; this._renderSmartNotifs(); }
        ));
        this._smartBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-smart-notif-box',
        });
        this._smartWrap.add_child(new St.ScrollView({
            style_class: 'sd-notif-panel-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._smartBox,
        }));
        this._content.add_child(this._smartWrap);

        // Painel 2: Histórico completo de notificações recebidas (com busca e filtros)
        this._historyWrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-notif-panel',
            visible: false,
        });
        this._historyHdrLbl = new St.Label({text: 'Histórico de notificações', style_class: 'sd-notif-panel-hdr'});
        this._historyWrap.add_child(this._historyHdrLbl);
        this._historyWrap.add_child(buildCatBar(
            () => this._historyCategory,
            cat => { this._historyCategory = cat; this._renderHistory(); }
        ));
        this._historySearch = new St.Entry({
            hint_text: 'Buscar no histórico…',
            style_class: 'sd-notif-search-entry',
            can_focus: true,
            x_expand: true,
        });
        this._historySearch.clutter_text.connect('text-changed', () => {
            this._historyQuery = (this._historySearch.text || '').trim().toLowerCase();
            this._renderHistory();
        });
        this._historyWrap.add_child(this._historySearch);
        this._historyBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-smart-notif-box',
        });
        this._historyWrap.add_child(new St.ScrollView({
            style_class: 'sd-notif-panel-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._historyBox,
        }));
        this._content.add_child(this._historyWrap);

        const trackSource = src => {
            if (!src || this._trackedSources.has(src)) return;
            this._trackedSources.add(src);
            src.connectObject(
                'notification-added', (_s, notif) => this._recordNotification(src, notif, false),
                'destroy', () => this._trackedSources.delete(src),
                this
            );
            for (const n of src.notifications ?? [])
                this._recordNotification(src, n, true);
        };

        try {
            for (const src of Main.messageTray.getSources?.() ?? [])
                trackSource(src);
            Main.messageTray.connectObject('source-added', (_t, src) => trackSource(src), this);
        } catch (_e) {}

        this._renderSmartNotifs();
        this._renderHistory();
    }

    _recordNotification(src, notif, isInitialScan = false) {
        if (this._smartDestroyed || !notif) return;
        const app = (src?.title || 'Sistema').trim().slice(0, 64);
        const rawTitle = (notif.title || app).trim().slice(0, 120);
        const rawBody = (notif.body || '').trim().slice(0, 280);
        if (!rawTitle && !rawBody) return;
        if (rawTitle.startsWith('⏰ Soneca:') || rawTitle === 'Notificação adiada') return;

        // Redige códigos 2FA/OTP antes de guardar em memória ou no histórico em disco
        const {title, body} = redactOtpText(rawTitle, rawBody);

        const nowMs = Date.now();
        const dedupKey = `${app}|${title}|${body}`;
        const prevMs = this._recentDedup.get(dedupKey) ?? 0;
        if (nowMs - prevMs < 3000) return;
        this._recentDedup.set(dedupKey, nowMs);
        while (this._recentDedup.size > 50) {
            const first = this._recentDedup.keys().next().value;
            if (first === undefined) break;
            this._recentDedup.delete(first);
        }

        const nowSec = Math.floor(nowMs / 1000);
        const category = classifyNotification(app, title, body);
        const sender = extractConversationSender(app, title, body);

        let group = this._notifGroups.get(app);
        if (!group) {
            group = {
                app,
                count: 0,
                category,
                lastTitle: title,
                lastBody: body,
                lastTs: nowSec,
                notifRef: notif,
                expanded: false,
                threads: new Map(),
            };
            this._notifGroups.set(app, group);
            if (this._notifGroups.size > 20) {
                const oldestKey = this._notifGroups.keys().next().value;
                this._notifGroups.delete(oldestKey);
            }
        }
        group.count += 1;
        if (category === 'important')
            group.category = 'important';
        group.lastTitle = title;
        group.lastBody = body;
        group.lastTs = nowSec;
        group.notifRef = notif;

        let thread = group.threads.get(sender);
        if (!thread) {
            thread = {sender, count: 0, category, lastTs: nowSec, messages: []};
            group.threads.set(sender, thread);
            if (group.threads.size > 12) {
                const oldestT = group.threads.keys().next().value;
                group.threads.delete(oldestT);
            }
        }
        thread.count += 1;
        if (category === 'important')
            thread.category = 'important';
        thread.lastTs = nowSec;
        thread.messages.unshift({title, body, ts: nowSec});
        if (thread.messages.length > 5)
            thread.messages.length = 5;

        // Registra no histórico cronológico (sem duplicar notificações já salvas no scan inicial)
        const dupRecent = isInitialScan && this._history.slice(0, 20).some(
            h => h.app === app && h.title === title && h.body === body
        );
        if (!dupRecent) {
            this._history.unshift({
                id: this._histSeq++,
                app,
                title,
                body,
                ts: nowSec,
                category,
                sender,
            });
            if (this._history.length > 150)
                this._history.length = 150;
            this._scheduleSaveHistory();
        }

        if (this._activeView === 'smart') this._renderSmartNotifs();
        if (this._activeView === 'history') this._renderHistory();
        this._syncClearVisibility();
    }

    _snoozeEntry({app, title, body, notifRef = null}, minutes, removeGroup = false) {
        if (this._smartDestroyed) return;
        try { notifRef?.destroy?.(); } catch (_e) {}
        if (removeGroup && app)
            this._notifGroups.delete(app);

        const id = this._snoozeSeq++;
        const wakeAtSec = Math.floor(Date.now() / 1000) + minutes * 60;
        this._snoozed.push({id, app: app || 'Sistema', title: title || app || 'Notificação', body: body || '', wakeAtSec});
        this._saveSnoozes();
        Main.notify('Notificação adiada', `${title || app} voltará em ${formatSnoozeDuration(minutes)}.`);
        this._renderSmartNotifs();
    }

    _snoozeGroup(group, minutes) {
        if (!group) return;
        this._snoozeEntry({
            app: group.app,
            title: group.lastTitle || group.app,
            body: group.lastBody || '',
            notifRef: group.notifRef,
        }, minutes, true);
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
        if (this._smartHdrLbl)
            this._smartHdrLbl.text = parts.length ? `Agrupadas & Soneca · ${parts.join(' · ')}` : 'Agrupadas & Soneca';

        if (this._smartBtn) {
            if (sCount > 0) this._smartBtn.add_style_class_name('sd-notif-ico-alert');
            else this._smartBtn.remove_style_class_name('sd-notif-ico-alert');
        }

        this._smartBox.destroy_all_children();
        const now = Math.floor(Date.now() / 1000);

        if (sCount > 0) {
            this._smartBox.add_child(new St.Label({text: 'Em soneca', style_class: 'agenda-day'}));
            for (const item of this._snoozed) {
                const remMin = Math.max(1, Math.ceil((item.wakeAtSec - now) / 60));
                const row = new St.BoxLayout({style_class: 'sd-devports-row', x_expand: true});
                const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                const tLbl = new St.Label({text: item.title, style_class: 'sd-devports-proc'});
                tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                info.add_child(tLbl);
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

        const allGroups = [...this._notifGroups.values()].sort((a, b) => b.lastTs - a.lastTs);
        const groups = this._smartCategory === 'all'
            ? allGroups
            : allGroups.filter(g => g.category === this._smartCategory);

        if (groups.length > 0) {
            this._smartBox.add_child(new St.Label({text: 'Agrupadas por app e conversa', style_class: 'agenda-day'}));
            for (const g of groups.slice(0, 12)) {
                const card = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                const row = new St.BoxLayout({style_class: 'sd-devports-row', x_expand: true});

                const threads = [...(g.threads?.values?.() ?? [])].sort((a, b) => b.lastTs - a.lastTs);
                const canExpand = threads.length > 1 || g.count > 1;

                if (canExpand) {
                    const expBtn = new St.Button({
                        label: g.expanded ? '▾' : '▸',
                        style_class: 'button sd-dl-act',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    expBtn.connect('clicked', () => {
                        g.expanded = !g.expanded;
                        this._renderSmartNotifs();
                    });
                    row.add_child(expBtn);
                }

                const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                let hdr = g.app;
                if (threads.length === 1 && g.count > 1)
                    hdr = `${g.app} · ${formatConversationSummary(g.count, threads[0].sender, g.category)}`;
                else if (threads.length > 1)
                    hdr = `${g.app} · ${g.count} em ${threads.length} conversas`;
                const hdrLbl = new St.Label({text: hdr, style_class: 'sd-devports-proc'});
                hdrLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                info.add_child(hdrLbl);

                const subLbl = new St.Label({
                    text: (g.lastBody || g.lastTitle).slice(0, 80),
                    style_class: 'sd-devports-sub',
                });
                subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                info.add_child(subLbl);
                row.add_child(info);

                for (const [lbl, mins] of [['15m', 15], ['1h', 60], ['9h', minutesUntilTomorrow9am()]]) {
                    const sb = new St.Button({
                        label: lbl,
                        style_class: 'button sd-snooze-btn',
                        can_focus: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    sb.connect('clicked', () => this._snoozeGroup(g, mins));
                    row.add_child(sb);
                }
                card.add_child(row);

                // Subgrupos por conversa/remetente quando expandido
                if (g.expanded && threads.length > 0) {
                    const subWrap = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        style_class: 'sd-notif-thread-list',
                        x_expand: true,
                    });
                    for (const th of threads.slice(0, 6)) {
                        const thRow = new St.BoxLayout({style_class: 'sd-notif-thread-row', x_expand: true});
                        const thCol = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                        const thTitle = new St.Label({
                            text: formatConversationSummary(th.count, th.sender, th.category),
                            style_class: 'sd-notif-hist-app',
                        });
                        thTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                        thCol.add_child(thTitle);
                        for (const msg of th.messages.slice(0, 2)) {
                            const mLbl = new St.Label({
                                text: (msg.body || msg.title).slice(0, 72),
                                style_class: 'sd-devports-sub',
                            });
                            mLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                            thCol.add_child(mLbl);
                        }
                        thRow.add_child(thCol);
                        const thSnooze = new St.Button({
                            label: '15m',
                            style_class: 'button sd-snooze-btn',
                            can_focus: true,
                            y_align: Clutter.ActorAlign.CENTER,
                        });
                        thSnooze.connect('clicked', () => {
                            const latest = th.messages[0];
                            g.threads?.delete(th.sender);
                            g.count = Math.max(0, g.count - th.count);
                            if (!g.threads?.size || g.count === 0)
                                this._notifGroups.delete(g.app);
                            this._snoozeEntry({
                                app: g.app,
                                title: th.sender || g.app,
                                body: latest?.body || latest?.title || '',
                            }, 15, false);
                            this._syncClearVisibility();
                        });
                        thRow.add_child(thSnooze);
                        subWrap.add_child(thRow);
                    }
                    card.add_child(subWrap);
                }

                this._smartBox.add_child(card);
            }
        } else if (sCount === 0) {
            this._smartBox.add_child(new St.Label({
                text: this._smartCategory === 'all'
                    ? 'Nenhuma notificação recente para agrupar ou adiar.'
                    : 'Nenhuma notificação nesta categoria.',
                style_class: 'sd-devports-empty',
            }));
        }
    }

    _renderHistory() {
        if (!this._historyBox || this._smartDestroyed) return;
        const total = this._history.length;
        const q = this._historyQuery || '';
        const filtered = this._history.filter(item => {
            const cat = item.category || classifyNotification(item.app, item.title, item.body);
            if (this._historyCategory !== 'all' && cat !== this._historyCategory)
                return false;
            if (q) {
                const hay = `${item.app} ${item.title} ${item.body}`.toLowerCase();
                if (!hay.includes(q))
                    return false;
            }
            return true;
        });

        if (this._historyHdrLbl) {
            this._historyHdrLbl.text = total > 0
                ? (filtered.length !== total ? `Histórico (${filtered.length} de ${total})` : `Histórico (${total})`)
                : 'Histórico de notificações';
        }

        this._historyBox.destroy_all_children();
        if (!filtered.length) {
            this._historyBox.add_child(new St.Label({
                text: total > 0 ? 'Nenhuma notificação corresponde ao filtro.' : 'Nenhuma notificação recebida ainda.',
                style_class: 'sd-devports-empty',
            }));
            return;
        }

        for (const item of filtered.slice(0, 80)) {
            const row = new St.BoxLayout({style_class: 'sd-devports-row sd-notif-hist-row', x_expand: true});
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});

            const metaRow = new St.BoxLayout({x_expand: true, style_class: 'sd-notif-hist-meta'});
            const appLbl = new St.Label({text: item.app, style_class: 'sd-notif-hist-app', x_expand: true});
            appLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            metaRow.add_child(appLbl);
            metaRow.add_child(new St.Label({text: fmtNotifTime(item.ts), style_class: 'sd-notif-hist-time'}));
            col.add_child(metaRow);

            const tLbl = new St.Label({text: item.title, style_class: 'sd-devports-proc'});
            tLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            col.add_child(tLbl);

            if (item.body && item.body !== item.title) {
                const bLbl = new St.Label({
                    text: item.body,
                    style_class: 'sd-devports-sub',
                    x_expand: true,
                    style: 'max-height: 3.2em;',
                });
                bLbl.clutter_text.line_wrap = true;
                bLbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                bLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                col.add_child(bLbl);
            }
            row.add_child(col);

            const snoozeBtn = new St.Button({
                style_class: 'button sd-dl-act',
                can_focus: true,
                y_align: Clutter.ActorAlign.START,
                accessible_name: 'Adiar 15 min',
                child: new St.Icon({icon_name: 'alarm-symbolic', icon_size: 12}),
            });
            snoozeBtn.connect('clicked', () => this._snoozeEntry(item, 15, false));

            const rmBtn = new St.Button({
                style_class: 'button sd-dl-act',
                can_focus: true,
                y_align: Clutter.ActorAlign.START,
                accessible_name: 'Remover do histórico',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 12}),
            });
            rmBtn.connect('clicked', () => {
                this._history = this._history.filter(x => x.id !== item.id);
                this._scheduleSaveHistory(true);
                this._renderHistory();
                this._syncClearVisibility();
            });
            row.add_child(snoozeBtn);
            row.add_child(rmBtn);
            this._historyBox.add_child(row);
        }
    }

    onOpen() {
        if (this._toolbarHint) this._toolbarHint.text = '';
        this._checkDueSnoozes();
        if (this._activeView === 'smart') this._renderSmartNotifs();
        if (this._activeView === 'history') this._renderHistory();
        this._syncClearVisibility();
    }

    setLocked(locked) {
        if (locked) {
            this._activeView = 'list';
            try { this.menu?.close?.(false); } catch (_e) {}
            this._syncActiveView();
        }
    }

    // Ajustes na lista de notificações do GNOME (só enquanto está no sino):
    // oculta o botão "Limpar" nativo (substituído pelo ícone na barra unificada),
    // centraliza o aviso vazio e ativa barra de rolagem só quando precisa.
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

            // Oculta o botão "Limpar" textual nativo; nosso ícone no rodapé assume com sincronia
            clear.visible = false;
            clear.connectObject('notify::visible', () => {
                if (this._listTuned && clear.visible)
                    clear.visible = false;
            }, this);

            placeholder.connectObject('notify::visible', () => this._syncClearVisibility(), this);
            this._syncClearVisibility();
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
            t.clear?.disconnectObject?.(this);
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
        if (this._histSaveTimerId) {
            GLib.source_remove(this._histSaveTimerId);
            this._histSaveTimerId = 0;
            this._scheduleSaveHistory(true);
        }
        this._smartDestroyed = true;
        try { this._ioCancellable?.cancel(); } catch (_e) {}
        if (this._snoozeTickId) {
            GLib.source_remove(this._snoozeTickId);
            this._snoozeTickId = 0;
        }
        if (this._undoClearTimerId) {
            GLib.source_remove(this._undoClearTimerId);
            this._undoClearTimerId = 0;
        }
        this._undoClearSnapshot = null;
        this._snoozed = [];
        this._history = [];
        this._recentDedup?.clear();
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

const UP_PERIPH_TYPES = {
    3: ['Nobreak (UPS)', 'uninterruptible-power-supply-symbolic'],
    5: ['Mouse', 'input-mouse-symbolic'],
    6: ['Teclado', 'input-keyboard-symbolic'],
    7: ['Monitor', 'video-display-symbolic'],
    17: ['Fone de ouvido', 'audio-headphones-symbolic'],
    18: ['Headset', 'audio-headset-symbolic'],
    19: ['Caixa de som', 'audio-speakers-symbolic'],
    20: ['Mesa digitalizadora', 'input-tablet-symbolic'],
    21: ['Celular', 'phone-symbolic'],
    22: ['Controle', 'input-gaming-symbolic'],
    23: ['Caneta', 'input-tablet-symbolic'],
    24: ['Touchpad', 'input-touchpad-symbolic'],
    25: ['Mouse', 'input-mouse-symbolic'],
    26: ['Dispositivo Bluetooth', 'bluetooth-active-symbolic'],
};

async function readUpowerPeripherals() {
    const call = (path, iface, method, args, type) => new Promise((resolve, reject) =>
        Gio.DBus.system.call('org.freedesktop.UPower', path, iface, method, args, type,
            Gio.DBusCallFlags.NONE, 3000, null, (c, r) => {
                try { resolve(c.call_finish(r)); } catch (e) { reject(e); }
            }));
    const list = [];
    try {
        const [paths] = (await call('/org/freedesktop/UPower', 'org.freedesktop.UPower', 'EnumerateDevices',
            null, new GLib.VariantType('(ao)'))).deepUnpack();
        for (const p of paths) {
            if (p.includes('DisplayDevice') || p.includes('line_power'))
                continue;
            const [all] = (await call(p, 'org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']), new GLib.VariantType('(a{sv})'))).deepUnpack();
            const type = all.Type?.deepUnpack() ?? 0;
            const powerSupply = all.PowerSupply?.deepUnpack() ?? false;
            // Ignora fonte AC (1) e bateria principal do computador (2 / PowerSupply)
            if (type === 1 || type === 2 || (powerSupply && type !== 3))
                continue;
            const present = all.IsPresent?.deepUnpack() ?? true;
            const pct = Math.round(all.Percentage?.deepUnpack() ?? -1);
            if (!present || pct < 0)
                continue;
            const [fallbackName, typeIcon] = UP_PERIPH_TYPES[type] ?? ['Periférico', 'battery-good-symbolic'];
            const model = (all.Model?.deepUnpack() ?? '').trim();
            const state = all.State?.deepUnpack() ?? 0;
            list.push({
                name: model || fallbackName,
                kind: fallbackName,
                icon: typeIcon || all.IconName?.deepUnpack() || 'battery-good-symbolic',
                pct,
                state,
            });
        }
    } catch (_e) { /* UPower indisponível */ }

    // Inclui Galaxy Buds conectados via GalaxyHub caso não estejam duplicados no UPower
    try {
        const buds = global._shelldeck?.galaxy?.state?.buds;
        if (buds?.connected && Number.isFinite(buds.battery) && buds.battery >= 0) {
            const bName = buds.name || 'Fones Buds';
            const exists = list.some(d => d.name.toLowerCase().includes('buds'));
            if (!exists) {
                list.push({
                    name: bName,
                    kind: 'Fone de ouvido',
                    icon: 'audio-headphones-symbolic',
                    pct: Math.round(buds.battery),
                    state: UP.DISCHARGING,
                });
            }
        }
    } catch (_e) {}

    // Ordena do menor percentual para o maior (mais crítico primeiro)
    list.sort((a, b) => a.pct - b.pct || a.name.localeCompare(b.name));
    return list;
}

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
                    this._onState?.(false, 0, 0, 'battery-good-symbolic');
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
            this.setIcon('battery-good-symbolic');
            this.setTitle('Baterias dos periféricos');
            this.setDetail('Verificando dispositivos…');
            this._onState?.(false, 0, 0, 'battery-good-symbolic');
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
        this.setActive(state === UP.CHARGING || state === UP.FULL);

        let detail;
        switch (state) {
        case UP.CHARGING:
            detail = toFull > 0 ? `${formatDuration(toFull)} p/ 100%` : 'Carregando';
            break;
        case UP.DISCHARGING:
            detail = toEmpty > 0 ? `${formatDuration(toEmpty)}` : 'Na bateria';
            break;
        case UP.FULL:
            detail = 'Completa';
            break;
        case UP.PENDING_CHARGE:
            detail = 'Limite ativo';
            break;
        case UP.EMPTY:
            detail = 'Esgotada';
            break;
        default:
            detail = 'Tomada';
        }
        if (rate > 0.1)
            detail += ` · ${rate.toFixed(1)} W`;
        this.setDetail(detail);
        this._onState?.(true, pct, state, icon);
    }
});

/** Bateria (do notebook ou dos periféricos em desktop), modo de energia e tela/teclado. */
export const PowerApplet = GObject.registerClass(
class PowerApplet extends Applet {
    _init(ctx) {
        super._init('power', 'Energia');
        this.setFallbackIcon('battery-good-symbolic');
        this.adoptIndicator(ctx.mover, ctx.qs._system);

        this._hasSystemBattery = false;
        this._peripherals = [];
        this._destroyed = false;

        // Mantém o indicador nativo do GNOME oculto (em desktop ele mostra o ícone de desligar duplicado)
        this._nativeSysInd = ctx.qs._system;
        const hideNativeSys = () => {
            if (!this._batPill?.visible)
                return;
            for (const c of this._iconBox.get_children()) {
                if (c !== this._batPill && c.visible)
                    c.visible = false;
            }
        };
        this._hideNativeSys = hideNativeSys;
        ctx.qs._system?.connectObject('notify::visible', hideNativeSys, this);

        // Pílula estilizada na barra: bateria principal no notebook OU bateria dos periféricos no desktop
        this._batPill = new St.BoxLayout({style_class: 'sd-bar-pill sd-bat-pill', visible: true});
        this._batIcon = new St.Icon({icon_name: 'battery-good-symbolic', icon_size: 15, style_class: 'sd-bar-icon'});
        this._batLbl = new St.Label({text: '', y_align: Clutter.ActorAlign.CENTER, style_class: 'sd-bar-lbl', visible: false});
        this._batPill.add_child(this._batIcon);
        this._batPill.add_child(this._batLbl);
        this._iconBox.add_child(this._batPill);
        hideNativeSys();

        this._batCard = new BatteryCard((hasBattery, pct, state, iconName) => {
            this._hasSystemBattery = hasBattery;
            if (!this._batPill)
                return;
            if (hasBattery) {
                this._applyPillState(iconName || 'battery-good-symbolic', `${pct}%`, pct, state);
            } else {
                this._syncPeripheralUi();
            }
        });
        this._batCard.addAction('emblem-system-symbolic', 'Configurações de Energia', () => {
            this.menu.close(false);
            try {
                Gio.AppInfo.create_from_commandline('gnome-control-center power', null, Gio.AppInfoCreateFlags.NONE)
                    .launch([], null);
            } catch (e) {
                console.error(`[meny] configurações de Energia: ${e.message}`);
            }
        });
        this.addWidget(this._batCard);

        // Lista de baterias dos periféricos (teclado, mouse, fones, controle, etc.)
        this._periphBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-box',
            visible: false,
        });
        this.addWidget(this._periphBox);

        // Escuta conexão/desconexão de periféricos no UPower em tempo real
        this._upowerSigIds = [];
        for (const sig of ['DeviceAdded', 'DeviceRemoved']) {
            try {
                const id = Gio.DBus.system.signal_subscribe(
                    'org.freedesktop.UPower', 'org.freedesktop.UPower', sig,
                    '/org/freedesktop/UPower', null, Gio.DBusSignalFlags.NONE,
                    () => this._refreshPeripherals());
                this._upowerSigIds.push(id);
            } catch (_e) {}
        }
        this._periphTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
            if (this._destroyed) {
                this._periphTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            if (!Main.sessionMode.isLocked)
                this._refreshPeripherals();
            return GLib.SOURCE_CONTINUE;
        });
        this._refreshPeripherals();

        // modo de energia: trilho segmentado direto (1 clique)
        this._profile = new PowerProfileRow(this._content, (t, p) => this._batCard._setHoverHint(t, p));
        // brilho: só o controle deslizante (sem o cartão "Brilho / Tela embutida" que o GNOME abre embaixo)
        this.adoptItems(ctx.mover, ctx.qs._brightness?.quickSettingsItems, {autoOpen: false});
        for (const it of ctx.qs._brightness?.quickSettingsItems ?? []) {
            if ('menuEnabled' in it)
                it.menuEnabled = false; // sem a setinha que abriria o cartão de brilho
        }
        // grupo contínuo único para Saúde da bateria e Tela/teclado (sem caixas separadas)
        const detailsGroup = makeGroupBox();
        this._health = makeExpander('Saúde e limite', 'battery-good-symbolic');
        this._healthCtl = new BatteryHealthControls(this._health.content, t => this._health.setDetail(t));
        if (this._healthCtl.available)
            detailsGroup.addGroupItem(this._health.actor);
        this._screen = makeExpander('Tela e teclado', 'video-display-symbolic');
        detailsGroup.addGroupItem(this._screen.actor);
        this.addWidget(detailsGroup);
        this._screenCtl = new ScreenControls(this._screen.content, t => this._screen.setDetail(t), ctx.settings);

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

    _applyPillState(iconName, labelText, pct = null, state = 0) {
        if (!this._batPill)
            return;
        this._batPill.visible = true;
        this._hideNativeSys?.();
        this._batIcon.icon_name = iconName || 'battery-good-symbolic';
        const showLbl = Boolean(labelText);
        this._batLbl.text = labelText || '';
        this._batLbl.visible = showLbl;
        for (const cls of ['sd-bat-charging', 'sd-bat-limit', 'sd-bat-warn', 'sd-bat-crit'])
            this._batPill.remove_style_class_name(cls);
        if (pct === null)
            return;
        if (state === UP.CHARGING || state === UP.FULL)
            this._batPill.add_style_class_name('sd-bat-charging');
        else if (state === UP.PENDING_CHARGE)
            this._batPill.add_style_class_name('sd-bat-limit');
        else if (pct <= 15)
            this._batPill.add_style_class_name('sd-bat-crit');
        else if (pct <= 30)
            this._batPill.add_style_class_name('sd-bat-warn');
    }

    async _refreshPeripherals() {
        if (this._destroyed)
            return;
        const list = await readUpowerPeripherals();
        if (this._destroyed)
            return;
        this._peripherals = list;
        this._syncPeripheralUi();
    }

    _syncPeripheralUi() {
        if (this._destroyed)
            return;
        const list = this._peripherals ?? [];

        // Atualiza lista de periféricos dentro do menu (tanto em desktop quanto em notebook)
        if (this._periphBox) {
            this._periphBox.destroy_all_children();
            this._periphBox.visible = list.length > 0;
            if (list.length > 0) {
                if (this._hasSystemBattery) {
                    this._periphBox.add_child(new St.Label({
                        text: 'Periféricos',
                        style_class: 'sd-clima-sec-lbl',
                    }));
                }
                for (const p of list) {
                    const row = new St.BoxLayout({x_expand: true, style_class: 'sd-cc-row'});
                    row.add_child(new St.Bin({
                        style_class: 'sd-cc-ico-badge',
                        y_align: Clutter.ActorAlign.CENTER,
                        child: new St.Icon({icon_name: p.icon, icon_size: 15}),
                    }));
                    const textBox = new St.BoxLayout({
                        orientation: Clutter.Orientation.VERTICAL,
                        x_expand: true,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    const lbl = new St.Label({text: p.name, style_class: 'sd-cc-title', x_expand: true});
                    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    textBox.add_child(lbl);
                    if (p.state === UP.CHARGING) {
                        textBox.add_child(new St.Label({text: 'Carregando', style_class: 'casa-state'}));
                    } else if (p.kind && !p.name.toLowerCase().includes(p.kind.toLowerCase())) {
                        textBox.add_child(new St.Label({text: p.kind, style_class: 'casa-state'}));
                    }
                    row.add_child(textBox);

                    const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
                    bat.add_child(batteryPill(p.pct));
                    const [r, g, b] = levelColor(p.pct);
                    bat.add_child(new St.Label({
                        text: `${p.pct}%`,
                        style_class: 'casa-name',
                        y_align: Clutter.ActorAlign.CENTER,
                        style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`,
                    }));
                    row.add_child(bat);
                    this._periphBox.add_child(row);
                }
            }
        }

        // Quando o computador não tem bateria própria, o cartão e o ícone da barra refletem os periféricos
        if (!this._hasSystemBattery) {
            if (list.length > 0) {
                const lowest = list[0];
                this._batCard?.setIcon(lowest.icon);
                this._batCard?.setTitle(list.length === 1 ? lowest.name : 'Baterias dos periféricos');
                this._batCard?.setDetail(
                    list.length === 1
                        ? `${lowest.pct}%${lowest.state === UP.CHARGING ? ' · Carregando' : ''}`
                        : `${list.length} dispositivos · menor: ${lowest.name} (${lowest.pct}%)`
                );
                this._applyPillState(lowest.icon, `${lowest.pct}%`, lowest.pct, lowest.state);
                this.accessible_name = list.map(d => `${d.name}: ${d.pct}%`).join(', ');
            } else {
                this._batCard?.setIcon('power-profile-balanced-symbolic');
                this._batCard?.setTitle('Energia e periféricos');
                this._batCard?.setDetail('Nenhum periférico com bateria conectado');
                this._applyPillState('power-profile-balanced-symbolic', '', null, 0);
                this.accessible_name = 'Energia e periféricos';
            }
        }
    }

    onOpen() {
        this._refreshPeripherals();
        this._healthCtl?.sync();
        this._screenCtl?.sync();
        this._profile?.collapse();
        this._profile?.read();
    }

    setLocked(locked) {
        if (locked)
            try { this.menu?.close?.(false); } catch (_e) {}
        this._screenCtl?.setLocked?.(locked);
    }

    destroy() {
        this._destroyed = true;
        if (this._periphTimerId) {
            GLib.source_remove(this._periphTimerId);
            this._periphTimerId = 0;
        }
        for (const id of this._upowerSigIds ?? []) {
            try { Gio.DBus.system.signal_unsubscribe(id); } catch (_e) {}
        }
        this._upowerSigIds = [];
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
