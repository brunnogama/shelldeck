// Linhas com interruptor para os menus dos applets (título, detalhe opcional, switch).
import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

export function switchRow(label, onToggle, detail = '') {
    const row = new St.BoxLayout({style_class: 'meny-profiles meny-switch-row', x_expand: true});
    const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER});
    col.add_child(new St.Label({text: label}));
    const sub = new St.Label({text: detail, style_class: 'casa-state', visible: !!detail});
    col.add_child(sub);
    row.add_child(col);
    const sw = new PopupMenu.Switch(false);
    const btn = new St.Button({style_class: 'meny-card-switch', can_focus: true, child: sw, y_align: Clutter.ActorAlign.CENTER});
    btn.connect('clicked', () => onToggle(!sw.state));
    row.add_child(btn);
    return {
        actor: row,
        set: on => { sw.state = !!on; },
        setDetail: t => { sub.text = t; sub.visible = !!t; },
    };
}
