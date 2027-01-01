// Design System unificado de popups de applets do ShellDeck:
// - MenuCard: cabeçalho slim de 1 linha (ícone 16px, título + detalhe inline, hover-hint, ações em ícone, switch)
// - makeSegmentedBar: trilho segmentado único para filtros/abas
// - makeActionFooter: rodapé compacto (dots de status + hint no hover + ícones secundários)
// - makeIconButton / makeGroupBox: blocos base sem "caixas dentro de caixas"
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

/** Rótulo que ocupa o espaço horizontal livre sem aumentar a largura natural do popup. */
const FlexDetailLabel = GObject.registerClass(
class FlexDetailLabel extends St.Label {
    vfunc_get_preferred_width(_forHeight) {
        return [0, 0];
    }
});

/** Aciona um toggle do GNOME (alguns só mudam `checked`, outros têm handler de clique). */
export function pressToggle(toggle) {
    if (toggle.toggleMode)
        toggle.checked = !toggle.checked;
    else
        toggle.emit('clicked', 1);
}

/** Botão-ícone padronizado (26×26px) com suporte a estado ativo e callback de hover-hint. */
export function makeIconButton(iconName, label, onClick, {
    extraClass = '',
    active = false,
    iconSize = 14,
    onHover = null,
} = {}) {
    const cls = [
        'button',
        'sd-card-ico-btn',
        active ? 'sd-card-ico-btn-on' : '',
        extraClass,
    ].filter(Boolean).join(' ');
    const btn = new St.Button({
        style_class: cls,
        can_focus: true,
        y_align: Clutter.ActorAlign.CENTER,
        accessible_name: label || '',
        child: new St.Icon({icon_name: iconName, icon_size: iconSize}),
    });
    if (onClick)
        btn.connect('clicked', () => onClick(btn));
    if (onHover && label) {
        btn.connect('enter-event', () => {
            onHover(label);
            return Clutter.EVENT_PROPAGATE;
        });
        btn.connect('leave-event', () => {
            onHover(null, label);
            return Clutter.EVENT_PROPAGATE;
        });
    }
    return btn;
}

/** Container de grupo contínuo (fundo translúcido único com divisores internos sutis via .sd-group-sep). */
export function makeGroupBox(extraClass = '') {
    const box = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        x_expand: true,
        style_class: extraClass ? `sd-group ${extraClass}` : 'sd-group',
    });
    box.addGroupItem = child => {
        if (box.get_n_children() > 0)
            child.add_style_class_name('sd-group-sep');
        box.add_child(child);
        return child;
    };
    return box;
}

/**
 * Trilho segmentado único para filtros e abas.
 * @param {Array<{id: string, label?: string, icon?: string, hint?: string}>} items
 * @param {{activeId?: string|null, onChange?: (id: string) => void, compact?: boolean, activeLabelOnly?: boolean, onHover?: (hint: string|null, prev?: string) => void}} opts
 */
