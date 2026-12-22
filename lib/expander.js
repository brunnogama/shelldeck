// Seção recolhível para os menus: cabeçalho clicável (ícone, título, resumo e seta) e conteúdo que abre/fecha.
import Clutter from 'gi://Clutter';
import St from 'gi://St';

export function makeExpander(title0, iconName, {open = false} = {}) {
    const actor = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'meny-expander'});
    const headRow = new St.BoxLayout({x_expand: true, style_class: 'meny-expander-line'});
    const header = new St.Button({style_class: 'meny-expander-head', can_focus: true, x_expand: true});
    const row = new St.BoxLayout({x_expand: true, style_class: 'meny-expander-row'});
    if (iconName)
        row.add_child(new St.Icon({icon_name: iconName, icon_size: 16, y_align: Clutter.ActorAlign.CENTER}));
    const title = new St.Label({text: title0, style_class: 'casa-name', y_align: Clutter.ActorAlign.CENTER});
    row.add_child(title);
    const detail = new St.Label({text: '', style_class: 'casa-state', x_expand: true, x_align: Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.CENTER});
    row.add_child(detail);
    const arrow = new St.Icon({icon_name: 'pan-end-symbolic', icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
    row.add_child(arrow);
    header.set_child(row);
    const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true,
        style_class: 'meny-expander-content', visible: false});
    header.x_expand = true;
    headRow.add_child(header);
    actor.add_child(headRow);
    actor.add_child(content);

    const api = {
        actor, content,
        setDetail: t => (detail.text = t ?? ''),
        setTitle: t => (title.text = t ?? ''),
        /** Botão só com ícone, à direita da linha do cabeçalho (ex.: buscar redes, configurações). */
        addAction: (iconName, accessible, cb) => {
            const b = new St.Button({style_class: 'meny-expander-action', can_focus: true, accessible_name: accessible,
                y_align: Clutter.ActorAlign.CENTER, child: new St.Icon({icon_name: iconName, icon_size: 16})});
            b.connect('clicked', () => cb());
            headRow.add_child(b);
            return b;
        },
        onChange: null,
        setOpen: v => {
            if (content.visible === v && api._init)
                return;
            content.visible = v;
            arrow.icon_name = v ? 'pan-down-symbolic' : 'pan-end-symbolic';
            api.onChange?.(v);
        },
        get isOpen() {
            return content.visible;
        },
    };
    header.connect('clicked', () => api.setOpen(!content.visible));
    api.setOpen(open);
    api._init = true;
    return api;
}
