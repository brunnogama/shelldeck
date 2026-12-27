// Cartão de cabeçalho usado no topo de todos os menus: ícone dinâmico,
// título grande, detalhe e (opcional) interruptor ou botão de atualizar.
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

/** Aciona um toggle do GNOME (alguns só mudam `checked`, outros têm handler de clique). */
export function pressToggle(toggle) {
    if (toggle.toggleMode)
        toggle.checked = !toggle.checked;
    else
        toggle.emit('clicked', 1);
}

export const MenuCard = GObject.registerClass({
    Signals: {'switch-clicked': {}, 'refresh-clicked': {}},
}, class MenuCard extends St.BoxLayout {
    _init({iconName = 'dialog-information-symbolic', title = '', detail = '',
        withSwitch = false, withRefresh = false} = {}) {
        super._init({style_class: 'meny-card', x_expand: true});

        this._icon = new St.Icon({
            icon_name: iconName,
            icon_size: 20,
            style_class: 'meny-card-icon',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._iconBadge = new St.Bin({
            style_class: 'meny-card-badge',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._icon,
        });
        this.add_child(this._iconBadge);

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-card-text',
        });
        this._textBox = text;
        this._actionCount = 0;
        this._title = new St.Label({text: title, style_class: 'meny-card-title', x_expand: true});
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._detail = new St.Label({text: detail, style_class: 'meny-card-detail', x_expand: true});
        this._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._detail.visible = !!detail;
        text.add_child(this._title);
        text.add_child(this._detail);
        this.add_child(text);

        this._switch = null;
        if (withSwitch) {
            this._actionCount++;
            this._switch = new PopupMenu.Switch(false);
            const btn = new St.Button({
                style_class: 'meny-card-switch',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                child: this._switch,
            });
            btn.connect('clicked', () => this.emit('switch-clicked'));
            this.add_child(btn);
        }

        if (withRefresh) {
            this._actionCount++;
            const refresh = new St.Button({
                style_class: 'button sd-card-ico-btn',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Atualizar',
                child: new St.Icon({icon_name: 'view-refresh-symbolic', icon_size: 15}),
            });
            refresh.connect('clicked', () => this.emit('refresh-clicked'));
            this.add_child(refresh);
        }
    }

    /** Botão circular só com ícone, à direita do cartão Hero. */
    addAction(iconName, accessible, cb) {
        this._actionCount++;
        const b = new St.Button({
            style_class: 'button sd-card-ico-btn',
            can_focus: true,
            accessible_name: accessible,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: iconName, icon_size: 15}),
        });
        b.connect('clicked', () => cb());
        this.add_child(b);
        return b;
    }

    /** Modo compacto (applets dinâmicos): oculta barra de título mantendo apenas os botões de ação, se houver. */
    setCompactHeader(compact) {
        if (compact) {
            if (this._actionCount <= 0) {
                this.visible = false;
                return;
            }
            this.visible = true;
            this._iconBadge.visible = false;
            this._textBox.visible = false;
            this.x_align = Clutter.ActorAlign.END;
            this.add_style_class_name('meny-card-actions-only');
        } else {
            this.visible = true;
            this._iconBadge.visible = true;
            this._textBox.visible = true;
            this.x_align = Clutter.ActorAlign.FILL;
            this.remove_style_class_name('meny-card-actions-only');
        }
    }

    setActive(on) {
        if (on)
            this.add_style_class_name('meny-card-active');
        else
            this.remove_style_class_name('meny-card-active');
    }

    setIcon(nameOrGicon) {
        if (!nameOrGicon)
            return;
        if (typeof nameOrGicon === 'string')
            this._icon.icon_name = nameOrGicon;
        else
            this._icon.gicon = nameOrGicon;
    }

    /** Substitui o ícone fixo do cabeçalho por um widget dinâmico/animado (ex.: Clima). */
    setIconWidget(widget, extraClass = '') {
        if (!widget || !this._iconBadge)
            return;
        this._iconBadge.set_child(widget);
        if (extraClass)
            this._iconBadge.add_style_class_name(extraClass);
    }

    setTitle(text) {
        this._title.text = text ?? '';
    }

    setDetail(text) {
        this._detail.text = text ?? '';
        this._detail.visible = !!text;
    }

    setSwitch(state) {
        if (this._switch)
            this._switch.state = !!state;
    }

    /**
     * Espelha um toggle do GNOME (título, subtítulo, ícone, estado) e faz o
     * interruptor do cartão acionar o toggle.
     *
     * @param {St.Button} toggle QuickToggle/QuickMenuToggle
     * @param {object} [o] personalizações: title, detail(toggle), icon(toggle)
     */
    bindToggle(toggle, o = {}) {
        const sync = () => {
            this.setTitle(o.title ?? toggle.title ?? '');
            this.setDetail(o.detail ? o.detail(toggle) : (toggle.subtitle ??
                (toggle.checked ? 'Ligado' : 'Desligado')));
            const icon = o.icon ? o.icon(toggle) : (toggle.gicon ?? toggle.iconName);
            this.setIcon(icon);
            this.setSwitch(toggle.checked);
            this.setActive(toggle.checked);
        };
        toggle.connectObject(
            'notify::checked', sync,
            'notify::title', sync,
            'notify::subtitle', sync,
            'notify::icon-name', sync,
            'notify::gicon', sync,
            this);
        this.connect('switch-clicked', () => pressToggle(toggle));
        sync();
    }
});
