// Base dos applets: um botão da barra com ícone(s) e um menu próprio.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {makeExpander} from './expander.js';
import {attachPressFeedback, getMotionTokens} from './motion.js';

export const Applet = GObject.registerClass(
class PainelApplet extends PanelMenu.Button {
    _init(id, title) {
        super._init(0.5, title);
        this.appletId = id;
        this._appletTitle = title || id;
        this.add_style_class_name('painel-applet');

        // clique só vale ao soltar o botão esquerdo (permite arrastar e libera o botão direito p/ menu de contexto)
        this._clickGesture.set_recognize_on_press(false);
        try { this._clickGesture.set_required_button?.(1); } catch (_e) {}
        this._ctxMenu = null;
        this._ctxPressed = false;
        this._setupContextMenu();

        this._iconBox = new St.BoxLayout({
            style_class: 'panel-status-indicators-box',
        });
        this.add_child(this._iconBox);

        this.menu.box.add_style_class_name('quick-settings');
        this.menu.box.add_style_class_name('painel-menu');
        this._content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'painel-content',
        });
        this.menu.box.add_child(this._content);

        this._hosted = [];
        this._fallback = null;
        this.menu.connect('open-state-changed',
            (_menu, isOpen) => this._onOpenChanged(isOpen));
        attachPressFeedback(this, () => this._settingsRef);
    }

    /** Ícone próprio, mostrado só quando nenhum indicador está visível. */
    setFallbackIcon(iconName) {
        this._fallback = new St.Icon({
            icon_name: iconName,
            style_class: 'system-status-icon',
        });
        this._iconBox.add_child(this._fallback);
        this._syncFallback();
    }

    _syncFallback() {
        if (!this._fallback)
            return;
        const others = this._iconBox.get_children()
            .filter(c => c !== this._fallback);
        this._fallback.visible = !others.some(c => c.visible);
    }

    /** Coloca um SystemIndicator (ícones do GNOME) neste applet. */
    adoptIndicator(mover, indicator) {
        if (!indicator)
            return;
        mover.moveIndicator(indicator, this._iconBox);
        indicator.connectObject('notify::visible',
            () => this._syncFallback(), this);
        this._syncFallback();
    }

    /** Coloca itens do menu rápido (toggles/sliders) no menu deste applet. */
    adoptItems(mover, items, {autoOpen = true, hidePill = false, dropdown = null} = {}) {
        for (const item of items ?? []) {
            const wrapper = mover.moveItem(item, this._content, {hidePill});
            if (!wrapper)
                continue;
            if (autoOpen && item.menu) {
                if ('menuEnabled' in item)
                    item.menuEnabled = false;
                if (!item.slider || dropdown)
                    mover.hideMenuHeader(item);
                if (dropdown)
                    this._makeDropdown(wrapper, item, dropdown);
                else
                    this._hosted.push(item); // submenu sempre aberto
            }
        }
    }

    /**
     * A lista do submenu (redes, saída de som…) vira um menu suspenso de uma linha: o cabeçalho mostra o
     * escolhido; ao abrir lista as opções e, ao escolher uma, recolhe de novo.
     */
    _makeDropdown(wrapper, item, {title, icon, detail}) {
        const menuActor = item.menu.actor;
        const exp = makeExpander(title, icon);
        if (menuActor.get_parent())
            menuActor.get_parent().remove_child(menuActor);
        exp.content.add_child(menuActor);
        wrapper.add_child(exp.actor);
        // O GNOME não abre um submenu vazio (a lista de redes chega depois da varredura): insiste até abrir
        let retry = 0;
        const tryOpen = () => {
            if (!exp.isOpen || item.menu.isOpen)
                return;
            try {
                item.menu.open({animate: false});
            } catch (e) {
                console.error(`[meny] menu suspenso: ${e.message}`);
            }
        };
        exp.onChange = open => {
            if (retry) {
                GLib.source_remove(retry);
                retry = 0;
            }
            if (!open) {
                try {
                    item.menu.close({animate: false});
                } catch (e) {
                    console.error(`[meny] menu suspenso: ${e.message}`);
                }
                return;
            }
            tryOpen();
            let n = 0;
            if (!item.menu.isOpen) {
                retry = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                    tryOpen();
                    if (item.menu.isOpen || !exp.isOpen || ++n > 40) {
                        retry = 0;
                        return GLib.SOURCE_REMOVE;
                    }
                    return GLib.SOURCE_CONTINUE;
                });
            }
        };
        // se a lista ganhar itens com o menu suspenso aberto, abre na hora
        item.menu.box.connectObject('child-added', () => tryOpen(), exp);
        const refresh = () => exp.setDetail(detail?.(item) ?? '');
        let refreshTimer = 0;
        item.menu.connectObject('activate', () => {
            exp.setOpen(false);
            if (refreshTimer)
                GLib.source_remove(refreshTimer);
            refreshTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                refreshTimer = 0;
                refresh();
                return GLib.SOURCE_REMOVE;
            });
        }, exp);
        item.connectObject('notify::subtitle', refresh, 'notify::title', refresh, exp);
        refresh();
        (this._dropdowns ??= []).push({exp, refresh, item, stopRetry: () => {
            if (retry) {
                GLib.source_remove(retry);
                retry = 0;
            }
            if (refreshTimer) {
                GLib.source_remove(refreshTimer);
                refreshTimer = 0;
            }
        }});
    }

    addWidget(actor) {
        this._content.add_child(actor);
        return actor;
    }

    addLinkButton(label, command, iconName = 'emblem-system-symbolic') {
        const row = new St.BoxLayout({style_class: 'painel-link-box'});
        row.add_child(new St.Icon({icon_name: iconName, icon_size: 16}));
        row.add_child(new St.Label({
            text: label,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const item = new St.Button({
            style_class: 'button painel-link',
            can_focus: true,
            x_expand: true,
            child: row,
        });
        item.connect('clicked', () => {
            this.menu.close(true);
            try {
                Gio.AppInfo.create_from_commandline(command, null,
                    Gio.AppInfoCreateFlags.NONE).launch([], null);
            } catch (e) {
                console.error(`[meny] ${command}: ${e}`);
            }
        });
        this._content.add_child(item);
        return item;
    }

    closeMenu() {
        this.menu?.close(false);
        this._closeContextMenu();
    }

    _setupContextMenu() {
        this.connectObject('captured-event', (_a, ev) => {
            const tp = ev.type();
            if (tp === Clutter.EventType.BUTTON_PRESS && ev.get_button() === 3) {
                // Sempre zera antes de qualquer return (o grab modal do menu pode absorver o BUTTON_RELEASE anterior)
                this._ctxPressed = false;
                // No taskbarApplet, botões de janelas e áreas de trabalho já têm ações/menus próprios
                if (this.appletId === 'taskbar') {
                    let cur = global.stage.get_event_actor(ev) ?? ev.get_source?.();
                    while (cur && cur !== this) {
                        if (cur instanceof St.Button && (
                            cur.has_style_class_name?.('meny-tb-app') ||
                            cur.has_style_class_name?.('meny-tb-num') ||
                            cur.has_style_class_name?.('meny-tb-dot-btn')
                        ))
                            return Clutter.EVENT_PROPAGATE;
                        cur = cur.get_parent();
                    }
                }
                if (!this._settingsRef)
                    return Clutter.EVENT_PROPAGATE;
                this._ctxPressed = true;
                try { this.menu?.close(false); } catch (_e) {}
                this._openContextMenu();
                return Clutter.EVENT_STOP;
            }
            if (tp === Clutter.EventType.BUTTON_RELEASE && ev.get_button() === 3 && this._ctxPressed) {
                this._ctxPressed = false;
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);
    }

    _closeContextMenu() {
        if (!this._ctxMenu)
            return;
        const m = this._ctxMenu;
        this._ctxMenu = null;
        try { Main.panel.menuManager.removeMenu(m); } catch (_e) {}
        try { m.close(false); } catch (_e) {}
        try { m.destroy(); } catch (_e) {}
    }

    _openContextMenu() {
        this._closeContextMenu();
        if (!this._settingsRef)
            return;
        const curList = this._settingsRef.get_strv('applets');
        if (!curList.includes(this.appletId))
            return;

        const m = new PopupMenu.PopupMenu(this, 0.5, St.Side.TOP);
        m.actor.add_style_class_name('panel-menu');
        m.box.add_style_class_name('painel-menu');
        Main.uiGroup.add_child(m.actor);
        m.actor.hide();
        Main.panel.menuManager.addMenu(m);
        this._ctxMenu = m;

        const hdr = new PopupMenu.PopupMenuItem(this._appletTitle || this.appletId, {reactive: false});
        hdr.label.set_style('font-weight: 700; opacity: 0.72; font-size: 0.88em;');
        m.addMenuItem(hdr);
        m.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const rem = new PopupMenu.PopupImageMenuItem('Remover da barra', 'user-trash-symbolic');
        rem.label.set_style('color: #ff6961; font-weight: 600;');
        rem.connect('activate', () => {
            const settings = this._settingsRef;
            const id = this.appletId;
            const label = this._appletTitle || id;
            this._closeContextMenu();
            if (!settings)
                return;
            const list = settings.get_strv('applets');
            const next = list.filter(x => x !== id);
            if (next.length !== list.length) {
                settings.set_strv('applets', next);
                Main.notify('ShellDeck', `${label} removido da barra (reative em Configurações → Applets).`);
            }
        });
        m.addMenuItem(rem);

        if (this._managerRef?.addAddAppletSubmenu)
            this._managerRef.addAddAppletSubmenu(m, () => this._closeContextMenu());

        if (this._openPrefsRef) {
            const cfg = new PopupMenu.PopupImageMenuItem('Configurações', 'emblem-system-symbolic');
            cfg.connect('activate', () => {
                const openPrefs = this._openPrefsRef;
                this._closeContextMenu();
                try { openPrefs(); } catch (_e) {}
            });
            m.addMenuItem(cfg);
        }

        m.connect('open-state-changed', (_menu, isOpen) => {
            if (!isOpen && this._ctxMenu === m) {
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    if (this._ctxMenu === m)
                        this._closeContextMenu();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
        m.open(true);
    }

    _onOpenChanged(isOpen) {
        for (const item of this._hosted) {
            try {
                if (isOpen)
                    item.menu.open({animate: false});
                else
                    item.menu.close({animate: false});
            } catch (e) {
                console.error(`[meny] submenu: ${e}`);
            }
        }
        if (isOpen) {
            this._animateOpen();
            for (const d of this._dropdowns ?? []) {
                d.exp.setOpen(false);
                d.refresh();
            }
            this.onOpen?.();
        } else {
            this.onClose?.();
        }
    }

    _animateOpen() {
        if (!this._settingsRef?.get_boolean('menu-animation'))
            return;
        const tok = getMotionTokens(this._settingsRef);
        const box = this.menu.box;
        box.remove_all_transitions();
        if (tok.popupIn <= 0) {
            box.set({opacity: 255, translation_y: 0});
            return;
        }
        box.set({opacity: 0, translation_y: -8});
        box.ease({
            opacity: 255,
            translation_y: 0,
            duration: tok.popupIn,
            mode: tok.modeIn,
        });
    }

    /**
     * Escuta eventos (clique do meio, roda do mouse) feitos sobre este applet.
     * Usa o `captured-event` do próprio applet: só recebe o que acontece nele,
     * em vez de acordar a cada movimento do mouse na tela inteira.
     */
    onStageEvent(handler) {
        this._stageHandlers ??= [];
        this._stageHandlers.push(handler);
        if (this._capHooked)
            return;
        this._capHooked = true;
        this.connectObject('captured-event', (_a, event) => {
            for (const h of this._stageHandlers) {
                if (h(event) === Clutter.EVENT_STOP)
                    return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }, this);
    }

    destroy() {
        this._closeContextMenu();
        if (this.menu?._menyBacking) {
            this.menu._menyBacking.destroy();
            this.menu._menyBacking = null;
        }
        for (const d of this._dropdowns ?? []) {
            d.stopRetry?.();
            d.item?.menu?.box?.disconnectObject(d.exp);
            d.item?.menu?.disconnectObject(d.exp);
            d.item?.disconnectObject(d.exp);
        }
        this._dropdowns = [];
        this._stageHandlers = [];
        this._hosted = [];
        super.destroy();
    }
});

export function panelBoxOf(actor) {
    const panel = Main.panel;
    for (const [name, box] of [['left', panel._leftBox],
        ['center', panel._centerBox], ['right', panel._rightBox]]) {
        if (box.contains(actor))
            return name;
    }
    return null;
}
