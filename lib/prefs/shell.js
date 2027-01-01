import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {
    ShortcutRegistry,
    setActiveShortcutRegistry,
    stripAccents,
    unescapeMarkup,
} from './helpers.js';

const PREFS_CSS = `
@keyframes sd-hit-pulse {
    0%   { background-color: alpha(@accent_bg_color, 0.30); }
    65%  { background-color: alpha(@accent_bg_color, 0.16); }
    100% { background-color: transparent; }
}
.sd-search-hit {
    animation: sd-hit-pulse 1.5s ease-out 1;
    border-radius: 10px;
}
.sd-conflict-badge {
    color: @warning_color;
    margin-right: 4px;
}
.sd-shortcut-conflict {
    box-shadow: inset 3px 0 0 @warning_color;
}
.sd-modified-dot {
    min-width: 7px;
    min-height: 7px;
    border-radius: 99px;
    background-color: @accent_bg_color;
}
.sd-section-header {
    font-size: 0.78em;
    font-weight: 700;
    letter-spacing: 0.04em;
    opacity: 0.62;
}
`;

/**
 * Sincroniza os botões de janela (minimizar, fechar, maximizar) dos HeaderBars
 * do NavigationSplitView com `org.gnome.desktop.wm.preferences -> button-layout`,
 * garantindo aparência e ordem 100% idênticas ao resto do sistema.
 */
function bindSystemWindowButtons(window, split, sideHeader, contentHeader) {
    let wmSettings = null;
    try {
        wmSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
    } catch (_e) {
        return;
    }

    const applyLayout = () => {
        const raw = wmSettings.get_string('button-layout') || ':minimize,close';
        const parts = raw.split(':');
        const leftRaw = (parts[0] || '').trim();
        const rightRaw = (parts[1] ?? '').trim();

        // Remove tokens de menu de ícone que não são botões de controle de janela em Libadwaita
        const cleanSide = s => s
            .split(',')
            .map(t => t.trim())
            .filter(t => t && t !== 'appmenu' && t !== 'icon' && t !== 'menu')
            .join(',');

        const leftBtns = cleanSide(leftRaw);
        const rightBtns = cleanSide(rightRaw);
        const collapsed = Boolean(split.collapsed);

        if (collapsed) {
            contentHeader.decoration_layout = `${leftBtns}:${rightBtns}`;
            contentHeader.show_start_title_buttons = Boolean(leftBtns);
            contentHeader.show_end_title_buttons = Boolean(rightBtns);
            sideHeader.decoration_layout = `${leftBtns}:${rightBtns}`;
            sideHeader.show_start_title_buttons = Boolean(leftBtns);
            sideHeader.show_end_title_buttons = Boolean(rightBtns);
        } else {
            sideHeader.decoration_layout = `${leftBtns}:`;
            sideHeader.show_start_title_buttons = Boolean(leftBtns);
            sideHeader.show_end_title_buttons = false;

            contentHeader.decoration_layout = `:${rightBtns}`;
            contentHeader.show_start_title_buttons = false;
            contentHeader.show_end_title_buttons = Boolean(rightBtns);
        }
    };

    applyLayout();
    const wmSig = wmSettings.connect('changed::button-layout', applyLayout);
    const colSig = split.connect('notify::collapsed', applyLayout);

    window.connect('destroy', () => {
        try { wmSettings.disconnect(wmSig); } catch (_e) {}
        try { split.disconnect(colSig); } catch (_e) {}
    });
}