export function makeSegmentedBar(items, {
    activeId = undefined,
    onChange = null,
    compact = false,
    activeLabelOnly = false,
    onHover = null,
} = {}) {
    const bar = new St.BoxLayout({
        x_expand: !compact,
        y_align: Clutter.ActorAlign.CENTER,
        style_class: compact ? 'sd-seg-bar sd-seg-bar-compact' : 'sd-seg-bar',
    });
    if (!compact && !activeLabelOnly)
        bar.layout_manager.homogeneous = true;

    const buttons = new Map();
    const labels = new Map();
    const icons = new Map();
    let current = activeId !== undefined ? activeId : (items[0]?.id ?? null);

    const sync = id => {
        current = id;
        for (const [k, btn] of buttons) {
            const isOn = k === current;
            if (isOn)
                btn.add_style_class_name('sd-seg-btn-on');
            else
                btn.remove_style_class_name('sd-seg-btn-on');
            if (activeLabelOnly) {
                const lbl = labels.get(k);
                if (lbl)
                    lbl.visible = isOn;
                btn.x_expand = isOn;
            }
        }
    };

    for (const item of items) {
        const inner = new St.BoxLayout({
            style_class: 'sd-seg-inner',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        if (item.gicon || item.icon) {
            const ic = new St.Icon({
                ...(item.gicon ? {gicon: item.gicon} : {icon_name: item.icon}),
                icon_size: compact ? 12 : 13,
                y_align: Clutter.ActorAlign.CENTER,
            });
            inner.add_child(ic);
            icons.set(item.id, ic);
        }
        let lbl = null;
        if (item.label) {
            lbl = new St.Label({
                text: item.label,
                style_class: 'sd-seg-lbl',
                y_align: Clutter.ActorAlign.CENTER,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            inner.add_child(lbl);
            labels.set(item.id, lbl);
        }
        const btn = new St.Button({
            style_class: 'button sd-seg-btn',
            can_focus: true,
            x_expand: !compact && !activeLabelOnly,
            accessible_name: item.hint || item.label || item.id,
            child: inner,
        });
        btn.connect('clicked', () => {
            if (current === item.id)
                return;
            sync(item.id);
            onChange?.(item.id);
        });
        if (onHover) {
            const hText = item.hint || item.label || '';
            if (hText) {
                btn.connect('enter-event', () => {
                    onHover(hText);
                    return Clutter.EVENT_PROPAGATE;
                });
                btn.connect('leave-event', () => {
                    onHover(null, hText);
                    return Clutter.EVENT_PROPAGATE;
                });
            }
        }
        bar.add_child(btn);
        buttons.set(item.id, btn);
    }

    sync(current);

    return {
        actor: bar,
        setActive: sync,
        getActive: () => current,
        setLabel: (id, text) => {
            const lbl = labels.get(id);
            if (lbl)
                lbl.text = text ?? '';
        },
        setIcon: (id, gicon, iconName = null) => {
            const ic = icons.get(id);
            if (!ic) return;
            if (gicon)
                ic.gicon = gicon;
            else if (iconName)
                ic.icon_name = iconName;
        },
        getButton: id => buttons.get(id) ?? null,
    };
}

/**
 * Rodapé unificado de 28px: status dots discretos à esquerda, hint no hover ao centro, ícones à direita.
 */
export function makeActionFooter({extraClass = ''} = {}) {
    const bar = new St.BoxLayout({
        x_expand: true,
        style_class: extraClass ? `sd-footer ${extraClass}` : 'sd-footer',
    });
    const leftBox = new St.BoxLayout({
        style_class: 'sd-footer-dots',
        y_align: Clutter.ActorAlign.CENTER,
    });
    const hintLbl = new FlexDetailLabel({
        text: '',
        style_class: 'sd-footer-hint',
        x_expand: true,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        visible: false,
    });
    hintLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    const rightBox = new St.BoxLayout({
        style_class: 'sd-footer-actions',
        x_expand: true,
        x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.CENTER,
        visible: false,
    });

    bar.add_child(leftBox);
    bar.add_child(hintLbl);
    bar.add_child(rightBox);

    const setHint = (text, prev = null) => {
        if (text) {
            hintLbl.text = text;
            hintLbl.visible = true;
            rightBox.x_expand = false;
        } else if (!prev || hintLbl.text === prev) {
            hintLbl.text = '';
            hintLbl.visible = false;
            rightBox.x_expand = true;
        }
    };

    bar.connect('notify::mapped', () => {
        if (!bar.mapped)
            setHint(null);
    });

    return {
        actor: bar,
        leftBox,
        rightBox,
        setHint,
        setDots(dots) {
            leftBox.destroy_all_children();
            for (const d of dots) {
                const item = new St.BoxLayout({
                    style_class: 'sd-footer-dot-item',
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const dot = new St.Widget({
                    style_class: `sd-footer-dot${d.tone ? ` sd-footer-dot-${d.tone}` : ''}`,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                item.add_child(dot);
                item.add_child(new St.Label({
                    text: d.label,
                    style_class: 'sd-footer-dot-lbl',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                leftBox.add_child(item);
            }
        },
        addAction(iconName, label, onClick, opts = {}) {
            const btn = makeIconButton(iconName, label, onClick, {
                ...opts,
                extraClass: `sd-footer-ico-btn${opts.extraClass ? ` ${opts.extraClass}` : ''}`,
                onHover: setHint,
            });
            rightBox.add_child(btn);
            rightBox.visible = true;
            return btn;
        },
    };
}

export const MenuCard = GObject.registerClass({
    Signals: {'switch-clicked': {}, 'refresh-clicked': {}},
}, class MenuCard extends St.BoxLayout {
    _init({iconName = 'dialog-information-symbolic', title = '', detail = '',
        withSwitch = false, withRefresh = false} = {}) {
        super._init({style_class: 'meny-card', x_expand: true});

        this._realDetail = detail || '';
        this._hoverHint = null;
        this._actionCount = 0;

        this._icon = new St.Icon({
            icon_name: iconName,
            icon_size: 16,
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

        // Cabeçalho slim de 1 linha: Título + detalhe/hint inline
        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'meny-card-text',
        });
        this._textBox = text;

        this._title = new St.Label({
            text: title,
            style_class: 'meny-card-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._detailSep = new St.Label({
            text: '·',
            style_class: 'meny-card-sep',
            y_align: Clutter.ActorAlign.CENTER,
            visible: !!this._realDetail,
        });

        this._detail = new FlexDetailLabel({
            text: this._realDetail,
            style_class: 'meny-card-detail',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: !!this._realDetail,
        });
        this._detail.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        text.add_child(this._title);
        text.add_child(this._detailSep);
        text.add_child(this._detail);
        this.add_child(text);

        // Slot opcional para filtro segmentado inline (ex.: 7d | Hoje)
        this._inlineSlot = new St.BoxLayout({
            style_class: 'meny-card-inline-slot',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this.add_child(this._inlineSlot);

        this._actionsBox = new St.BoxLayout({
            style_class: 'meny-card-actions',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._actionsBox);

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
            this._actionsBox.add_child(btn);
        }

        if (withRefresh) {
            this._actionCount++;
            const refresh = makeIconButton(
                'view-refresh-symbolic',
                'Atualizar',
                () => this.emit('refresh-clicked'),
                {onHover: (t, p) => this._setHoverHint(t, p)}
            );
            this._actionsBox.add_child(refresh);
        }

        // Limpa qualquer hover-hint pendente quando o popup fecha ou é ocultado
        this.connect('notify::mapped', () => {
            if (!this.mapped && this._hoverHint)
                this._setHoverHint(null);
        });
    }

    _syncDetailLabel() {
        const shown = this._hoverHint ?? this._realDetail;
        this._detail.text = shown || '';
        const has = !!shown;
        this._detail.visible = has;
        this._detailSep.visible = has && !!this._title.text;
        if (this._hoverHint)
            this._detail.add_style_class_name('meny-card-detail-hint');
        else
            this._detail.remove_style_class_name('meny-card-detail-hint');
    }

    _setHoverHint(text, prev = null) {
        if (text) {
            this._hoverHint = text;
            this._syncDetailLabel();
        } else if (!prev || this._hoverHint === prev) {
            this._hoverHint = null;
            this._syncDetailLabel();
        }
    }

    /** Insere um controle segmentado compacto inline no cabeçalho. */
    setInlineSegmented(items, {activeId = undefined, onChange = null} = {}) {
        this._inlineSlot.destroy_all_children();
        const seg = makeSegmentedBar(items, {
            activeId,
            onChange,
            compact: true,
            onHover: (t, p) => this._setHoverHint(t, p),
        });
        this._inlineSlot.add_child(seg.actor);
        this._inlineSlot.visible = true;
        return seg;
    }

    /** Botão circular só com ícone, à direita do cabeçalho, com hover-hint automático. */
    addAction(iconName, accessible, cb, {extraClass = '', active = false} = {}) {
        this._actionCount++;
        const b = makeIconButton(iconName, accessible, () => cb(b), {
            extraClass,
            active,
            onHover: (t, p) => this._setHoverHint(t, p),
        });
        this._actionsBox.add_child(b);
        return b;
    }

    /** Botão-ícone de estado (toggle) à direita do cabeçalho. */
    addToggleAction(iconName, accessible, initialActive, cb) {
        const b = this.addAction(iconName, accessible, () => cb(b), {active: initialActive});
        b.setActive = on => {
            if (on)
                b.add_style_class_name('sd-card-ico-btn-on');
            else
                b.remove_style_class_name('sd-card-ico-btn-on');
        };
        return b;
    }

    /** Modo compacto (applets dinâmicos): oculta título mantendo apenas os botões de ação, se houver. */
    setCompactHeader(compact) {
        if (compact) {
            if (this._actionCount <= 0 && !this._inlineSlot.visible) {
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
        this._syncDetailLabel();
    }

    setDetail(text) {
        this._realDetail = text ?? '';
        this._syncDetailLabel();
    }

    setSwitch(state) {
        if (this._switch)
            this._switch.state = !!state;
    }

    /**
     * Espelha um toggle do GNOME (título, subtítulo, ícone, estado) e faz o
     * interruptor do cartão acionar o toggle.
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
