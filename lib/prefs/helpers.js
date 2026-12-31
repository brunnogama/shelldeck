import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

// Escapa '&', '<' e '>' pois Adw.PreferencesGroup e Adw.ActionRow interpretam Pango markup
export function escMarkup(s) {
    return s ? GLib.markup_escape_text(String(s), -1) : '';
}

export function stripAccents(s) {
    return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function unescapeMarkup(s) {
    return String(s || '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

export function normalizeAccelerator(raw) {
    const val = String(raw || '').trim();
    if (!val)
        return '';
    try {
        const [ok, keyval, mods] = Gtk.accelerator_parse(val);
        if (!ok || !keyval)
            return val.toLowerCase();
        return Gtk.accelerator_name(keyval, mods) || val;
    } catch (_e) {
        return val.toLowerCase();
    }
}

export function formatAcceleratorLabel(raw) {
    const val = String(raw || '').trim();
    if (!val)
        return 'Desativado';
    try {
        const [ok, keyval, mods] = Gtk.accelerator_parse(val);
        if (ok && keyval)
            return Gtk.accelerator_get_label(keyval, mods) || val;
    } catch (_e) {}
    return val;
}

// Registro por janela para rastrear conflitos de atalhos e chaves de cada página
let _activeRegistry = null;

export function setActiveShortcutRegistry(registry) {
    _activeRegistry = registry;
}

export class ShortcutRegistry {
    constructor(settings, window) {
        this._settings = settings;
        this._entries = []; // {key, title, row, badge, sigId}
        this._listeners = new Set();
        this._destroyed = false;

        if (window) {
            window.connect('destroy', () => {
                this._destroyed = true;
                for (const e of this._entries) {
                    if (e.sigId) {
                        try { this._settings.disconnect(e.sigId); } catch (_err) {}
                        e.sigId = 0;
                    }
                }
                this._entries = [];
                this._listeners.clear();
            });
        }
    }

    register(key, title, row, badge) {
        if (this._destroyed)
            return;
        const entry = {key, title, row, badge, sigId: 0};
        entry.sigId = this._settings.connect(`changed::${key}`, () => this.refresh());
        this._entries.push(entry);
        this.refresh();
    }

    onChange(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    getEntries() {
        return this._entries.map(e => {
            const raw = (this._settings.get_strv(e.key)?.[0] || '').trim();
            return {
                key: e.key,
                title: e.title,
                row: e.row,
                raw,
                norm: normalizeAccelerator(raw),
                label: formatAcceleratorLabel(raw),
            };
        });
    }

    getConflicts() {
        const byNorm = new Map();
        for (const item of this.getEntries()) {
            if (!item.norm)
                continue;
            let list = byNorm.get(item.norm);
            if (!list) {
                list = [];
                byNorm.set(item.norm, list);
            }
            list.push(item);
        }
        const conflicts = new Map();
        for (const [norm, list] of byNorm.entries()) {
            if (list.length > 1)
                conflicts.set(norm, list);
        }
        return conflicts;
    }

    refresh() {
        if (this._destroyed)
            return;
        const conflicts = this.getConflicts();
        for (const e of this._entries) {
            const raw = (this._settings.get_strv(e.key)?.[0] || '').trim();
            const norm = normalizeAccelerator(raw);
            const group = norm ? conflicts.get(norm) : null;
            const others = group ? group.filter(x => x.key !== e.key) : [];
            if (e.badge) {
                if (others.length > 0) {
                    const names = others.map(x => x.title).join(', ');
                    e.badge.visible = true;
                    e.badge.tooltip_text = `Conflito de atalho (${formatAcceleratorLabel(raw)}) com: ${names}`;
                    e.row?.add_css_class('sd-shortcut-conflict');
                } else {
                    e.badge.visible = false;
                    e.badge.tooltip_text = '';
                    e.row?.remove_css_class('sd-shortcut-conflict');
                }
            }
        }
        for (const fn of this._listeners) {
            try { fn(conflicts); } catch (_err) {}
        }
    }
}

export function addSearchKeywords(widget, keywords) {
    if (!widget || !keywords)
        return widget;
    const prev = widget._sdKeywords || '';
    widget._sdKeywords = prev ? `${prev} ${keywords}` : String(keywords);
    return widget;
}

export function registerPageKey(page, key) {
    if (!page || !key)
        return;
    if (!page._sdKeys)
        page._sdKeys = new Set();
    page._sdKeys.add(key);
}

export function shortcutRow(settings, key, title, subtitle = '', presets = []) {
    const cur = (settings.get_strv(key)?.[0] || '').trim();
    const row = new Adw.EntryRow({
        title: escMarkup(title),
        text: cur,
        show_apply_button: true,
    });
    row._sdKey = key;
    addSearchKeywords(row, `atalho shortcut tecla ${key} ${subtitle || ''}`);
    if (subtitle)
        row.set_tooltip_text(subtitle);

    const applyVal = raw => {
        const val = (raw || '').trim();
        if (!val) {
            row.remove_css_class('error');
            settings.set_strv(key, []);
            return;
        }
        try {
            const [ok, keyval] = Gtk.accelerator_parse(val);
            if (!ok || !keyval) {
                row.add_css_class('error');
                return;
            }
        } catch (_e) {}
        row.remove_css_class('error');
        const extras = (settings.get_strv(key) || []).slice(1).filter(x => x && x !== val);
        settings.set_strv(key, [val, ...extras]);
    };
    row.connect('apply', () => applyVal(row.text));
    row.connect('changed', () => row.remove_css_class('error'));

    // Mantém texto sincronizado se o atalho for alterado/resetado externamente
    const syncSig = settings.connect(`changed::${key}`, () => {
        const next = (settings.get_strv(key)?.[0] || '').trim();
        if (row.text !== next)
            row.text = next;
    });
    row.connect('destroy', () => {
        try { settings.disconnect(syncSig); } catch (_e) {}
    });

    // Badge de conflito automático
    const conflictBadge = new Gtk.Image({
        icon_name: 'dialog-warning-symbolic',
        valign: Gtk.Align.CENTER,
        visible: false,
    });
    conflictBadge.add_css_class('warning');
    conflictBadge.add_css_class('sd-conflict-badge');
    row.add_suffix(conflictBadge);

    if (_activeRegistry)
        _activeRegistry.register(key, title, row, conflictBadge);

    if (presets.length) {
        const menu = new Gio.Menu();
        const grp = new Gio.SimpleActionGroup();
        presets.forEach(([accel, label], i) => {
            const act = new Gio.SimpleAction({name: `p${i}`});
            act.connect('activate', () => {
                row.text = accel;
                applyVal(accel);
            });
            grp.add_action(act);
            menu.append(label, `sc.p${i}`);
        });
        row.insert_action_group('sc', grp);
        const btn = new Gtk.MenuButton({
            icon_name: 'go-down-symbolic',
            valign: Gtk.Align.CENTER,
            menu_model: menu,
            tooltip_text: 'Escolher atalho pronto',
        });
        btn.add_css_class('flat');
        row.add_suffix(btn);
    }
    return row;
}

export function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title: escMarkup(title), subtitle: escMarkup(subtitle)});
    row._sdKey = key;
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title: escMarkup(title), subtitle: escMarkup(subtitle),
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step, page_increment: step * 5}),
    });
    row._sdKey = key;
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export function comboRow(settings, key, title, options, subtitle = '') {
    const values = options.map(o => o[0]);
    const row = new Adw.ComboRow({
        title: escMarkup(title), subtitle: escMarkup(subtitle),
        model: Gtk.StringList.new(options.map(o => o[1])),
    });
    row._sdKey = key;
    const syncFromSettings = () => {
        const cur = settings.get_string(key);
        const idx = Math.max(0, values.indexOf(cur));
        if (row.selected !== idx)
            row.selected = idx;
    };
    syncFromSettings();
    row.connect('notify::selected', () => {
        const v = values[row.selected];
        if (v !== undefined && settings.get_string(key) !== v)
            settings.set_string(key, v);
    });
    const sig = settings.connect(`changed::${key}`, syncFromSettings);
    row.connect('destroy', () => {
        try { settings.disconnect(sig); } catch (_e) {}
    });
    return row;
}