function scrollAndHighlightWidget(widget, timers) {
    if (!widget)
        return;

    // Expande qualquer Adw.ExpanderRow ancestral fechado antes de calcular bounds
    try {
        let anc = widget.get_parent?.();
        while (anc) {
            if (anc instanceof Adw.ExpanderRow && !anc.expanded)
                anc.expanded = true;
            anc = anc.get_parent?.();
        }
    } catch (_e) {}

    let attempts = 0;
    const tryScroll = () => {
        attempts++;
        try {
            let sc = widget.get_parent?.();
            while (sc && !(sc instanceof Gtk.ScrolledWindow))
                sc = sc.get_parent?.();

            let scrolled = false;
            if (sc) {
                const vadj = sc.get_vadjustment();
                const viewport = sc.get_child();
                if (vadj && viewport && typeof widget.compute_bounds === 'function') {
                    const [ok, rect] = widget.compute_bounds(viewport);
                    if (ok && rect.get_height() > 0) {
                        const targetY = Math.max(0, rect.get_y() - 96);
                        vadj.set_value(Math.min(targetY, Math.max(0, vadj.get_upper() - vadj.get_page_size())));
                        scrolled = true;
                    }
                }
            }

            if (!scrolled && attempts < 4) {
                const retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
                    timers?.delete(retryId);
                    tryScroll();
                    return GLib.SOURCE_REMOVE;
                });
                timers?.add(retryId);
                return;
            }

            widget.grab_focus();
            widget.remove_css_class('sd-search-hit');
            widget.add_css_class('sd-search-hit');
            const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1600, () => {
                timers?.delete(tid);
                try { widget.remove_css_class('sd-search-hit'); } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            });
            timers?.add(tid);
        } catch (_e) {}
    };

    const initId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
        timers?.delete(initId);
        tryScroll();
        return GLib.SOURCE_REMOVE;
    });
    timers?.add(initId);
}

/**
 * Constrói o shell redesenhado das Configurações do ShellDeck:
 * - Sidebar granular com seções bem definidas e busca global com ranking + breadcrumbs
 * - Botões de janela 100% nativos (lidos de button-layout do sistema)
 * - Botão "Restaurar padrão" por página com confirmação
 * - Indicador de páginas com opções modificadas + detector de conflitos de atalho
 */
