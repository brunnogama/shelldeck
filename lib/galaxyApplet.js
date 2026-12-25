// Applet da Barra Superior: Ecossistema Samsung Galaxy (Hub · S26 Ultra · Buds 4 Pro · Watch).
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard} from './card.js';
import {
    buildGalaxyBudsCard,
    buildGalaxyHubCard,
    buildGalaxyS26Card,
    buildGalaxyWatchCard,
} from './galaxyWidgets.js';

const TABS = [
    ['hub',   'Hub',   'starred-symbolic'],
    ['s26',   'S26',   'phone-symbolic'],
    ['buds',  'Buds',  'audio-headphones-symbolic'],
    ['watch', 'Watch', 'alarm-symbolic'],
];

export const GalaxyApplet = GObject.registerClass(
class GalaxyApplet extends Applet {
    _init(ctx) {
        super._init('galaxy', 'Galaxy');
        this._settings = ctx.settings;
        this._openPrefs = ctx.openPrefs;
        this._activeTab = 'hub';
        this._destroyed = false;
        this._replyingNotif = false;

        this._icon = new St.Icon({
            icon_name: 'phone-symbolic',
            style_class: 'system-status-icon',
            reactive: false,
        });
        this._pillLbl = new St.Label({
            text: '',
            style_class: 'sd-galaxy-bar-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        const topBox = new St.BoxLayout({style_class: 'sd-galaxy-bar-box'});
        topBox.add_child(this._icon);
        topBox.add_child(this._pillLbl);
        this._iconBox.add_child(topBox);

        this._card = this.addWidget(new MenuCard({
            iconName: 'starred-symbolic',
            title: 'Ecossistema Galaxy',
            detail: 'S26 Ultra · Buds 4 Pro · Watch',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => global._shelldeck?.galaxy?.refresh());
        if (this._openPrefs) {
            this._card.addAction('emblem-system-symbolic', 'Configurações Galaxy', () => {
                this.menu.close(false);
                this._openPrefs();
            });
        }
        this.menu.box.add_style_class_name('sd-galaxy-menu');

        // Abas compactas: Hub | S26 | Buds | Watch
        this._tabsBar = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-tabs'});
        this._tabsBar.layout_manager.homogeneous = true;
        this._tabBtns = new Map();
        for (const [id, label, iconName] of TABS) {
            const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner', x_align: Clutter.ActorAlign.CENTER});
            inner.add_child(new St.Icon({icon_name: iconName, icon_size: 13}));
            inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: 'button sd-galaxy-tab',
                can_focus: true,
                x_expand: true,
                child: inner,
            });
            b.connect('clicked', () => {
                this._activeTab = id;
                this._render();
            });
            this._tabsBar.add_child(b);
            this._tabBtns.set(id, b);
        }
        this.addWidget(this._tabsBar);

        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-galaxy-body',
        });
        this._scroll = new St.ScrollView({
            style_class: 'sd-galaxy-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._body,
        });
        this.addWidget(this._scroll);

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._replyingNotif = false;
                global._shelldeck?.galaxy?.refresh();
                this._render();
            } else {
                this._replyingNotif = false;
            }
        });

        this._unsub = null;
        this._bindHub();
        this._render();
    }

    _bindHub() {
        const hub = global._shelldeck?.galaxy;
        if (!hub || this._unsub) return;
        this._unsub = hub.subscribe(() => {
            this._syncBar();
            if (this.menu.isOpen && !this._replyingNotif)
                this._render();
        });
        this._syncBar();
    }

    _syncBar() {
        const hub = global._shelldeck?.galaxy;
        if (!hub || this._destroyed) return;
        const st = hub.state;
        const parts = [];
        if (st.s26.connected && st.s26.battery !== null)
            parts.push(`${st.s26.battery}%`);
        if (st.buds.connected) {
            const bb = st.buds.batteryL !== null && st.buds.batteryR !== null
                ? Math.min(st.buds.batteryL, st.buds.batteryR)
                : st.buds.battery;
            parts.push(bb !== null ? `🎧${bb}%` : '🎧');
        }
        if (st.focusActive)
            parts.push('Foco');
        if (st.s26.recentNotifications?.length)
            parts.push(`🔔${st.s26.recentNotifications.length}`);

        this._pillLbl.text = parts.join(' · ');
        this._pillLbl.visible = parts.length > 0;
        this._icon.icon_name = st.buds.connected && !st.s26.adbSerial
            ? 'audio-headphones-symbolic'
            : 'phone-symbolic';
    }

    _render() {
        if (this._destroyed) return;
        this._bindHub();
        this._syncBar();

        for (const [id, b] of this._tabBtns) {
            if (id === this._activeTab)
                b.add_style_class_name('sd-galaxy-tab-on');
            else
                b.remove_style_class_name('sd-galaxy-tab-on');
        }

        const hub = global._shelldeck?.galaxy;
        const st = hub?.state;
        const detailMap = {
            hub: st?.focusActive ? 'Modo Foco ativo (DND + ANC)' : 'Baterias e automação do ecossistema',
            s26: st?.s26?.gsconnectConnected
                ? (st?.s26?.adbSerial ? `GSConnect + ADB (${st.s26.wifi ? 'Wi-Fi' : 'USB'})` : 'GSConnect · Tempo real')
                : (st?.s26?.adbSerial ? `Conectado (${st.s26.wifi ? 'Wi-Fi' : 'USB'})` : 'Quick Share · Galeria · DeX · Multi Control'),
            buds: st?.buds?.connected ? `${st.buds.name} · Conectado` : 'ANC · Som Ambiente · Auto-Switch',
            watch: typeof st?.watch?.steps === 'number' ? `${st.watch.steps.toLocaleString('pt-BR')} passos hoje` : 'Saúde · Bateria · Proximidade',
        };
        this._card.setDetail(detailMap[this._activeTab] || 'Ecossistema Galaxy');

        this._body.destroy_all_children();
        const opts = {
            compact: false,
            settings: this._settings,
            onCloseMenu: () => this.menu.close(false),
            onReplyModeChange: active => { this._replyingNotif = Boolean(active); },
        };
        if (this._activeTab === 'hub')
            buildGalaxyHubCard(this._body, opts);
        else if (this._activeTab === 's26')
            buildGalaxyS26Card(this._body, opts);
        else if (this._activeTab === 'buds')
            buildGalaxyBudsCard(this._body, opts);
        else if (this._activeTab === 'watch')
            buildGalaxyWatchCard(this._body, opts);
    }

    setLocked(locked) {
        if (locked) {
            this._replyingNotif = false;
            try { this.menu?.close?.(false); } catch (_e) {}
        }
    }

    destroy() {
        this._destroyed = true;
        this._unsub?.();
        this._unsub = null;
        super.destroy();
    }
});