// Reúne várias páginas (como as do Blur my Shell) em uma única página com
// subtítulos, para o menu lateral não ficar cheio de itens de um só recurso.
export function mergePages(pages, title, icon) {
    const out = new Adw.PreferencesPage({title, icon_name: icon});
    const findGroups = w => {
        const res = [];
        for (let c = w.get_first_child?.(); c; c = c.get_next_sibling?.()) {
            if (c instanceof Adw.PreferencesGroup) res.push(c);
            else res.push(...findGroups(c));
        }
        return res;
    };
    for (const page of pages) {
        const groups = findGroups(page);
        if (!groups.length) continue;
        // título da sub-página como cabeçalho de seção quando há mais de uma
        if (pages.length > 1)
            out.add(new Adw.PreferencesGroup({title: escMarkup(page.title || '')}));
        for (const g of groups) {
            page.remove(g);
            out.add(g);
        }
    }
    return out;
}

export function newPage(host, title, icon, keywords = '') {
    const page = new Adw.PreferencesPage({title, icon_name: icon});
    page._sdKeys = new Set();
    if (keywords)
        addSearchKeywords(page, keywords);
    host.add(page);
    return page;
}

export function newGroup(page, title, description = '', keywords = '') {
    const g = new Adw.PreferencesGroup({
        title: escMarkup(title),
        description: escMarkup(description),
    });
    if (keywords)
        addSearchKeywords(g, keywords);

    // Intercepta g.add para registrar automaticamente as chaves GSettings na página
    const origAdd = g.add.bind(g);
    g.add = widget => {
        if (widget?._sdKey)
            registerPageKey(page, widget._sdKey);
        return origAdd(widget);
    };

    page.add(g);
    return g;
}
