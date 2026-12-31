import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {escMarkup, newGroup, shortcutRow, spinRow, switchRow} from './helpers.js';

/**
 * Constrói a página "Atalhos & Conflitos":
 * - Configurações do Cheat Sheet de Atalhos (Item 26)
 * - Alerta em tempo real quando 2+ recursos do ShellDeck compartilham o mesmo atalho
 * - Lista consolidada de todos os atalhos registrados com navegação em 1 clique
 */
export function buildShortcutsOverviewPage(page, shell, settings) {
    const registry = shell.shortcutRegistry;
    if (!registry)
        return;

    // Os atalhos reais já são indexados em suas páginas de origem; evita duplicatas e widgets recriados na busca
    page._sdSkipWidgetIndex = true;

    if (settings) {
        const csGroup = newGroup(
            page,
            'Cheat Sheet de Atalhos Visíveis',
            'Exibe um painel translúcido com todos os atalhos ativos do ShellDeck e permite clicar para executar.',
            'cheat sheet super segurar atalhos ajuda'
        );
        csGroup.add(switchRow(settings, 'cheatsheet-enabled', 'Ativar Cheat Sheet de atalhos'));
        csGroup.add(shortcutRow(settings, 'cheatsheet-shortcut', 'Atalho para abrir / fechar o Cheat Sheet', '', [
            ['<Super><Shift>question', 'Super + Shift + ? (padrão)'],
            ['<Super>F1', 'Super + F1'],
        ]));
        csGroup.add(switchRow(settings, 'cheatsheet-super-hold-enabled', 'Abrir ao segurar a tecla Super',
            'Cancela imediatamente se outra tecla for pressionada (não interfere com Super+V, Super+K, etc.)'));
        csGroup.add(spinRow(settings, 'cheatsheet-super-hold-ms', 'Tempo segurando Super (ms)',
            'Duração antes de exibir o Cheat Sheet ao segurar Super', 500, 1800, 50));
    }

    const conflictGroup = newGroup(
        page,
        'Conflitos de Atalhos',
        'Atalhos duplicados entre recursos do ShellDeck aparecem aqui automaticamente.',
        'conflito duplicado atalho tecla shortcut aviso'
    );
    const listGroup = newGroup(
        page,
        'Todos os Atalhos do ShellDeck',
        'Clique em qualquer item para ir direto à configuração e editar o atalho.',
        'atalhos shortcuts teclado super ctrl alt'
    );

    let conflictRows = [];
    let allRows = [];

    const clearRows = (group, arr) => {
        for (const r of arr) {
            try { group.remove(r); } catch (_e) {}
        }
        arr.length = 0;
    };

    const rebuild = conflicts => {
        clearRows(conflictGroup, conflictRows);
        clearRows(listGroup, allRows);

        if (!conflicts || conflicts.size === 0) {
            const okRow = new Adw.ActionRow({
                title: 'Nenhum conflito detectado',
                subtitle: 'Todos os atalhos ativos do ShellDeck são únicos',
            });
            const okIcon = new Gtk.Image({
                icon_name: 'emblem-ok-symbolic',
                valign: Gtk.Align.CENTER,
            });
            okIcon.add_css_class('success');
            okRow.add_prefix(okIcon);
            conflictGroup.add(okRow);
            conflictRows.push(okRow);
        } else {
            for (const [_norm, items] of conflicts.entries()) {
                const accelLabel = items[0]?.label || '';
                const names = items.map(i => i.title).join(' · ');
                const r = new Adw.ActionRow({
                    title: escMarkup(`Conflito em ${accelLabel}`),
                    subtitle: escMarkup(names),
                    activatable: true,
                });
                const warnIcon = new Gtk.Image({
                    icon_name: 'dialog-warning-symbolic',
                    valign: Gtk.Align.CENTER,
                });
                warnIcon.add_css_class('warning');
                r.add_prefix(warnIcon);

                const goBtn = new Gtk.Button({
                    label: 'Corrigir',
                    valign: Gtk.Align.CENTER,
                });
                goBtn.add_css_class('flat');
                const target = items[0]?.row;
                goBtn.connect('clicked', () => shell.openPageForWidget(target));
                r.connect('activated', () => shell.openPageForWidget(target));
                r.add_suffix(goBtn);

                conflictGroup.add(r);
                conflictRows.push(r);
            }
        }

        const entries = registry.getEntries().sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
        for (const item of entries) {
            const isConflict = Boolean(item.norm && conflicts?.has(item.norm));
            const r = new Adw.ActionRow({
                title: escMarkup(item.title),
                subtitle: escMarkup(item.raw ? item.label : 'Desativado'),
                activatable: true,
            });
            if (isConflict) {
                const w = new Gtk.Image({
                    icon_name: 'dialog-warning-symbolic',
                    valign: Gtk.Align.CENTER,
                    tooltip_text: 'Atalho em conflito',
                });
                w.add_css_class('warning');
                r.add_prefix(w);
            }
            const pill = new Gtk.Label({
                label: item.label,
                valign: Gtk.Align.CENTER,
            });
            pill.add_css_class('caption');
            pill.add_css_class(item.raw ? (isConflict ? 'warning' : 'accent') : 'dim-label');
            r.add_suffix(pill);

            const arrow = new Gtk.Image({
                icon_name: 'go-next-symbolic',
                valign: Gtk.Align.CENTER,
            });
            arrow.add_css_class('dim-label');
            r.add_suffix(arrow);

            r.connect('activated', () => shell.openPageForWidget(item.row));
            listGroup.add(r);
            allRows.push(r);
        }
    };

    registry.onChange(rebuild);
    // Renderização inicial ocorrerá quando buildSearchIndex() chamar shortcutRegistry.refresh()
}
