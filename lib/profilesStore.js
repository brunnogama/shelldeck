// Perfis separados por workspace para Tarefas e Notas: Pessoal, Estudo e Trabalho.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const PROFILES = [
    {id: 'pessoal',  label: 'Pessoal',  color: '#30d158'},
    {id: 'estudo',   label: 'Estudo',   color: '#64d2ff'},
    {id: 'trabalho', label: 'Trabalho', color: '#ff9f0a'},
];

const VALID_IDS = new Set(PROFILES.map(p => p.id));
const DEFAULT_BY_WS = ['pessoal', 'estudo', 'trabalho'];
const DATA_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'meny']);

export function getProfileMeta(id) {
    return PROFILES.find(p => p.id === id) ?? PROFILES[0];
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

export function getTasksLocalPath(profileId = 'pessoal') {
    const name = profileId === 'pessoal' ? 'tarefas.md' : `tarefas-${profileId}.md`;
    return GLib.build_filenamev([DATA_DIR, name]);
}

export function getTasksSyncPath(settings, profileId = 'pessoal') {
    const dir = settings?.get_string('notes-sync-dir')?.trim();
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
    const dir = settings?.get_string('notes-sync-dir')?.trim();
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
