// Armazenamento puro (compatível com GNOME Shell e GTK4 prefs.js) para
// Pastas de Apps / Pastas de Contexto na Dock do ShellDeck.
import GLib from 'gi://GLib';

import {PROFILES, getProfileMeta} from './profilesStore.js';

export const FOLDER_COLORS = [
    {hex: '#30d158', label: 'Verde (Pessoal)'},
    {hex: '#64d2ff', label: 'Azul (Estudo)'},
    {hex: '#ff9f0a', label: 'Âmbar (Trabalho)'},
    {hex: '#bf5af2', label: 'Roxo'},
    {hex: '#ff375f', label: 'Rosa'},
    {hex: '#5e5ce6', label: 'Índigo'},
    {hex: '#ffd60a', label: 'Amarelo'},
    {hex: '#98989d', label: 'Grafite'},
];

const VALID_PROFILES = new Set(['', ...PROFILES.map(p => p.id)]);
const DEFAULT_PROFILE_IDS = PROFILES.map(p => p.id);
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function dedupeAppIds(list) {
    const seen = new Set();
    const out = [];
    if (!Array.isArray(list))
        return out;
    for (const a of list) {
        if (typeof a === 'string' && a.trim() && !seen.has(a.trim())) {
            seen.add(a.trim());
            out.push(a.trim());
        }
    }
    return out;
}

export function readWsFavMap(settings) {
    if (!settings)
        return {};
    try {
        const obj = JSON.parse(settings.get_string('dock-workspace-favs') || '{}');
        return obj && typeof obj === 'object' ? obj : {};
    } catch (_e) {
        return {};
    }
}

export function writeWsFavMap(settings, map) {
    if (!settings)
        return;
    const clean = {};
    for (const [k, v] of Object.entries(map ?? {})) {
        if (Array.isArray(v))
            clean[String(k)] = dedupeAppIds(v);
    }
    settings.set_string('dock-workspace-favs', JSON.stringify(clean));
}

/**
 * Mapeamento fixo e bijetor para apps da Dock/Pastas de Workspace:
 * 0 ↔ Pessoal, 1 ↔ Estudo, 2 ↔ Trabalho. Áreas extras (>= 3) não têm perfil de pasta.
 * Independente de `workspace-profiles` (usado por Tarefas/Notas) para nunca misturar apps.
 */
export function getProfileForWorkspaceIndex(_settings, wsIdx) {
    const idx = Math.max(0, Number(wsIdx) || 0);
    return idx < DEFAULT_PROFILE_IDS.length ? DEFAULT_PROFILE_IDS[idx] : '';
}

export function getWorkspaceIndexForProfile(_settings, profileId) {
    return getProfileMeta(profileId).wsIdx;
}

