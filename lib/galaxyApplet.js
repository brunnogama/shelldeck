// Applet da Barra Superior: Ecossistema Samsung Galaxy (Hub · S26 Ultra · Buds 4 Pro · Watch).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Applet} from './applet.js';
import {MenuCard, makeActionFooter, makeSegmentedBar} from './card.js';
import {
    batteryColorTuple,
    buildGalaxyBudsCard,
    buildGalaxyHubCard,
    buildGalaxyS26Card,
    buildGalaxyWatchCard,
    getBudsGIcon,
    paintPhoneBatteryIcon,
} from './galaxyWidgets.js';

const TABS = [
    ['hub',   'Hub',     'starred-symbolic'],
    ['s26',   'Celular', 'phone-symbolic'],
    ['buds',  'Buds',    'audio-headphones-symbolic'],
    ['watch', 'Watch',   'alarm-symbolic'],
];

export const GalaxyApplet = GObject.registerClass(
class GalaxyApplet extends Applet {
    _init(ctx) {
        super._init('galaxy', 'Ecossistema');
        this._settings = ctx.settings;
        this._openPrefs = ctx.openPrefs;
        this._activeTab = 'hub';
        this._destroyed = false;
        this._replyingNotif = false;

        this._phonePct = null;
        this._phoneCharging = false;
        this._phoneConnected = false;

        this._phoneArea = new St.DrawingArea({
            width: 18,
            height: 18,
            y_align: Clutter.ActorAlign.CENTER,
            reactive: false,
        });
        this._phoneArea.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                paintPhoneBatteryIcon(cr, w, h, this._phonePct, this._phoneCharging, this._phoneConnected);
            } finally {
                cr.$dispose();
            }
        });
        this._pillLbl = new St.Label({
            text: '',
            style_class: 'sd-galaxy-bar-lbl',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._topBox = new St.BoxLayout({
            style_class: 'sd-galaxy-bar-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._topBox.add_child(this._phoneArea);
        this._topBox.add_child(this._pillLbl);
        this._iconBox.add_child(this._topBox);

        this._card = this.addWidget(new MenuCard({
            iconName: 'starred-symbolic',
            title: 'Ecossistema',
            detail: '',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => global._shelldeck?.galaxy?.refresh());
        this._focusBtn = this._card.addToggleAction(
            'notifications-disabled-symbolic',
            'Modo Foco (DND + ANC)',
            false,
            () => {
                const hub = global._shelldeck?.galaxy;
                if (hub)
                    hub.setEcosystemFocus(!hub.state.focusActive, 'manual');
            }
        );
        if (this._openPrefs) {
            this._card.addAction('emblem-system-symbolic', 'Configurações', () => {
                this.menu.close(false);
                this._openPrefs();
            });
        }
        this.menu.box.add_style_class_name('sd-galaxy-menu');

        // Abas segmentadas limpas: texto só na aba ativa, ícones nas demais + hover-hint no header
        let watchGIcon = null;
        try {
            const p = ctx.extensionDir
                ? GLib.build_filenamev([ctx.extensionDir.get_path?.() ?? String(ctx.extensionDir), 'icons', 'watch-symbolic.svg'])
                : null;
            if (p && GLib.file_test(p, GLib.FileTest.EXISTS))
                watchGIcon = Gio.icon_new_for_string(p);
        } catch (_e) {}
        this._tabsSeg = makeSegmentedBar(
            TABS.map(([id, label, icon]) => ({
                id,
                label,
                icon: id === 'watch' ? 'clock-symbolic' : icon,
                gicon: id === 'watch' ? watchGIcon : null,
                hint: label,
            })),
            {
                activeId: this._activeTab,
                activeLabelOnly: true,
                onChange: id => {
                    this._activeTab = id;
                    this._render();
                },
                onHover: (t, p) => this._card._setHoverHint(t, p),
            }
        );
        this.addWidget(this._tabsSeg.actor);

        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-galaxy-body',
        });
        this._scroll = new St.ScrollView({
            style_class: 'sd-galaxy-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: false,
            x_expand: true,
            child: this._body,
        });
        this.addWidget(this._scroll);

        this._footer = makeActionFooter();
        this._footer.actor.visible = false;
        this.addWidget(this._footer.actor);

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
        const hasPhoneBat = st.s26.connected && typeof st.s26.battery === 'number' && Number.isFinite(st.s26.battery);
        this._phoneConnected = Boolean(st.s26.connected);
        this._phonePct = hasPhoneBat ? st.s26.battery : null;
        this._phoneCharging = Boolean(st.s26.charging);
        this._phoneArea?.queue_repaint();

        const parts = [];
        if (hasPhoneBat)
            parts.push(`${Math.round(st.s26.battery)}%`);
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

        if (hasPhoneBat) {
            const [r, g, b] = batteryColorTuple(st.s26.battery, st.s26.charging, '#30d158');
            this._topBox.set_style(
                `background-color: rgba(${r}, ${g}, ${b}, 0.16); ` +
                `border: 1px solid rgba(${r}, ${g}, ${b}, 0.38); ` +
                'border-radius: 999px; padding: 1px 7px 1px 5px;'
            );
            this._pillLbl.set_style(`color: rgb(${Math.min(255, Math.round(r * 0.45 + 255 * 0.55))}, ${Math.min(255, Math.round(g * 0.45 + 255 * 0.55))}, ${Math.min(255, Math.round(b * 0.45 + 255 * 0.55))});`);
        } else {
            this._topBox.set_style(null);
            this._pillLbl.set_style(null);
        }
    }

    _render() {
        if (this._destroyed) return;
        this._bindHub();
        this._syncBar();

        this._tabsSeg.setActive(this._activeTab);

        const hub = global._shelldeck?.galaxy;
        const st = hub?.state;
        const ecoTitle = hub?.getEcosystemTitle?.() || 'Ecossistema';
        const phoneShort = hub?.getPhoneShortName?.() || 'Celular';
        this._card.setTitle(ecoTitle);
        this._tabsSeg.setLabel('s26', phoneShort);
        const budsBrand = (st?.buds?.brand && st.buds.brand !== 'generic')
            ? st.buds.brand
            : hub?.getEcosystemBrand?.();
        const budsGIcon = getBudsGIcon(st?.buds?.name, budsBrand);
        this._tabsSeg.setIcon('buds', budsGIcon, 'audio-headphones-symbolic');
        this._focusBtn?.setActive(Boolean(st?.focusActive));
        this._card.setActive(Boolean(st?.focusActive || st?.s26?.connected));

        const detailMap = {
            hub: st?.focusActive ? 'Foco ativo' : '',
            s26: st?.s26?.gsconnectConnected
                ? (st?.s26?.adbSerial ? (st.s26.wifi ? 'Wi-Fi' : 'USB') : 'GSConnect')
                : (st?.s26?.adbSerial ? (st.s26.wifi ? 'ADB Wi-Fi' : 'ADB USB') : ''),
            buds: st?.buds?.connected ? 'Conectado' : '',
            watch: typeof st?.watch?.steps === 'number' ? `${st.watch.steps.toLocaleString('pt-BR')} passos` : '',
        };
        this._card.setDetail(detailMap[this._activeTab] || '');

        // Rodapé unificado com dots discretos dos serviços ativos
        if (this._footer && st) {
            const dots = [];
            if (st.s26.gsconnectConnected) dots.push({label: 'GSConnect', tone: 'ok'});
            if (st.s26.adbSerial) dots.push({label: st.s26.wifi ? 'ADB Wi-Fi' : 'ADB USB', tone: 'info'});
            if (st.buds.connected) dots.push({label: 'Buds', tone: 'info'});
            if (st.watch.connected) dots.push({label: 'Watch', tone: 'ok'});
            if (st.haConfigured) dots.push({label: 'HA', tone: 'ok'});
            if (st.s26.syncthingOnline) dots.push({label: 'Sync', tone: 'ok'});
            const shownDots = dots.length > 4
                ? [...dots.slice(0, 3), {label: `+${dots.length - 3}`, tone: 'muted'}]
                : dots;
            this._footer.setDots(shownDots);
            this._footer.actor.visible = this._activeTab === 'hub' && dots.length > 0;
        }

        this._body.destroy_all_children();
        const opts = {
            compact: false,
            inApplet: true,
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

    _restoreMenuAnchor() {
        const anchor = this._dockAnchor;
        this._dockAnchor = null;
        if (anchor) {
            try { anchor.disconnectObject(this); } catch (_e) {}
        }
        if (!this.menu)
            return;
        try {
            if (this._origSourceActor)
                this.menu.sourceActor = this._origSourceActor;
            const origSide = this._origArrowSide ?? St.Side.TOP;
            this.menu._arrowSide = origSide;
            this.menu._boxPointer?.updateArrowSide?.(origSide);
        } catch (_e) {}
    }

    toggleAt(anchor, side = St.Side.BOTTOM) {
        if (this._destroyed || !this.menu || !anchor)
            return;
        if (this.menu.isOpen && this._dockAnchor === anchor) {
            this.menu.close(true);
            return;
        }
        if (this.menu.isOpen)
            this.menu.close(false);
        this._origSourceActor ??= this.menu.sourceActor;
        this._origArrowSide ??= this.menu._arrowSide ?? St.Side.TOP;
        this._dockAnchor = anchor;
        try {
            anchor.connectObject('destroy', () => {
                if (this._dockAnchor === anchor)
                    this.menu?.close(false);
            }, this);
            this.menu.sourceActor = anchor;
            this.menu._arrowSide = side;
            this.menu._boxPointer?.updateArrowSide?.(side);
        } catch (_e) {}
        this.menu.open(true);
        if (!this.menu.isOpen)
            this._restoreMenuAnchor();
    }

    onClose() {
        if (this._dockAnchor)
            this._restoreMenuAnchor();
    }

    setLocked(locked) {
        if (locked) {
            this._replyingNotif = false;
            try { this.menu?.close?.(false); } catch (_e) {}
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._dockAnchor)
            this._restoreMenuAnchor();
        this._unsub?.();
        this._unsub = null;
        super.destroy();
    }
});
