// Lista de redes Wi-Fi própria (NetworkManager): mostra todas as redes ao alcance, com botão para buscar
// novas redes e um ícone para abrir as configurações de Wi-Fi.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM';
import St from 'gi://St';

import {makeExpander} from './expander.js';

const ssidOf = ap => {
    const bytes = ap.get_ssid();
    return bytes ? NM.utils_ssid_to_utf8(bytes.toArray()) : '';
};

function signalIcon(strength) {
    if (strength >= 80)
        return 'network-wireless-signal-excellent-symbolic';
    if (strength >= 55)
        return 'network-wireless-signal-good-symbolic';
    if (strength >= 30)
        return 'network-wireless-signal-ok-symbolic';
    return 'network-wireless-signal-weak-symbolic';
}

export class WifiList {
    /** @param {St.BoxLayout} parent onde entra o menu suspenso; @param {() => void} onOpenSettings */
    constructor(parent, onOpenSettings) {
        this._onOpenSettings = onOpenSettings;
        this._dev = null;
        this._pending = null;     // rede segura aguardando senha
        this._scanning = false;
        this._destroyed = false;

        this._exp = makeExpander('Redes Wi-Fi', 'network-wireless-symbolic');
        parent.add_child(this._exp.actor);

        // buscar redes direto na linha "Redes Wi-Fi" (Configurações fica no Hero Card)
        this._scanBtn = this._exp.addAction('view-refresh-symbolic', 'Buscar redes', () => this.scan());
        this._status = new St.Label({style_class: 'casa-state wifi-status', visible: false});
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'sd-cc-list'});
        const scroll = new St.ScrollView({x_expand: true, hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, overlay_scrollbars: true, style_class: 'meny-thin-scroll', style: 'max-height: 260px;'});
        scroll.set_child(this._list);
        this._exp.content.add_child(this._status);
        this._exp.content.add_child(scroll);

        this._exp.onChange = open => {
            if (open) {
                this.render();
                this.scan();
            }
        };
        NM.Client.new_async(null, (_o, res) => {
            try {
                const nm = NM.Client.new_finish(res);
                if (this._destroyed) return;
                this._nm = nm;
                this._attach();
            } catch (e) {
                console.error(`[meny] wifi: ${e.message}`);
            }
        });
    }

    collapse() {
        this._exp.setOpen(false);
        this._pending = null;
    }

    _attach() {
        if (this._destroyed)
            return;
        this._nm.connectObject('device-added', () => this._findDevice(), 'device-removed', () => this._findDevice(),
            'notify::active-connections', () => this._refreshDetail(), this);
        this._findDevice();
    }

    _findDevice() {
        const dev = this._nm.get_devices().find(d => d instanceof NM.DeviceWifi) ?? null;
        if (dev === this._dev)
            return;
        this._dev?.disconnectObject(this);
        this._dev = dev;
        this._exp.actor.visible = !!dev;
        dev?.connectObject(
            'access-point-added', () => this._queueRender(),
            'access-point-removed', () => this._queueRender(),
            'notify::active-access-point', () => { this._refreshDetail(); this._queueRender(); },
            this);
        this._refreshDetail();
    }

    _refreshDetail() {
        const ap = this._dev?.get_active_access_point();
        this._exp.setDetail(ap ? ssidOf(ap) : 'Não conectado');
    }

    _queueRender() {
        if (this._rid || !this._exp.isOpen || this._passEntry?.get_stage())
            return;
        this._rid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            this._rid = 0;
            if (!this._destroyed && !this._passEntry?.get_stage())
                this.render();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Pede uma nova varredura de redes ao NetworkManager. */
    scan() {
        if (!this._dev || this._scanning)
            return;
        this._scanning = true;
        this._status.text = 'Buscando redes…';
        this._status.visible = true;
        this._scanBtn.opacity = 120;
        const done = () => {
            this._scanning = false;
            if (this._destroyed)
                return;
            this._scanBtn.opacity = 255;
            this._status.visible = false;
            if (!this._passEntry?.get_stage())
                this.render();
        };
        try {
            this._dev.request_scan_async(null, (d, res) => {
                try {
                    d.request_scan_finish(res);
                } catch (_e) { /* varredura recusada ou já em andamento */ }
                if (this._destroyed) return;
                // os resultados chegam alguns segundos depois do pedido
                if (this._scanDoneId)
                    GLib.source_remove(this._scanDoneId);
                this._scanDoneId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
                    this._scanDoneId = 0;
                    done();
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (_e) {
            done();
        }
    }

    // uma entrada por rede (a de sinal mais forte), conectada primeiro
    _networks() {
        const active = this._dev?.get_active_access_point();
        const best = new Map();
        for (const ap of this._dev?.get_access_points() ?? []) {
            const ssid = ssidOf(ap);
            if (!ssid)
                continue;
            const cur = best.get(ssid);
            if (!cur || ap.get_strength() > cur.get_strength())
                best.set(ssid, ap);
        }
        const activeSsid = active ? ssidOf(active) : null;
        return [...best.entries()].map(([ssid, ap]) => ({ssid, ap, active: ssid === activeSsid}))
            .sort((a, b) => Number(b.active) - Number(a.active) || b.ap.get_strength() - a.ap.get_strength());
    }

    _secured(ap) {
        const flags = NM['80211ApSecurityFlags'];
        const rsn = ap.get_rsn_flags() | ap.get_wpa_flags();
        // OWE (Enhanced Open) não usa senha
        if (rsn && flags?.KEY_MGMT_OWE && (rsn & flags.KEY_MGMT_OWE) &&
            !(rsn & (flags.KEY_MGMT_PSK | flags.KEY_MGMT_SAE | flags.KEY_MGMT_802_1X)))
            return false;
        return !!(ap.get_flags() & NM['80211ApFlags'].PRIVACY) || rsn !== 0;
    }

    render() {
        this._passEntry = null;
        this._list.destroy_all_children();
        if (!this._dev) {
            this._list.add_child(new St.Label({text: 'Nenhum adaptador Wi-Fi.', style_class: 'casa-empty'}));
            return;
        }
        const nets = this._networks();
        if (!nets.length)
            this._list.add_child(new St.Label({text: 'Nenhuma rede encontrada. Toque em ↻ para buscar.', style_class: 'casa-empty'}));
        for (const n of nets) {
            const secured = this._secured(n.ap);
            const row = new St.Button({
                style_class: `button sd-cc-row${n.active ? ' sd-cc-row-active' : ''}`,
                can_focus: true,
                x_expand: true,
            });
            const box = new St.BoxLayout({x_expand: true, style_class: 'meny-expander-row'});
            box.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({icon_name: signalIcon(n.ap.get_strength()), icon_size: 15}),
            }));
            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
            col.add_child(new St.Label({text: n.ssid, style_class: 'sd-cc-title'}));
            col.add_child(new St.Label({
                text: n.active ? 'Conectada' : (secured ? 'Protegida' : 'Aberta'),
                style_class: 'sd-cc-sub',
            }));
            box.add_child(col);
            if (secured)
                box.add_child(new St.Icon({icon_name: 'system-lock-screen-symbolic', icon_size: 12, y_align: Clutter.ActorAlign.CENTER, opacity: 160}));
            if (n.active)
                box.add_child(new St.Icon({icon_name: 'object-select-symbolic', icon_size: 15, y_align: Clutter.ActorAlign.CENTER}));
            row.set_child(box);
            row.connect('clicked', () => this._connect(n));
            this._list.add_child(row);

            // senha de uma rede segura ainda desconhecida
            if (this._pending === n.ssid)
                this._list.add_child(this._passwordRow(n));
        }
    }

    _saved(ssid) {
        return this._nm.get_connections().find(c => {
            const w = c.get_setting_wireless();
            return w?.get_ssid() && NM.utils_ssid_to_utf8(w.get_ssid().toArray()) === ssid;
        });
    }

    _connect(n) {
        if (n.active)
            return;
        const saved = this._saved(n.ssid);
        const after = () => this.collapse();
        if (saved) {
            this._nm.activate_connection_async(saved, this._dev, n.ap.get_path(), null, (c, res) => {
                try { c.activate_connection_finish(res); } catch (e) { console.error(`[meny] wifi: ${e.message}`); }
            });
            after();
            return;
        }
        if (!this._secured(n.ap)) {
            this._nm.add_and_activate_connection_async(null, this._dev, n.ap.get_path(), null, (c, res) => {
                try { c.add_and_activate_connection_finish(res); } catch (e) { console.error(`[meny] wifi: ${e.message}`); }
            });
            after();
            return;
        }
        // rede segura nova: pede a senha aqui mesmo (WPA/WPA2/WPA3 pessoal); Enterprise e WEP vão para as configurações
        const rsn = n.ap.get_rsn_flags() | n.ap.get_wpa_flags();
        const flags = NM['80211ApSecurityFlags'];
        const isWepOnly = !!(n.ap.get_flags() & NM['80211ApFlags'].PRIVACY) && rsn === 0;
        if ((rsn & flags.KEY_MGMT_802_1X) || isWepOnly) {
            this._onOpenSettings?.();
            return;
        }
        this._pending = n.ssid;
        this.render();
    }

    _passwordRow(n) {
        const box = new St.BoxLayout({x_expand: true, style_class: 'wifi-pass'});
        const entry = new St.PasswordEntry({hint_text: 'Senha da rede', x_expand: true, can_focus: true,
            style_class: 'wifi-pass-entry'});
        this._passEntry = entry;
        entry.connect('destroy', () => {
            if (this._passEntry === entry)
                this._passEntry = null;
        });
        const go = new St.Button({style_class: 'icon-button wifi-connect', can_focus: true, accessible_name: 'Conectar',
            y_align: Clutter.ActorAlign.CENTER, child: new St.Icon({icon_name: 'go-next-symbolic', icon_size: 18})});
        const submit = () => {
            const pass = entry.get_text();
            if (pass.length < 8) {
                this._status.text = 'A senha Wi-Fi precisa ter pelo menos 8 caracteres.';
                this._status.visible = true;
                return;
            }
            const rsn = n.ap.get_rsn_flags() | n.ap.get_wpa_flags();
            const sae = (rsn & NM['80211ApSecurityFlags'].KEY_MGMT_SAE) && !(rsn & NM['80211ApSecurityFlags'].KEY_MGMT_PSK);
            const v = (t, x) => new GLib.Variant(t, x);
            const settings = {
                'connection': {'id': v('s', n.ssid), 'type': v('s', '802-11-wireless')},
                '802-11-wireless': {'ssid': v('ay', new TextEncoder().encode(n.ssid)), 'mode': v('s', 'infrastructure')},
                '802-11-wireless-security': {'key-mgmt': v('s', sae ? 'sae' : 'wpa-psk'), 'psk': v('s', pass)},
                'ipv4': {'method': v('s', 'auto')},
                'ipv6': {'method': v('s', 'auto')},
            };
            Gio.DBus.system.call('org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager',
                'org.freedesktop.NetworkManager', 'AddAndActivateConnection',
                new GLib.Variant('(a{sa{sv}}oo)', [settings, this._dev.get_path(), n.ap.get_path()]), null,
                Gio.DBusCallFlags.NONE, 30000, null, (c, r) => {
                    try {
                        c.call_finish(r);
                    } catch (e) {
                        console.error(`[meny] wifi: ${e.message}`);
                        if (!this._destroyed) {
                            this._status.text = `Falha ao conectar: ${e.message}`;
                            this._status.visible = true;
                        }
                    }
                });
            this._passEntry = null;
            this.collapse();
        };
        entry.clutter_text.connect('activate', submit);
        go.connect('clicked', submit);
        box.add_child(entry);
        box.add_child(go);
        if (this._passFocusId)
            GLib.source_remove(this._passFocusId);
        this._passFocusId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._passFocusId = 0;
            if (!this._destroyed && entry.get_stage())
                global.stage.set_key_focus(entry.clutter_text);
            return GLib.SOURCE_REMOVE;
        });
        return box;
    }

    destroy() {
        this._destroyed = true;
        for (const k of ['_rid', '_scanDoneId', '_passFocusId']) {
            if (this[k]) {
                GLib.source_remove(this[k]);
                this[k] = 0;
            }
        }
        this._dev?.disconnectObject(this);
        this._nm?.disconnectObject(this);
        this._nm = null;
    }
}