function readTaskbarWsCustom(settings) {
    if (!settings)
        return {};
    try {
        const parsed = JSON.parse(settings.get_string('taskbar-ws') || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_e) {
        return {};
    }
}

function profileIdFromFolderId(folderId) {
    if (typeof folderId !== 'string')
        return '';
    if (folderId.startsWith('ctx-')) {
        const cand = folderId.slice(4);
        if (PROFILES.some(p => p.id === cand))
            return cand;
    }
    return '';
}

function syncProfileAppsToWsFavs(settings, profileId, apps) {
    if (!settings || !profileId || !PROFILES.some(p => p.id === profileId))
        return;
    const wsIdx = getWorkspaceIndexForProfile(settings, profileId);
    const map = readWsFavMap(settings);
    map[String(wsIdx)] = dedupeAppIds(apps);
    writeWsFavMap(settings, map);
}

function syncWsFavsToProfileFolder(settings, wsIdx, apps) {
    if (!settings)
        return;
    const profId = getProfileForWorkspaceIndex(settings, wsIdx);
    if (!profId || getWorkspaceIndexForProfile(settings, profId) !== wsIdx)
        return;
    const cleanApps = dedupeAppIds(apps);
    const folders = readAppFolders(settings);
    const idx = folders.findIndex(f => f.profile === profId || f.id === `ctx-${profId}`);
    if (idx >= 0) {
        const cur = folders[idx].apps;
        if (cur.length === cleanApps.length && cur.every((v, i) => v === cleanApps[i]))
            return;
        folders[idx] = {...folders[idx], profile: profId, apps: cleanApps};
        writeAppFolders(settings, folders);
    } else {
        const meta = getProfileMeta(profId);
        folders.push(sanitizeFolder({
            id: `ctx-${profId}`,
            name: meta.label,
            color: meta.color,
            profile: profId,
            apps: cleanApps,
        }, folders.length));
        writeAppFolders(settings, folders);
    }
}

/**
 * Migração única e idempotente (marcada por `dock-workspace-folders-migrated`):
 * Na primeira execução, une os apps já salvos em `dock-workspace-favs` com os da pasta
 * correspondente em `dock-app-folders` (e favoritos globais do GNOME no workspace 0 caso
 * ainda vazio), gravando o resultado unificado em ambos.
 */
export function syncLegacyFoldersAndWsFavs(settings, fallbackFavIds = []) {
    if (!settings)
        return;
    try {
        if (settings.get_boolean('dock-workspace-folders-migrated'))
            return;
    } catch (_e) {}

    const wsMap = readWsFavMap(settings);
    const folders = readAppFolders(settings);
    let wsDirty = false;
    let foldersDirty = false;

    for (const prof of PROFILES) {
        const wsIdx = prof.wsIdx;
        const key = String(wsIdx);
        const hasWsEntry = Array.isArray(wsMap[key]);
        const wsApps = hasWsEntry ? dedupeAppIds(wsMap[key]) : [];

        const fIdx = folders.findIndex(f => f.profile === prof.id || f.id === `ctx-${prof.id}`);
        const folderApps = fIdx >= 0 ? dedupeAppIds(folders[fIdx].apps) : [];

        let merged = dedupeAppIds([...wsApps, ...folderApps]);
        if (wsIdx === 0 && merged.length === 0 && Array.isArray(fallbackFavIds) && fallbackFavIds.length > 0)
            merged = dedupeAppIds(fallbackFavIds);

        if (!hasWsEntry || wsApps.length !== merged.length || wsApps.some((v, i) => v !== merged[i])) {
            wsMap[key] = merged;
            wsDirty = true;
        }
        if (fIdx < 0) {
            folders.push(sanitizeFolder({
                id: `ctx-${prof.id}`,
                name: prof.label,
                color: prof.color,
                profile: prof.id,
                apps: merged,
            }, folders.length));
            foldersDirty = true;
        } else if (folderApps.length !== merged.length || folderApps.some((v, i) => v !== merged[i])) {
            folders[fIdx] = {...folders[fIdx], profile: prof.id, apps: merged};
            foldersDirty = true;
        }
    }

    if (wsDirty)
        writeWsFavMap(settings, wsMap);
    if (foldersDirty)
        writeAppFolders(settings, folders);
    try {
        settings.set_boolean('dock-per-workspace', true);
        settings.set_boolean('dock-workspace-folders-migrated', true);
    } catch (_e) {}
}

/**
 * Retorna a lista de favoritos para um workspace.
 * Após a migração única, `dock-workspace-favs[idx]` é a fonte canônica de verdade.
 */
export function getWorkspaceAppIds(settings, wsIdx, fallbackFavIds = []) {
    const idx = Math.max(0, Number(wsIdx) || 0);
    const map = readWsFavMap(settings);
    const key = String(idx);
    if (Array.isArray(map[key]))
        return dedupeAppIds(map[key]);

    const profId = getProfileForWorkspaceIndex(settings, idx);
    if (profId) {
        const folders = readAppFolders(settings);
        const profFolder = folders.find(f => f.profile === profId || f.id === `ctx-${profId}`);
        if (profFolder && profFolder.apps.length > 0)
            return dedupeAppIds(profFolder.apps);
    }

    // Somente o workspace 0 (Pessoal) herda os favoritos globais do GNOME na primeira vez
    if (idx === 0 && Array.isArray(fallbackFavIds) && fallbackFavIds.length > 0)
        return dedupeAppIds(fallbackFavIds);
    return [];
}

/**
 * Salva os favoritos de um workspace e sincroniza automaticamente com a pasta do perfil correspondente.
 */
export function setWorkspaceAppIds(settings, wsIdx, appIds) {
    if (!settings)
        return;
    const idx = Math.max(0, Number(wsIdx) || 0);
    const clean = dedupeAppIds(appIds);
    const map = readWsFavMap(settings);
    map[String(idx)] = clean;
    writeWsFavMap(settings, map);
    syncWsFavsToProfileFolder(settings, idx, clean);
}

/**
 * Constrói os 3 descritores canônicos de pasta de workspace (Pessoal, Estudo, Trabalho).
 */
export function getAllWorkspaceFolders(settings, fallbackFavIds = []) {
    const savedFolders = readAppFolders(settings);
    const customWs = readTaskbarWsCustom(settings);
    return PROFILES.map(prof => {
        const wsIdx = getWorkspaceIndexForProfile(settings, prof.id);
        const saved = savedFolders.find(f => f.profile === prof.id || f.id === `ctx-${prof.id}`);
        const wsName = typeof customWs[String(wsIdx)]?.name === 'string' && customWs[String(wsIdx)].name.trim()
            ? customWs[String(wsIdx)].name.trim()
            : '';
        const name = saved?.name || wsName || prof.label;
        const color = saved?.color || prof.color;
        const apps = getWorkspaceAppIds(settings, wsIdx, wsIdx === 0 ? fallbackFavIds : []);
        return {
            id: saved?.id || `ctx-${prof.id}`,
            name,
            color,
            profile: prof.id,
            wsIdx,
            apps,
            isWorkspaceFolder: true,
        };
    });
}

/**
 * Retorna exatamente as 2 pastas dinâmicas dos workspaces que NÃO são o workspace ativo.
 */
export function getDynamicWorkspaceFolders(settings, activeWsIdx, fallbackFavIds = []) {
    const activeProfile = getProfileForWorkspaceIndex(settings, activeWsIdx);
    return getAllWorkspaceFolders(settings, fallbackFavIds)
        .filter(f => f.profile !== activeProfile);
}

function sanitizeFolder(raw, index = 0) {
    if (!raw || typeof raw !== 'object')
        return null;
    const id = typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `folder-${index}-${GLib.get_monotonic_time()}`;
    const name = typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim().slice(0, 40)
        : 'Pasta';
    const color = typeof raw.color === 'string' && HEX_RE.test(raw.color.trim())
        ? raw.color.trim()
        : '#64d2ff';
    const profile = typeof raw.profile === 'string' && VALID_PROFILES.has(raw.profile)
        ? raw.profile
        : '';
    const seen = new Set();
    const apps = [];
    if (Array.isArray(raw.apps)) {
        for (const a of raw.apps) {
            if (typeof a === 'string' && a.trim() && !seen.has(a.trim())) {
                seen.add(a.trim());
                apps.push(a.trim());
            }
        }
    }
    return {id, name, color, profile, apps};
}

export function readAppFolders(settings) {
    if (!settings)
        return [];
    try {
        const parsed = JSON.parse(settings.get_string('dock-app-folders') || '[]');
        if (!Array.isArray(parsed))
            return [];
        const out = [];
        const ids = new Set();
        parsed.forEach((item, idx) => {
            const clean = sanitizeFolder(item, idx);
            if (!clean)
                return;
            if (ids.has(clean.id))
                clean.id = `${clean.id}-${idx}`;
            ids.add(clean.id);
            out.push(clean);
        });
        return out;
    } catch (_e) {
        return [];
    }
}

export function writeAppFolders(settings, folders) {
    if (!settings)
        return;
    const clean = (Array.isArray(folders) ? folders : [])
        .map((f, idx) => sanitizeFolder(f, idx))
        .filter(Boolean);
    settings.set_string('dock-app-folders', JSON.stringify(clean));
}

export function createAppFolder(settings, {name = 'Nova Pasta', color = '#64d2ff', profile = '', apps = []} = {}) {
    const folders = readAppFolders(settings);
    const id = `folder-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`;
    const folder = sanitizeFolder({id, name, color, profile, apps}, folders.length);
    folders.push(folder);
    writeAppFolders(settings, folders);
    return folder;
}

function ensureFolderEntry(settings, folders, folderId, fallbackFavIds = []) {
    let idx = folders.findIndex(f => f.id === folderId);
    if (idx >= 0)
        return {idx, folder: folders[idx]};
    const profId = profileIdFromFolderId(folderId);
    if (!profId)
        return {idx: -1, folder: null};
    idx = folders.findIndex(f => f.profile === profId);
    if (idx >= 0)
        return {idx, folder: folders[idx]};
    const meta = getProfileMeta(profId);
    const wsIdx = getWorkspaceIndexForProfile(settings, profId);
    const apps = getWorkspaceAppIds(settings, wsIdx, wsIdx === 0 ? fallbackFavIds : []);
    const created = sanitizeFolder({
        id: `ctx-${profId}`,
        name: meta.label,
        color: meta.color,
        profile: profId,
        apps,
    }, folders.length);
    folders.push(created);
    return {idx: folders.length - 1, folder: created};
}

export function updateAppFolder(settings, folderId, patch = {}) {
    const folders = readAppFolders(settings);
    const {idx} = ensureFolderEntry(settings, folders, folderId);
    if (idx < 0)
        return null;
    folders[idx] = sanitizeFolder({...folders[idx], ...patch, id: folders[idx].id}, idx);
    writeAppFolders(settings, folders);
    if (folders[idx].profile && patch.apps !== undefined)
        syncProfileAppsToWsFavs(settings, folders[idx].profile, folders[idx].apps);
    return folders[idx];
}

export function deleteAppFolder(settings, folderId) {
    const folders = readAppFolders(settings);
    const next = folders.filter(f => f.id !== folderId);
    if (next.length === folders.length)
        return false;
    writeAppFolders(settings, next);
    return true;
}

export function moveAppFolder(settings, folderId, dir) {
    const folders = readAppFolders(settings);
    const idx = folders.findIndex(f => f.id === folderId);
    const target = idx + (dir < 0 ? -1 : 1);
    if (idx < 0 || target < 0 || target >= folders.length)
        return false;
    const [item] = folders.splice(idx, 1);
    folders.splice(target, 0, item);
    writeAppFolders(settings, folders);
    return true;
}

export function addAppToFolder(settings, folderId, appId, fallbackFavIds = []) {
    if (!appId)
        return false;
    const folders = readAppFolders(settings);
    const {folder} = ensureFolderEntry(settings, folders, folderId, fallbackFavIds);
    if (!folder)
        return false;
    if (folder.apps.includes(appId))
        return false;
    folder.apps.push(appId);
    writeAppFolders(settings, folders);
    if (folder.profile)
        syncProfileAppsToWsFavs(settings, folder.profile, folder.apps);
    return true;
}

export function removeAppFromFolder(settings, folderId, appId) {
    const folders = readAppFolders(settings);
    const {folder} = ensureFolderEntry(settings, folders, folderId);
    if (!folder)
        return false;
    const next = folder.apps.filter(id => id !== appId);
    if (next.length === folder.apps.length)
        return false;
    folder.apps = next;
    writeAppFolders(settings, folders);
    if (folder.profile)
        syncProfileAppsToWsFavs(settings, folder.profile, folder.apps);
    return true;
}

export function moveAppInFolder(settings, folderId, appId, dir) {
    const folders = readAppFolders(settings);
    const {folder} = ensureFolderEntry(settings, folders, folderId);
    if (!folder)
        return false;
    const idx = folder.apps.indexOf(appId);
    const target = idx + (dir < 0 ? -1 : 1);
    if (idx < 0 || target < 0 || target >= folder.apps.length)
        return false;
    const [item] = folder.apps.splice(idx, 1);
    folder.apps.splice(target, 0, item);
    writeAppFolders(settings, folders);
    if (folder.profile)
        syncProfileAppsToWsFavs(settings, folder.profile, folder.apps);
    return true;
}

export function moveAppInFolderToPos(settings, folderId, appId, targetIdx) {
    if (!appId)
        return null;
    const folders = readAppFolders(settings);
    const {folder} = ensureFolderEntry(settings, folders, folderId);
    if (!folder)
        return null;
    const next = folder.apps.filter(id => id !== appId);
    const pos = Math.max(0, Math.min(next.length, targetIdx));
    next.splice(pos, 0, appId);
    folder.apps = next;
    writeAppFolders(settings, folders);
    if (folder.profile)
        syncProfileAppsToWsFavs(settings, folder.profile, folder.apps);
    return folder;
}

export function getAllFolderAppIds(folders) {
    const set = new Set();
    for (const f of folders ?? []) {
        for (const id of f.apps ?? [])
            set.add(id);
    }
    return set;
}

/**
 * Converte hex (#rrggbb) em [r, g, b] normalizado (0..1) para Cairo.
 */
export function hexToRgb(hex, fallback = [0.39, 0.82, 1.0]) {
    if (typeof hex !== 'string' || !HEX_RE.test(hex))
        return fallback;
    const n = parseInt(hex.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * Importa automaticamente os favoritos separados por área de trabalho (`dock-workspace-favs`)
 * em Pastas de Contexto (Pessoal, Estudo, Trabalho, etc.), mesclando sem duplicar.
 */
export function migrateWorkspacesToFolders(settings) {
    if (!settings)
        return {created: 0, merged: 0, totalApps: 0};

    let wsFavs = {};
    try {
        const parsed = JSON.parse(settings.get_string('dock-workspace-favs') || '{}');
        if (parsed && typeof parsed === 'object')
            wsFavs = parsed;
    } catch (_e) {}

    let wsProfiles = {};
    try {
        const parsed = JSON.parse(settings.get_string('workspace-profiles') || '{}');
        if (parsed && typeof parsed === 'object')
            wsProfiles = parsed;
    } catch (_e) {}

    let wsCustom = {};
    try {
        const parsed = JSON.parse(settings.get_string('taskbar-ws') || '{}');
        if (parsed && typeof parsed === 'object')
            wsCustom = parsed;
    } catch (_e) {}

    const folders = readAppFolders(settings);
    const defaultProfiles = ['pessoal', 'estudo', 'trabalho'];
    const keys = Object.keys(wsFavs)
        .filter(k => /^\d+$/.test(k) && Array.isArray(wsFavs[k]) && wsFavs[k].length > 0)
        .sort((a, b) => Number(a) - Number(b));

    let created = 0;
    let merged = 0;
    let totalApps = 0;

    for (const k of keys) {
        const wsIdx = Number(k);
        const appIds = wsFavs[k].filter(id => typeof id === 'string' && id.trim());
        if (!appIds.length)
            continue;

        const profId = wsProfiles[k] && PROFILES.some(p => p.id === wsProfiles[k])
            ? wsProfiles[k]
            : (wsIdx < defaultProfiles.length ? defaultProfiles[wsIdx] : '');
        const profMeta = PROFILES.find(p => p.id === profId) ?? null;
        const customName = typeof wsCustom[k]?.name === 'string' && wsCustom[k].name.trim()
            ? wsCustom[k].name.trim()
            : '';
        const name = customName || profMeta?.label || `Área ${wsIdx + 1}`;
        const color = profMeta?.color || FOLDER_COLORS[wsIdx % FOLDER_COLORS.length].hex;

        // Tenta reaproveitar pasta já existente com mesmo perfil ou mesmo nome
        let existing = profId
            ? folders.find(f => f.profile === profId)
            : folders.find(f => f.name.toLowerCase() === name.toLowerCase());

        if (existing) {
            let added = 0;
            for (const id of appIds) {
                if (!existing.apps.includes(id)) {
                    existing.apps.push(id);
                    added++;
                }
            }
            if (added > 0)
                merged++;
            totalApps += added;
        } else {
            const folder = sanitizeFolder({
                id: profId ? `ctx-${profId}` : `ctx-ws-${wsIdx}`,
                name,
                color,
                profile: profId,
                apps: appIds,
            }, folders.length);
            folders.push(folder);
            created++;
            totalApps += folder.apps.length;
        }
    }

    if (created > 0 || merged > 0)
        writeAppFolders(settings, folders);

    return {created, merged, totalApps};
}
