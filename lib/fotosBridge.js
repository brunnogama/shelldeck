// Ponte assíncrona ShellDeck <-> Fotos (org.brunogama.Fotos via Session D-Bus).
// Sem fallback de filesystem para nunca vazar fotos Ocultas/PIN nem fazer I/O síncrono no Shell.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const FOTOS_BUS = 'org.brunogama.Fotos';
const FOTOS_PATH = '/org/brunogama/Fotos';
const FOTOS_IFACE = 'org.brunogama.Fotos';
const DEC = new TextDecoder();

export function safeCssFileUrl(path) {
    if (!path || typeof path !== 'string')
        return '';
    try {
        const uri = Gio.File.new_for_path(path).get_uri();
        return uri
            .replace(/\\/g, '%5C')
            .replace(/"/g, '%22')
            .replace(/'/g, '%27')
            .replace(/\(/g, '%28')
            .replace(/\)/g, '%29');
    } catch (_e) {
        return '';
    }
}

function callFotosDbus(method, paramsVariant, timeoutMs = 4000) {
    return new Promise(resolve => {
        try {
            Gio.DBus.session.call(
                FOTOS_BUS,
                FOTOS_PATH,
                FOTOS_IFACE,
                method,
                paramsVariant,
                null,
                Gio.DBusCallFlags.NO_AUTO_START,
                timeoutMs,
                null,
                (conn, res) => {
                    try {
                        const out = conn.call_finish(res);
                        resolve(out?.deepUnpack?.() ?? null);
                    } catch (_e) {
                        resolve(null);
                    }
                }
            );
        } catch (_e) {
            resolve(null);
        }
    });
}

/** Returns array of photos when Fotos is running, or `null` when offline/unavailable. */
export async function getRecentPhotos(limit = 12) {
    const res = await callFotosDbus('GetRecentPhotos', new GLib.Variant('(u)', [limit]));
    if (res && typeof res[0] === 'string') {
        try {
            const parsed = JSON.parse(res[0]);
            if (Array.isArray(parsed))
                return parsed;
        } catch (_e) {}
    }
    return null;
}

/** Returns array of "On This Day" photos when Fotos is running, or `null` when offline. */
export async function getOnThisDayPhotos() {
    const res = await callFotosDbus('GetOnThisDay', null);
    if (res && typeof res[0] === 'string') {
        try {
            const parsed = JSON.parse(res[0]);
            if (Array.isArray(parsed))
                return parsed;
        } catch (_e) {}
    }
    return null;
}

/** Returns search results array when Fotos is running, or `null` when offline. */
export async function searchPhotos(query, limit = 8) {
    const q = String(query ?? '').trim();
    if (!q)
        return [];
    const res = await callFotosDbus('SearchPhotos', new GLib.Variant('(su)', [q, limit]));
    if (res && typeof res[0] === 'string') {
        try {
            const parsed = JSON.parse(res[0]);
            if (Array.isArray(parsed))
                return parsed;
        } catch (_e) {}
    }
    return null;
}

export async function triggerPhoneSync() {
    const res = await callFotosDbus('TriggerPhoneSync', null);
    if (res && res[0] === true)
        return true;
    try {
        Gio.Subprocess.new(['fotos'], Gio.SubprocessFlags.NONE);
    } catch (_e) {}
    return false;
}

export async function openInFotos(path) {
    if (path && typeof path === 'string') {
        const res = await callFotosDbus('OpenPhoto', new GLib.Variant('(s)', [path]));
        if (res && res[0] === true)
            return true;
        try {
            Gio.Subprocess.new(['fotos', path], Gio.SubprocessFlags.NONE);
            return true;
        } catch (_e) {}
    }
    try {
        Gio.Subprocess.new(['fotos'], Gio.SubprocessFlags.NONE);
        return true;
    } catch (_e) {
        return false;
    }
}

export async function exportCleanNoExif(path) {
    if (!path || typeof path !== 'string')
        return null;
    const res = await callFotosDbus('ExportCleanNoExif', new GLib.Variant('(s)', [path]), 20000);
    if (res && typeof res[0] === 'string' && res[0].length > 0)
        return res[0];
    return null;
}

export function setDesktopWallpaper(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
        return false;
    try {
        const uri = Gio.File.new_for_path(path).get_uri();
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        bg.set_string('picture-uri', uri);
        bg.set_string('picture-uri-dark', uri);
        return true;
    } catch (_e) {
        return false;
    }
}

export function getFotosSyncStatusPath() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'org.brunogama.Fotos', 'sync_status.json']);
}

export function readFotosSyncStatus() {
    try {
        const p = getFotosSyncStatusPath();
        if (!GLib.file_test(p, GLib.FileTest.IS_REGULAR))
            return null;
        const [ok, bytes] = GLib.file_get_contents(p);
        if (!ok || !bytes)
            return null;
        return JSON.parse(DEC.decode(bytes));
    } catch (_e) {
        return null;
    }
}
