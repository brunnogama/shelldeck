// Armazenamento puro (compatível com GNOME Shell e GTK4 prefs.js) para
// Pastas de Apps / Pastas de Contexto na Dock do ShellDeck.
import GLib from 'gi://GLib';

import {PROFILES} from './profilesStore.js';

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
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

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

export function updateAppFolder(settings, folderId, patch = {}) {
    const folders = readAppFolders(settings);
    const idx = folders.findIndex(f => f.id === folderId);
    if (idx < 0)
        return null;
    folders[idx] = sanitizeFolder({...folders[idx], ...patch, id: folderId}, idx);
    writeAppFolders(settings, folders);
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

export function addAppToFolder(settings, folderId, appId) {
    if (!appId)
        return false;
    const folders = readAppFolders(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return false;
    if (folder.apps.includes(appId))
        return false;
    folder.apps.push(appId);
    writeAppFolders(settings, folders);
    return true;
}

export function removeAppFromFolder(settings, folderId, appId) {
    const folders = readAppFolders(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return false;
    const next = folder.apps.filter(id => id !== appId);
    if (next.length === folder.apps.length)
        return false;
    folder.apps = next;
    writeAppFolders(settings, folders);
    return true;
}

export function moveAppInFolder(settings, folderId, appId, dir) {
    const folders = readAppFolders(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return false;
    const idx = folder.apps.indexOf(appId);
    const target = idx + (dir < 0 ? -1 : 1);
    if (idx < 0 || target < 0 || target >= folder.apps.length)
        return false;
    const [item] = folder.apps.splice(idx, 1);
    folder.apps.splice(target, 0, item);
    writeAppFolders(settings, folders);
    return true;
}

export function moveAppInFolderToPos(settings, folderId, appId, targetIdx) {
    if (!appId)
        return null;
    const folders = readAppFolders(settings);
    const folder = folders.find(f => f.id === folderId);
    if (!folder)
        return null;
    const next = folder.apps.filter(id => id !== appId);
    const pos = Math.max(0, Math.min(next.length, targetIdx));
    next.splice(pos, 0, appId);
    folder.apps = next;
    writeAppFolders(settings, folders);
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
