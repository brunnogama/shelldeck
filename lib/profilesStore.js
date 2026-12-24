// Perfis separados por workspace para Tarefas e Notas: Pessoal, Estudo e Trabalho.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const PROFILES = [
    {id: 'pessoal',  label: 'Pessoal',  color: '#30d158', wsIcon: 'casa',   wsIdx: 0},
    {id: 'estudo',   label: 'Estudo',   color: '#64d2ff', wsIcon: 'livro',  wsIdx: 1},
    {id: 'trabalho', label: 'Trabalho', color: '#ff9f0a', wsIcon: 'maleta', wsIdx: 2},
];

const VALID_IDS = new Set(PROFILES.map(p => p.id));
const VALID_WS_ICONS = new Set(['casa', 'livro', 'maleta', 'codigo', 'chat', 'musica', 'jogo', 'pessoa', 'estrela']);
const DEFAULT_BY_WS = ['pessoal', 'estudo', 'trabalho'];
const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);
const WS_ICON_DIR = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('assets').get_child('ws');

export function getProfileMeta(id) {
    return PROFILES.find(p => p.id === id) ?? PROFILES[0];
}

/** Retorna o Gio.FileIcon do ícone da área de trabalho correspondente ao perfil (respeita taskbar-ws). */
export function getProfileGIcon(settings, profileId) {
    const meta = getProfileMeta(profileId);
    let icon = meta.wsIcon;
    try {
        const all = JSON.parse(settings?.get_string('taskbar-ws') || '{}');
        const custom = all?.[meta.wsIdx]?.icon;
        if (custom && VALID_WS_ICONS.has(custom))
            icon = custom;
    } catch (_e) {}
    return new Gio.FileIcon({file: WS_ICON_DIR.get_child(`ws-${icon}-symbolic.svg`)});
}

export function getActiveWorkspaceIndex() {
    try {
        return global.workspace_manager.get_active_workspace_index();
    } catch (_e) {
        return 0;
    }
}

export function readWorkspaceProfiles(settings) {
    try {
        const parsed = JSON.parse(settings?.get_string('workspace-profiles') || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
        return {};
    }
}

export function getWorkspaceProfile(settings, wsIndex = null) {
    const ws = wsIndex ?? getActiveWorkspaceIndex();
    const map = readWorkspaceProfiles(settings);
    const saved = map[String(ws)];
    if (VALID_IDS.has(saved))
        return saved;
    return DEFAULT_BY_WS[ws % DEFAULT_BY_WS.length];
}

export function setWorkspaceProfile(settings, profileId, wsIndex = null) {
    if (!VALID_IDS.has(profileId) || !settings)
        return;
    const ws = wsIndex ?? getActiveWorkspaceIndex();
    const map = readWorkspaceProfiles(settings);
    if (map[String(ws)] === profileId)
        return;
    map[String(ws)] = profileId;
    settings.set_string('workspace-profiles', JSON.stringify(map));
}

function expandHome(dir) {
    if (!dir)
        return '';
    if (dir === '~')
        return GLib.get_home_dir();
    if (dir.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), dir.slice(2)]);
    return dir;
}

export function getTasksLocalPath(profileId = 'pessoal') {
    const name = profileId === 'pessoal' ? 'tarefas.md' : `tarefas-${profileId}.md`;
    return GLib.build_filenamev([DATA_DIR, name]);
}

export function getTasksSyncPath(settings, profileId = 'pessoal') {
    const dir = expandHome(settings?.get_string('notes-sync-dir')?.trim());
    if (!dir)
        return null;
    const name = profileId === 'pessoal' ? 'meny-tarefas.md' : `meny-tarefas-${profileId}.md`;
    return GLib.build_filenamev([dir, name]);
}

export function getNotesLocalPath(profileId = 'pessoal') {
    const name = profileId === 'pessoal' ? 'notas.txt' : `notas-${profileId}.txt`;
    return GLib.build_filenamev([DATA_DIR, name]);
}

export function getNotesSyncPath(settings, profileId = 'pessoal') {
    const dir = expandHome(settings?.get_string('notes-sync-dir')?.trim());
    if (!dir)
        return null;
    const name = profileId === 'pessoal' ? 'meny-notas.txt' : `meny-notas-${profileId}.txt`;
    return GLib.build_filenamev([dir, name]);
}

export function getTasksFile(settings, profileId = 'pessoal') {
    const sync = getTasksSyncPath(settings, profileId);
    return Gio.File.new_for_path(sync ?? getTasksLocalPath(profileId));
}

export function getNotesFile(settings, profileId = 'pessoal') {
    const sync = getNotesSyncPath(settings, profileId);
    return Gio.File.new_for_path(sync ?? getNotesLocalPath(profileId));
}

/** Preserva 100% das linhas não-tarefa (títulos, frontmatter do Obsidian, notas, linhas em branco). */
export function parseMarkdownDoc(text) {
    const rawLines = text ? text.replace(/\r\n/g, '\n').split('\n') : [];
    if (rawLines.length && rawLines[rawLines.length - 1] === '')
        rawLines.pop();
    const doc = [];
    const items = [];
    for (const line of rawLines) {
        const m = line.match(/^(\s*)([-*])\s+\[([ xX])\]\s+(.+)$/);
        if (m) {
            const item = {done: m[3].toLowerCase() === 'x', text: m[4].trim(), indent: m[1], bullet: m[2]};
            items.push(item);
            doc.push({kind: 'task', item});
        } else {
            doc.push({kind: 'raw', text: line});
        }
    }
    return {doc, items};
}

export function serializeMarkdownDoc(doc) {
    if (!doc?.length)
        return '';
    return doc.map(entry => (entry.kind === 'task'
        ? `${entry.item.indent ?? ''}${entry.item.bullet ?? '-'} [${entry.item.done ? 'x' : ' '}] ${entry.item.text}`
        : entry.text)).join('\n') + '\n';
}
