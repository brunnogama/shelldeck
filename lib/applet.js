// Base dos applets: um botão da barra com ícone(s) e um menu próprio.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {makeExpander} from './expander.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

export const Applet = GObject.registerClass(
class PainelApplet extends PanelMenu.Button {
    _init(id, title) {
        super._init(0.5, title);
        this.appletId = id;
        this.add_style_class_name('painel-applet');

        // clique só vale ao soltar o botão (permite distinguir de arrasto)
        this._clickGesture.set_recognize_on_press(false);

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
                if (!item.slider)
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
        }
    }

    _animateOpen() {
        if (!this._settingsRef?.get_boolean('menu-animation'))
            return;
        const box = this.menu.box;
        box.remove_all_transitions();
        box.set({opacity: 0, translation_y: -8});
        box.ease({
            opacity: 255,
            translation_y: 0,
            duration: 170,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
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