export function buildPrefsShell(window, settings) {
    // Injeta CSS leve da janela de preferências com limpeza no destroy
    const provider = new Gtk.CssProvider();
    provider.load_from_string(PREFS_CSS);
    const display = Gdk.Display.get_default();
    if (display)
        Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

    const shortcutRegistry = new ShortcutRegistry(settings, window);
    setActiveShortcutRegistry(shortcutRegistry);

    const stack = new Gtk.Stack({
        transition_type: Gtk.StackTransitionType.CROSSFADE,
        transition_duration: 140,
        hexpand: true,
        vexpand: true,
    });
    const title = new Adw.WindowTitle({title: '', subtitle: ''});

    const list = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
    list.add_css_class('navigation-sidebar');

    const searchList = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.SINGLE,
        activate_on_single_click: true,
    });
    searchList.add_css_class('navigation-sidebar');

    const appletsList = new Gtk.ListBox({selection_mode: Gtk.SelectionMode.SINGLE});
    appletsList.add_css_class('navigation-sidebar');

    // Cabeçalho do submenu Applets com voltar + filtro rápido
    const appletsBackBtn = new Gtk.Button({
        halign: Gtk.Align.START,
        margin_start: 8,
        margin_end: 8,
        margin_top: 4,
        margin_bottom: 4,
    });
    appletsBackBtn.add_css_class('flat');
    const backBox = new Gtk.Box({spacing: 6});
    backBox.append(new Gtk.Image({icon_name: 'go-previous-symbolic'}));
    backBox.append(new Gtk.Label({label: 'Voltar · Applets'}));
    appletsBackBtn.set_child(backBox);

    const appletsFilterEntry = new Gtk.SearchEntry({
        placeholder_text: 'Filtrar applets…',
        hexpand: true,
        margin_start: 10,
        margin_end: 10,
        margin_top: 4,
        margin_bottom: 6,
    });

    const appletsPane = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, vexpand: true});
    appletsPane.append(appletsBackBtn);
    appletsPane.append(appletsFilterEntry);
    appletsPane.append(new Gtk.Separator({orientation: Gtk.Orientation.HORIZONTAL}));
    appletsPane.append(new Gtk.ScrolledWindow({
        hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: appletsList,
    }));

    const sideStack = new Gtk.Stack({
        transition_type: Gtk.StackTransitionType.SLIDE_LEFT_RIGHT,
        transition_duration: 180,
        vexpand: true,
    });
    sideStack.add_named(new Gtk.ScrolledWindow({
        hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: list,
    }), 'nav');
    sideStack.add_named(appletsPane, 'applets');
    sideStack.add_named(new Gtk.ScrolledWindow({
        hscrollbar_policy: Gtk.PolicyType.NEVER, vexpand: true, child: searchList,
    }), 'search');

    appletsBackBtn.connect('clicked', () => {
        appletsFilterEntry.text = '';
        sideStack.set_visible_child_name('nav');
    });

    const searchEntry = new Gtk.SearchEntry({
        placeholder_text: 'Buscar configuração… (Ctrl+F)',
        hexpand: true,
        margin_start: 10,
        margin_end: 10,
        margin_top: 4,
        margin_bottom: 6,
    });

    const sideHeader = new Adw.HeaderBar();
    sideHeader.set_title_widget(new Adw.WindowTitle({title: 'ShellDeck', subtitle: 'Configurações'}));
    const sideView = new Adw.ToolbarView();
    sideView.add_top_bar(sideHeader);
    sideView.add_top_bar(searchEntry);
    sideView.set_content(sideStack);

    // Cabeçalho do conteúdo: título + botão Restaurar padrão (sem maxBtn manual!)
    const contentHeader = new Adw.HeaderBar();
    contentHeader.set_title_widget(title);

    const resetBtn = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Restaurar opções desta página para o padrão',
        valign: Gtk.Align.CENTER,
        visible: false,
    });
    resetBtn.add_css_class('flat');
    contentHeader.pack_end(resetBtn);

    const contentView = new Adw.ToolbarView();
    contentView.add_top_bar(contentHeader);
    contentView.set_content(stack);

    const split = new Adw.NavigationSplitView({
        min_sidebar_width: 248,
        max_sidebar_width: 320,
        sidebar_width_fraction: 0.27,
        sidebar: new Adw.NavigationPage({title: 'ShellDeck', child: sideView}),
        content: new Adw.NavigationPage({title: 'Configurações', child: contentView}),
    });

    // Breakpoint responsivo: colapsa a sidebar automaticamente em janelas estreitas
    try {
        if (typeof Adw.Breakpoint === 'function' && typeof Adw.BreakpointCondition?.parse === 'function') {
            const bp = new Adw.Breakpoint({
                condition: Adw.BreakpointCondition.parse('max-width: 680sp'),
            });
            bp.add_setter(split, 'collapsed', true);
            window.add_breakpoint(bp);
        }
    } catch (_e) {}

    // Sincroniza exatamente com os botões de janela configurados no sistema
    bindSystemWindowButtons(window, split, sideHeader, contentHeader);

    // Atalho Ctrl+F na janela foca a busca global
    const keyCtl = new Gtk.EventControllerKey();
    keyCtl.connect('key-pressed', (_c, keyval, _kc, state) => {
        if ((state & Gdk.ModifierType.CONTROL_MASK) !== 0 &&
            (keyval === Gdk.KEY_f || keyval === Gdk.KEY_F)) {
            searchEntry.grab_focus();
            searchEntry.select_region(0, -1);
            return true;
        }
        return false;
    });
    window.add_controller(keyCtl);

    let firstSection = null;
    list.set_header_func((row, before) => {
        if (!before || before._section !== row._section) {
            const label = new Gtk.Label({label: String(row._section || '').toUpperCase(), xalign: 0});
            label.add_css_class('sd-section-header');
            label.set_margin_top(row._section === firstSection ? 8 : 16);
            label.set_margin_bottom(4);
            label.set_margin_start(12);
            row.set_header(label);
        } else {
            row.set_header(null);
        }
    });

    let count = 0;
    const rows = [];
    const pageMeta = [];
    const metaByName = new Map();
    let searchIndex = [];
    let currentPageMeta = null;

    const getModifiedKeys = pm => {
        if (!pm?.page?._sdKeys || !pm.page._sdKeys.size)
            return [];
        const mod = [];
        for (const k of pm.page._sdKeys) {
            try {
                if (settings.get_user_value(k) !== null)
                    mod.push(k);
            } catch (_e) {}
        }
        return mod;
    };

    const refreshResetButton = () => {
        const pm = currentPageMeta;
        if (!pm?.page?._sdKeys || !pm.page._sdKeys.size) {
            resetBtn.visible = false;
            return;
        }
        const mod = getModifiedKeys(pm);
        resetBtn.visible = true;
        resetBtn.sensitive = mod.length > 0;
        resetBtn.tooltip_text = mod.length > 0
            ? `Restaurar ${mod.length} ${mod.length === 1 ? 'opção modificada' : 'opções modificadas'} nesta página`
            : 'Todas as opções desta página já estão no padrão';
    };

    const refreshModifiedIndicators = () => {
        for (const pm of pageMeta) {
            if (pm.modDot)
                pm.modDot.visible = getModifiedKeys(pm).length > 0;
        }
        refreshResetButton();
    };

    const activeTimers = new Set();
    const settingsChangedSig = settings.connect('changed', () => refreshModifiedIndicators());
    window.connect('destroy', () => {
        for (const id of activeTimers) {
            try { GLib.source_remove(id); } catch (_e) {}
        }
        activeTimers.clear();
        try { settings.disconnect(settingsChangedSig); } catch (_e) {}
        if (display) {
            try { Gtk.StyleContext.remove_provider_for_display(display, provider); } catch (_e) {}
        }
        setActiveShortcutRegistry(null);
    });

    resetBtn.connect('clicked', () => {
        const pm = currentPageMeta;
        const mod = getModifiedKeys(pm);
        if (!mod.length)
            return;
        const dlg = new Adw.AlertDialog({
            heading: `Restaurar "${pm.pageTitle}"?`,
            body: `Isso vai redefinir ${mod.length} ${mod.length === 1 ? 'opção modificada' : 'opções modificadas'} desta seção para o valor padrão do ShellDeck.`,
        });
        dlg.add_response('cancel', 'Cancelar');
        dlg.add_response('reset', 'Restaurar padrão');
        dlg.set_response_appearance('reset', Adw.ResponseAppearance.DESTRUCTIVE);
        dlg.set_default_response('cancel');
        dlg.set_close_response('cancel');
        dlg.connect('response', (_d, resp) => {
            if (resp !== 'reset')
                return;
            for (const k of mod) {
                try { settings.reset(k); } catch (_e) {}
            }
            refreshModifiedIndicators();
        });
        dlg.present(window);
    });

    const collectWidgets = (widget, pageInfo, groupTitle = '', groupKeywords = '') => {
        if (!widget || widget._sdSkipWidgetIndex)
            return;
        if (widget instanceof Adw.PreferencesGroup) {
            const gt = unescapeMarkup(widget.title || '');
            const gd = unescapeMarkup(widget.description || '');
            const gk = widget._sdKeywords || '';
            if (gt) {
                searchIndex.push({
                    ...pageInfo,
                    title: gt,
                    titleNorm: stripAccents(gt),
                    breadcrumb: `${pageInfo.section} › ${pageInfo.pageTitle}`,
                    sub: gd || `${pageInfo.section} › ${pageInfo.pageTitle}`,
                    hay: stripAccents(`${gt} ${gd} ${gk} ${pageInfo.pageTitle} ${pageInfo.section} ${pageInfo.pageKeywords}`),
                    widget,
                    kind: 'group',
                });
            }
            for (let c = widget.get_first_child(); c; c = c.get_next_sibling())
                collectWidgets(c, pageInfo, gt, gk);
            return;
        }
        if (widget instanceof Adw.PreferencesRow) {
            const rt = unescapeMarkup(widget.title || '');
            const rs = typeof widget.subtitle === 'string' ? unescapeMarkup(widget.subtitle) : '';
            const rk = `${widget._sdKeywords || ''} ${widget._sdKey || ''}`;
            if (rt) {
                const crumb = groupTitle
                    ? `${pageInfo.section} › ${pageInfo.pageTitle} › ${groupTitle}`
                    : `${pageInfo.section} › ${pageInfo.pageTitle}`;
                searchIndex.push({
                    ...pageInfo,
                    title: rt,
                    titleNorm: stripAccents(rt),
                    breadcrumb: crumb,
                    sub: rs || crumb,
                    hay: stripAccents(`${rt} ${rs} ${rk} ${groupTitle} ${groupKeywords} ${pageInfo.pageTitle} ${pageInfo.section} ${pageInfo.pageKeywords}`),
                    widget,
                    kind: 'row',
                });
            }
        }
        for (let c = widget.get_first_child?.(); c; c = c.get_next_sibling?.())
            collectWidgets(c, pageInfo, groupTitle, groupKeywords);
    };

    const activateMeta = (pm, focusWidget = null) => {
        if (!pm)
            return;
        currentPageMeta = pm;
        stack.set_visible_child_name(pm.name);
        title.title = pm.pageTitle;
        title.subtitle = pm.section;
        split.show_content = true;
        refreshResetButton();
        if (focusWidget)
            scrollAndHighlightWidget(focusWidget, activeTimers);
    };

    const openPageByRow = (navRow, focusWidget = null, keepSearch = false) => {
        if (!navRow)
            return;
        // Mantém a seleção sincronizada na lista correta mesmo com keepSearch=true
        if (navRow._isAppletRow) {
            appletsList.select_row(navRow);
            if (!keepSearch)
                sideStack.set_visible_child_name('applets');
        } else {
            list.select_row(navRow);
            if (!keepSearch)
                sideStack.set_visible_child_name('nav');
        }
        const pm = metaByName.get(navRow._name);
        activateMeta(pm, focusWidget);
    };

    let lastMatches = [];

    const updateSearch = () => {
        const raw = searchEntry.text.trim();
        if (!raw) {
            lastMatches = [];
            sideStack.set_visible_child_name(currentPageMeta?.navRow?._isAppletRow ? 'applets' : 'nav');
            return;
        }
        sideStack.set_visible_child_name('search');
        let child;
        while ((child = searchList.get_first_child()))
            searchList.remove(child);

        const normQuery = stripAccents(raw);
        const terms = normQuery.split(/\s+/).filter(Boolean);

        const scored = [];
        for (const it of searchIndex) {
            if (!terms.every(t => it.hay.includes(t)))
                continue;
            let score = 0;
            if (it.titleNorm === normQuery) score += 100;
            else if (it.titleNorm.startsWith(normQuery)) score += 60;
            else if (it.titleNorm.includes(normQuery)) score += 35;
            if (terms.every(t => it.titleNorm.includes(t))) score += 20;
            if (it.kind === 'page') score += 8;
            else if (it.kind === 'group') score += 4;
            scored.push({it, score});
        }
        scored.sort((a, b) => b.score - a.score);
        const matches = scored.slice(0, 45).map(s => s.it);
        lastMatches = matches;

        if (!matches.length) {
            const empty = new Gtk.Label({
                label: 'Nenhuma configuração encontrada',
                margin_top: 18,
                margin_bottom: 18,
                margin_start: 12,
                margin_end: 12,
            });
            empty.add_css_class('dim-label');
            searchList.append(new Gtk.ListBoxRow({activatable: false, selectable: false, child: empty}));
            return;
        }

        for (const m of matches) {
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 2,
                margin_top: 6,
                margin_bottom: 6,
                margin_start: 10,
                margin_end: 10,
            });
            const tLbl = new Gtk.Label({label: m.title, xalign: 0, ellipsize: 3});
            tLbl.add_css_class('heading');
            const sLbl = new Gtk.Label({label: m.breadcrumb, xalign: 0, ellipsize: 3});
            sLbl.add_css_class('caption');
            sLbl.add_css_class('dim-label');
            box.append(tLbl);
            box.append(sLbl);
            const r = new Gtk.ListBoxRow({child: box});
            r._match = m;
            searchList.append(r);
        }
    };

    searchEntry.connect('search-changed', updateSearch);
    searchEntry.connect('stop-search', () => { searchEntry.text = ''; });
    searchEntry.connect('activate', () => {
        if (lastMatches.length > 0)
            openPageByRow(lastMatches[0].navRow, lastMatches[0].widget, true);
    });
    // Seta para baixo na busca move o foco direto para a lista de resultados
    const searchKeyCtl = new Gtk.EventControllerKey();
    searchKeyCtl.connect('key-pressed', (_c, keyval) => {
        if (keyval === Gdk.KEY_Down && lastMatches.length > 0) {
            const firstRow = searchList.get_row_at_index(0);
            if (firstRow) {
                searchList.select_row(firstRow);
                firstRow.grab_focus();
                return true;
            }
        }
        return false;
    });
    searchEntry.add_controller(searchKeyCtl);

    // Seta para cima na primeira linha de resultados devolve foco à caixa de busca
    const searchListKeyCtl = new Gtk.EventControllerKey();
    searchListKeyCtl.connect('key-pressed', (_c, keyval) => {
        if (keyval === Gdk.KEY_Up) {
            const sel = searchList.get_selected_row();
            if (!sel || sel.get_index() === 0) {
                searchEntry.grab_focus();
                return true;
            }
        }
        return false;
    });
    searchList.add_controller(searchListKeyCtl);

    searchList.connect('row-activated', (_l, row) => {
        if (!row?._match)
            return;
        openPageByRow(row._match.navRow, row._match.widget, true);
    });

    const appletRows = [];
    let appletsEntryRow = null;
    let appletsCountLbl = null;

    appletsFilterEntry.connect('search-changed', () => {
        const q = stripAccents(appletsFilterEntry.text.trim());
        for (const r of appletRows) {
            r.visible = !q || stripAccents(r._title).includes(q);
        }
    });

    const ensureAppletsEntry = () => {
        if (appletsEntryRow)
            return;
        const box = new Gtk.Box({spacing: 10, margin_top: 8, margin_bottom: 8, margin_start: 8, margin_end: 8});
        box.append(new Gtk.Image({icon_name: 'view-grid-symbolic'}));
        box.append(new Gtk.Label({label: 'Todos os Applets', xalign: 0, hexpand: true, ellipsize: 3}));
        appletsCountLbl = new Gtk.Label({label: '0', xalign: 1});
        appletsCountLbl.add_css_class('caption');
        appletsCountLbl.add_css_class('dim-label');
        box.append(appletsCountLbl);
        box.append(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        appletsEntryRow = new Gtk.ListBoxRow({child: box, selectable: false});
        appletsEntryRow._section = 'Applets';
        appletsEntryRow._isAppletsLauncher = true;
        list.append(appletsEntryRow);
    };

    const shell = {
        section: 'ShellDeck',
        shortcutRegistry,
        addPage: page => {
            const clean = (page.title ?? '').replace(/^[♪⧉]\s*/, '') || 'Página';
            const name = `p${count++}`;
            stack.add_named(page, name);

            const box = new Gtk.Box({spacing: 10, margin_top: 7, margin_bottom: 7, margin_start: 8, margin_end: 8});
            box.append(page._sdGicon
                ? new Gtk.Image({gicon: page._sdGicon, pixel_size: 16})
                : new Gtk.Image({icon_name: page.icon_name || 'preferences-system-symbolic'}));
            box.append(new Gtk.Label({label: clean, xalign: 0, hexpand: true, ellipsize: 3}));
            const modDot = new Gtk.Box({valign: Gtk.Align.CENTER, visible: false});
            modDot.add_css_class('sd-modified-dot');
            modDot.set_tooltip_text('Contém opções personalizadas');
            box.append(modDot);

            const row = new Gtk.ListBoxRow({child: box});
            row._section = shell.section;
            row._name = name;
            row._title = clean;
            firstSection ??= shell.section;
            list.append(row);
            rows.push(row);

            const pm = {
                name,
                page,
                navRow: row,
                modDot,
                pageTitle: clean,
                title: clean,
                section: shell.section,
                pageKeywords: page._sdKeywords || '',
            };
            pageMeta.push(pm);
            metaByName.set(name, pm);
            return pm;
        },
        addAppletPage: page => {
            ensureAppletsEntry();
            const clean = (page.title ?? '').replace(/^[♪⧉]\s*/, '') || 'Applet';
            const name = `p${count++}`;
            stack.add_named(page, name);

            const box = new Gtk.Box({spacing: 10, margin_top: 7, margin_bottom: 7, margin_start: 8, margin_end: 8});
            box.append(page._sdGicon
                ? new Gtk.Image({gicon: page._sdGicon, pixel_size: 16})
                : new Gtk.Image({icon_name: page.icon_name || 'view-grid-symbolic'}));
            box.append(new Gtk.Label({label: clean, xalign: 0, hexpand: true, ellipsize: 3}));
            const modDot = new Gtk.Box({valign: Gtk.Align.CENTER, visible: false});
            modDot.add_css_class('sd-modified-dot');
            box.append(modDot);

            const row = new Gtk.ListBoxRow({child: box});
            row._section = 'Applets';
            row._name = name;
            row._title = clean;
            row._isAppletRow = true;
            appletsList.append(row);
            appletRows.push(row);
            if (appletsCountLbl)
                appletsCountLbl.label = String(appletRows.length);

            const pm = {
                name,
                page,
                navRow: row,
                modDot,
                pageTitle: clean,
                title: clean,
                section: 'Applets',
                pageKeywords: page._sdKeywords || '',
            };
            pageMeta.push(pm);
            metaByName.set(name, pm);
            return pm;
        },
        openPageForWidget: widget => {
            if (!widget)
                return;
            let p = widget;
            while (p && !(p instanceof Adw.PreferencesPage))
                p = p.get_parent?.();
            if (!p)
                return;
            const pm = pageMeta.find(m => m.page === p);
            if (pm)
                openPageByRow(pm.navRow, widget);
        },
        buildSearchIndex: () => {
            shortcutRegistry.refresh();
            searchIndex = [];
            for (const pm of pageMeta) {
                pm.pageKeywords = pm.page._sdKeywords || '';
                searchIndex.push({
                    ...pm,
                    titleNorm: stripAccents(pm.pageTitle),
                    breadcrumb: pm.section,
                    sub: pm.section,
                    hay: stripAccents(`${pm.pageTitle} ${pm.section} ${pm.pageKeywords}`),
                    widget: null,
                    kind: 'page',
                });
                if (!pm.page._sdSkipWidgetIndex)
                    collectWidgets(pm.page, pm);
            }
            refreshModifiedIndicators();
        },
        selectFirst: () => {
            if (rows[0])
                list.select_row(rows[0]);
        },
        selectPageByKey: key => {
            const norm = stripAccents(String(key || '').trim());
            if (!norm)
                return false;
            const pm = pageMeta.find(m =>
                stripAccents(m.pageTitle) === norm
                || stripAccents(m.pageTitle).includes(norm)
            );
            if (!pm)
                return false;
            openPageByRow(pm.navRow, null, false);
            return true;
        },
    };

    list.connect('row-activated', (_l, row) => {
        if (row?._isAppletsLauncher) {
            sideStack.set_visible_child_name('applets');
            if (appletRows[0] && !appletsList.get_selected_row())
                appletsList.select_row(appletRows[0]);
        }
    });

    list.connect('row-selected', (_l, row) => {
        if (!row || row._isAppletsLauncher)
            return;
        appletsList.unselect_all();
        activateMeta(metaByName.get(row._name));
    });

    appletsList.connect('row-selected', (_l, row) => {
        if (!row)
            return;
        list.unselect_all();
        activateMeta(metaByName.get(row._name));
    });

    try {
        window.set_content(split);
    } catch (e) {
        console.error(`[meny] menu lateral indisponível, usando abas: ${e.message}`);
        shell.addPage = page => window.add(page);
        shell.addAppletPage = page => window.add(page);
        shell.buildSearchIndex = () => {};
        shell.selectFirst = () => {};
        shell.openPageForWidget = () => {};
    }

    return shell;
}
