// Motor de Continuidade Galaxy Book:
// - Galeria Sincronizada incremental (ADB -> ~/Imagens/Galaxy S26) + status Syncthing local
// - Multi Control (mouse/teclado no S26 via scrcpy UHID/OTG + gatilho opcional de borda)
// - Apps Recentes do S26 em janela virtual independente (--new-display)
// - Auto-Switch dos Galaxy Buds 4 Pro (MPRIS Playing local -> puxa Buds; Chamada S26 -> pausa PC)
// - Instant Hotspot 1-Clique (monitor de rede offline + Tether/nmcli)
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {
    friendlyAndroidAppName,
    isLocalSyncthingUrl,
} from './galaxyConfig.js';

const VALID_SERIAL = /^[a-zA-Z0-9._:-]{1,128}$/;
const VALID_PKG = /^[a-zA-Z0-9_.-]{2,128}$/;
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
const MAX_CLIP_IMG_BYTES = 16 * 1024 * 1024;
const MAX_SCAN_ENTRIES = 5000;
const GALLERY_SCAN_TTL_MS = 30_000;

const IGNORED_RECENT_PKGS = new Set([
    'android',
    'com.android.systemui',
    'com.android.settings',
    'com.android.launcher',
    'com.android.launcher3',
    'com.sec.android.app.launcher',
    'com.samsung.android.honeyboard',
    'com.google.android.inputmethod.latin',
    'com.google.android.permissioncontroller',
    'com.android.vending',
    'com.samsung.android.incallui',
    'com.samsung.android.dialer',
]);

function runSubprocess(argv, timeoutMs = 10_000, cancellable = null) {
    return new Promise(resolve => {
        let tid = 0;
        let done = false;
        const finish = r => {
            if (done) return;
            done = true;
            if (tid) {
                GLib.source_remove(tid);
                tid = 0;
            }
            resolve(r);
        };
        try {
            const p = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            if (timeoutMs > 0) {
                tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    tid = 0;
                    try { p.force_exit(); } catch (_e) {}
                    finish({ok: false, out: '', err: 'timeout'});
                    return GLib.SOURCE_REMOVE;
                });
            }
            p.communicate_utf8_async(null, cancellable, (proc, res) => {
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    finish({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    try { proc.force_exit(); } catch (_e2) {}
                    finish({ok: false, out: '', err: e.message});
                }
            });
        } catch (e) {
            finish({ok: false, out: '', err: e.message});
        }
    });
}

function removePathSafe(path) {
    if (!path) return;
    try {
        const f = Gio.File.new_for_path(path);
        const info = f.query_info('standard::type', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        if (info.get_file_type() === Gio.FileType.DIRECTORY) {
            // Limpa recursivamente caso adb pull tenha criado diretório temporário (C2)
            const en = f.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            let child;
            while ((child = en.next_file(null)) !== null)
                removePathSafe(GLib.build_filenamev([path, child.get_name()]));
            try { en.close(null); } catch (_e) {}
        }
        f.delete(null);
    } catch (_e) {}
}

function readBytesLimitedAsync(path, maxBytes, cancellable = null) {
    return new Promise(resolve => {
        try {
            const file = Gio.File.new_for_path(path);
            file.query_info_async(
                'standard::type,standard::size',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                GLib.PRIORITY_DEFAULT,
                cancellable,
                (f, res) => {
                    try {
                        const info = f.query_info_finish(res);
                        if (info.get_file_type() !== Gio.FileType.REGULAR) {
                            resolve(null);
                            return;
                        }
                        const sz = info.get_size();
                        if (sz <= 0 || sz > maxBytes) {
                            resolve(null);
                            return;
                        }
                        f.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f2, r2) => {
                            try {
                                const stream = f2.read_finish(r2);
                                const chunks = [];
                                let total = 0;
                                const readNext = () => {
                                    const rem = Math.min(65536, maxBytes - total + 1);
                                    stream.read_bytes_async(rem, GLib.PRIORITY_DEFAULT, cancellable, (st, r3) => {
                                        try {
                                            const b = st.read_bytes_finish(r3);
                                            if (!b || b.get_size() === 0) {
                                                try { st.close(null); } catch (_e) {}
                                                const out = new Uint8Array(total);
                                                let off = 0;
                                                for (const c of chunks) {
                                                    out.set(c, off);
                                                    off += c.length;
                                                }
                                                resolve(new GLib.Bytes(out));
                                                return;
                                            }
                                            const arr = b.toArray();
                                            total += arr.length;
                                            if (total > maxBytes) {
                                                try { st.close(null); } catch (_e) {}
                                                resolve(null);
                                                return;
                                            }
                                            chunks.push(arr);
                                            readNext();
                                        } catch (_e3) {
                                            try { st.close(null); } catch (_e) {}
                                            resolve(null);
                                        }
                                    });
                                };
                                readNext();
                            } catch (_e2) { resolve(null); }
                        });
                    } catch (_e) { resolve(null); }
                }
            );
        } catch (_e) { resolve(null); }
    });
}

function guessYearMonthFromName(filename) {
    const m = filename.match(/(20[2-3]\d)(0[1-9]|1[0-2])([0-2]\d|3[01])/);
    if (m) return [m[1], m[2]];
    const now = GLib.DateTime.new_now_local();
    return [now.format('%Y'), now.format('%m')];
}

export class GalaxyContinuity {
    constructor(settings, hub) {
        this._settings = settings;
        this._hub = hub;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._soup = new Soup.Session({timeout: 3});

        // Galeria (com cache e single-flight — C1)
        this._galleryTimerId = 0;
        this._gallerySyncing = false;
        this._scanBusy = false;
        this._rescanPending = false;
        this._lastGalleryScanAt = 0;
        this._lastSyncthingCheck = 0;

        // Multi Control + Borda (com fallback force_exit e rastreamento de processos em morte — C8)
        this._mcProc = null;
        this._mcDyingProcs = new Set();
        this._mcKillTimers = new Set();
        this._edgeActor = null;
        this._edgeHoverId = 0;
        this._monSigId = 0;

        // Apps Recentes
        this._lastRecentAppsAt = 0;
        this._recentAppsBusy = false;

        // Auto-Switch Buds (MPRIS local filtrado — C6)
        this._mprisSubId = 0;
        this._lastAutoSwitchAt = 0;
        this._manualBudsDisconnectAt = 0;

        // Instant Hotspot (com guarda de reentrância e cancelamento limpo — C7)
        this._netMon = null;
        this._netSigId = 0;
        this._lastOfflinePromptAt = 0;
        this._hotspotTimerId = 0;
        this._hotspotResolve = null;
        this._hotspotBusy = false;
    }

    enable() {
        if (this._destroyed) return;

        this._settings.connectObject(
            'changed::galaxy-gallery-autosync', () => this._syncGalleryTimer(),
            'changed::galaxy-gallery-interval-min', () => this._syncGalleryTimer(),
            'changed::galaxy-gallery-syncthing-url', () => this.checkSyncthingLocal(true),
            'changed::galaxy-multicontrol-edge', () => this._syncEdgeTrigger(),
            'changed::galaxy-buds-autoswitch', () => this._syncAutoSwitch(),
            this
        );

        this._syncGalleryTimer();
        this._syncEdgeTrigger();
        this._syncAutoSwitch();
        this._setupNetworkMonitor();
        this.checkSyncthingLocal(true);
    }

    setLocked(locked) {
        if (locked) {
            this._clearEdgeHover();
            if (this._edgeActor) this._edgeActor.visible = false;
        } else {
            this._syncEdgeTrigger();
        }
    }

    noteManualBudsDisconnect() {
        this._manualBudsDisconnectAt = Date.now();
    }

    // ── 1) Galeria Sincronizada (ADB Incremental + Syncthing Local) ──────
    _syncGalleryTimer() {
        if (this._galleryTimerId) {
            GLib.source_remove(this._galleryTimerId);
            this._galleryTimerId = 0;
        }
        if (this._destroyed || !this._settings.get_boolean('galaxy-gallery-autosync'))
            return;
        const mins = Math.max(1, Math.min(60, this._settings.get_int('galaxy-gallery-interval-min') || 5));
        this._galleryTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, mins * 60, () => {
            if (!this._destroyed && !Main.sessionMode.isLocked && this._hub.state.s26.adbSerial)
                this.syncGalleryIncremental({quiet: true});
            return GLib.SOURCE_CONTINUE;
        });
    }

    async syncGalleryIncremental({quiet = false, maxPerRun = 0} = {}) {
        if (this._destroyed || this._gallerySyncing)
            return {synced: 0};

        const targetDir = this._hub.getGalleryDir();
        const devName = this._hub.state.s26.name || 'Celular';
        // Pasta privada ao usuário (C4)
        try { GLib.mkdir_with_parents(targetDir, 0o700); } catch (_e) {}

        const serial = this._hub.state.s26.adbSerial;
        if (!serial || !VALID_SERIAL.test(serial)) {
            await this.scanLocalGalleryRecursive(12, true);
            this._hub._emit();
            if (!quiet)
                this._notifyGallery(`Galeria · ${devName}`, `Conecte ${devName} via ADB (USB ou Wi-Fi) para sincronizar suas fotos.`);
            return {synced: 0};
        }

        this._gallerySyncing = true;
        this._hub.state.s26.gallerySyncing = true;
        this._hub._emit();

        let synced = 0;
        let lastSyncedPath = null;
        try {
            const organizeByDate = this._settings.get_boolean('galaxy-gallery-organize-date');
            // Lista TODAS as fotos regulares (-f) nas pastas de Câmera e Screenshots (mais recentes primeiro)
            const cmd = [
                'for d in /sdcard/DCIM/Camera /sdcard/DCIM/Screenshots /sdcard/Pictures/Screenshots /sdcard/Pictures; do',
                '  [ -d "$d" ] && ls -t -1 -- "$d" 2>/dev/null | while IFS= read -r f; do [ -f "$d/$f" ] && printf "%s/%s\\n" "$d" "$f"; done;',
                'done',
            ].join(' ');
            const lsRes = await runSubprocess(['adb', '-s', serial, 'shell', cmd], 20_000, this._cancellable);
            if (lsRes.ok && lsRes.out.trim() && !this._destroyed) {
                const existingNames = await this._collectExistingBasenames(targetDir);
                const byDir = new Map();
                for (const raw of lsRes.out.split('\n')) {
                    const full = raw.replace(/\r$/, '').trim();
                    if (!full || full.includes('/../') || full.includes('\0'))
                        continue;
                    if (!full.startsWith('/sdcard/DCIM/') && !full.startsWith('/sdcard/Pictures/'))
                        continue;
                    const dirKey = GLib.path_get_dirname(full);
                    const name = GLib.path_get_basename(full);
                    if (!IMAGE_EXT.test(name) || name.startsWith('.') || name.includes('..') || name.includes('/'))
                        continue;
                    if (existingNames.has(name))
                        continue;
                    if (!byDir.has(dirKey)) byDir.set(dirKey, []);
                    byDir.get(dirKey).push({remote: full, name});
                }

                // Intercala round-robin entre Câmera e Screenshots; maxPerRun <= 0 sincroniza TODAS as fotos novas
                const limit = maxPerRun > 0 ? maxPerRun : Number.POSITIVE_INFINITY;
                const queue = [];
                const buckets = [...byDir.values()];
                let idx = 0;
                while (queue.length < limit) {
                    let added = false;
                    for (const b of buckets) {
                        if (idx < b.length && queue.length < limit) {
                            queue.push(b[idx]);
                            added = true;
                        }
                    }
                    if (!added) break;
                    idx++;
                }

                const total = queue.length;
                if (total > 0) {
                    global._shelldeck?.livePill?.setTask?.('pixel-sync', {
                        icon: 'folder-pictures-symbolic',
                        title: `Sync ${devName}`,
                        meta: `0/${total}`,
                        progress: 0.04,
                        color: '#93c5fd',
                        onClick: () => this._hub.openGalleryInPhotos(),
                    });
                }

                let processed = 0;
                for (const item of queue) {
                    if (this._destroyed || Main.sessionMode.isLocked) break;
                    processed++;
                    let destFolder = targetDir;
                    if (organizeByDate) {
                        const [yr, mo] = guessYearMonthFromName(item.name);
                        destFolder = GLib.build_filenamev([targetDir, yr, mo]);
                        try { GLib.mkdir_with_parents(destFolder, 0o700); } catch (_e) {}
                    }
                    const finalPath = GLib.build_filenamev([destFolder, item.name]);
                    if (GLib.file_test(finalPath, GLib.FileTest.EXISTS))
                        continue;
                    const tmpPath = GLib.build_filenamev([destFolder, `.sd-sync-${Date.now()}-${Math.floor(Math.random() * 10000)}.tmp`]);
                    // item.remote começa sempre com /sdcard/DCIM/ ou /sdcard/Pictures/ (validado acima); adb pull não usa '--'
                    const pull = await runSubprocess(['adb', '-s', serial, 'pull', '-a', item.remote, tmpPath], 30_000, this._cancellable);
                    if (pull.ok && GLib.file_test(tmpPath, GLib.FileTest.IS_REGULAR)) {
                        try {
                            Gio.File.new_for_path(tmpPath).move(
                                Gio.File.new_for_path(finalPath),
                                Gio.FileCopyFlags.OVERWRITE,
                                null,
                                null
                            );
                            synced++;
                            if (!lastSyncedPath)
                                lastSyncedPath = finalPath;
                        } catch (_e) {
                            removePathSafe(tmpPath);
                        }
                    } else {
                        removePathSafe(tmpPath);
                    }
                    global._shelldeck?.livePill?.setTask?.('pixel-sync', {
                        icon: 'folder-pictures-symbolic',
                        title: `Sync ${devName}`,
                        meta: `${processed}/${total}`,
                        progress: processed / total,
                        color: '#93c5fd',
                        onClick: () => this._hub.openGalleryInPhotos(),
                    });
                }
                global._shelldeck?.livePill?.clearTask?.('pixel-sync', synced > 0 ? {
                    icon: 'emblem-ok-symbolic',
                    title: 'Fotos sincronizadas',
                    meta: `${synced} novas`,
                    color: '#6ee7b7',
                } : null);
            }

            await this.scanLocalGalleryRecursive(12, true);
            this._hub.state.s26.galleryLastSync = GLib.DateTime.new_now_local().format('%H:%M');
            const prettyDir = targetDir.replace(GLib.get_home_dir(), '~');
            if (synced > 0 && !Main.sessionMode.isLocked) {
                let thumb = null;
                if (lastSyncedPath) {
                    try { thumb = Gio.FileIcon.new(Gio.File.new_for_path(lastSyncedPath)); } catch (_e) {}
                }
                const dirUri = GLib.filename_to_uri(targetDir, null);
                this._notifyGallery(
                    `Galeria · ${devName}`,
                    synced === 1 ? `1 nova foto salva em ${prettyDir}.` : `${synced} novas fotos salvas em ${prettyDir}.`,
                    {
                        gicon: thumb,
                        onActivate: () => this._hub.openGalleryInPhotos(),
                        actions: [
                            {label: 'Abrir Galeria', cb: () => this._hub.openGalleryInPhotos()},
                            {
                                label: 'Abrir pasta',
                                cb: () => {
                                    try { Gio.AppInfo.launch_default_for_uri(dirUri, null); } catch (_e) {}
                                },
                            },
                        ],
                    }
                );
            } else if (!quiet && !Main.sessionMode.isLocked) {
                this._notifyGallery(`Galeria · ${devName}`, `Tudo atualizado em ${prettyDir} — nenhuma foto nova.`);
            }
        } finally {
            global._shelldeck?.livePill?.clearTask?.('pixel-sync');
            this._gallerySyncing = false;
            this._hub.state.s26.gallerySyncing = false;
            this._hub._emit();
        }
        return {synced};
    }

    _notifyGallery(title, body, {gicon = null, onActivate = null, actions = []} = {}) {
        if (this._destroyed)
            return;
        try {
            if (!this._notifSource) {
                this._notifSource = new MessageTray.Source({
                    title: 'Galeria',
                    iconName: 'folder-pictures-symbolic',
                });
                this._notifSource.connect('destroy', () => {
                    this._notifSource = null;
                });
                Main.messageTray.add(this._notifSource);
            }
            const opts = {
                source: this._notifSource,
                title,
                body,
                urgency: MessageTray.Urgency.NORMAL,
            };
            if (gicon)
                opts.gicon = gicon;
            else
                opts.iconName = 'folder-pictures-symbolic';
            const n = new MessageTray.Notification(opts);
            if (typeof onActivate === 'function') {
                n.connect('activated', () => {
                    if (!this._destroyed) {
                        try { onActivate(); } catch (_e) {}
                    }
                });
            }
            for (const act of actions) {
                if (!act?.label || typeof act.cb !== 'function')
                    continue;
                n.addAction(act.label, () => {
                    if (!this._destroyed) {
                        try { act.cb(); } catch (_e) {}
                    }
                });
            }
            this._notifSource.addNotification(n);
        } catch (e) {
            console.error(`[meny] galaxyContinuity notify: ${e.message}`);
            Main.notify(title, body);
        }
    }

    async _collectExistingBasenames(rootDir) {
        const set = new Set();
        let visited = 0;
        const walk = (dirPath, depth) => new Promise(resolve => {
            if (depth > 2 || visited >= MAX_SCAN_ENTRIES || !GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
                resolve();
                return;
            }
            const d = Gio.File.new_for_path(dirPath);
            d.enumerate_children_async(
                'standard::name,standard::type,standard::is-hidden',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                GLib.PRIORITY_DEFAULT_IDLE,
                this._cancellable,
                (dir, res) => {
                    try {
                        const en = dir.enumerate_children_finish(res);
                        const subDirs = [];
                        const readBatch = () => {
                            if (visited >= MAX_SCAN_ENTRIES || this._destroyed) {
                                try { en.close(null); } catch (_e) {}
                                resolve();
                                return;
                            }
                            en.next_files_async(100, GLib.PRIORITY_DEFAULT_IDLE, this._cancellable, async (e, r2) => {
                                try {
                                    const infos = e.next_files_finish(r2) ?? [];
                                    if (!infos.length) {
                                        try { e.close(null); } catch (_e) {}
                                        for (const sd of subDirs) {
                                            if (visited >= MAX_SCAN_ENTRIES || this._destroyed) break;
                                            await walk(sd, depth + 1);
                                        }
                                        resolve();
                                        return;
                                    }
                                    for (const info of infos) {
                                        if (++visited > MAX_SCAN_ENTRIES) break;
                                        if (info.get_is_hidden()) continue;
                                        const name = info.get_name();
                                        const ftype = info.get_file_type();
                                        if (ftype === Gio.FileType.DIRECTORY)
                                            subDirs.push(GLib.build_filenamev([dirPath, name]));
                                        else if (ftype === Gio.FileType.REGULAR && IMAGE_EXT.test(name))
                                            set.add(name);
                                    }
                                    readBatch();
                                } catch (_e2) {
                                    try { e.close(null); } catch (_e) {}
                                    resolve();
                                }
                            });
                        };
                        readBatch();
                    } catch (_e) { resolve(); }
                }
            );
        });
        await walk(rootDir, 0);
        return set;
    }

    async scanLocalGalleryRecursive(limit = 12, force = false) {
        // Cache de 30 s, single-flight, sem rodar bloqueado e sem sniffing standard::icon por arquivo (C1, C5)
        if (this._destroyed || Main.sessionMode.isLocked)
            return this._hub.state.s26.recentPhotos ?? [];
        if (this._scanBusy) {
            if (force) this._rescanPending = true;
            return this._hub.state.s26.recentPhotos ?? [];
        }
        const now = Date.now();
        if (!force && this._lastGalleryScanAt && now - this._lastGalleryScanAt < GALLERY_SCAN_TTL_MS)
            return this._hub.state.s26.recentPhotos ?? [];

        const rootDir = this._hub.getGalleryDir();
        if (!rootDir || !GLib.file_test(rootDir, GLib.FileTest.IS_DIR)) {
            this._hub.state.s26.recentPhotos = [];
            this._hub.state.s26.galleryCount = 0;
            this._lastGalleryScanAt = now;
            return [];
        }

        this._scanBusy = true;
        try {
            const top = []; // mantém no máximo `limit` itens ordenados por mtime desc
            let totalImages = 0;
            let visited = 0;

            const consider = (name, full, mtime) => {
                totalImages++;
                if (top.length < limit || mtime > top[top.length - 1].mtime) {
                    top.push({name, path: full, mtime});
                    top.sort((a, b) => b.mtime - a.mtime);
                    if (top.length > limit) top.length = limit;
                }
            };

            const walk = (dirPath, depth) => new Promise(resolve => {
                if (depth > 2 || visited >= MAX_SCAN_ENTRIES || this._destroyed || Main.sessionMode.isLocked) {
                    resolve();
                    return;
                }
                const d = Gio.File.new_for_path(dirPath);
                d.enumerate_children_async(
                    'standard::name,standard::type,time::modified,standard::is-hidden',
                    Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
                    GLib.PRIORITY_DEFAULT_IDLE,
                    this._cancellable,
                    (dir, res) => {
                        try {
                            const en = dir.enumerate_children_finish(res);
                            const subDirs = [];
                            const readBatch = () => {
                                if (visited >= MAX_SCAN_ENTRIES || this._destroyed || Main.sessionMode.isLocked) {
                                    try { en.close(null); } catch (_e) {}
                                    resolve();
                                    return;
                                }
                                en.next_files_async(100, GLib.PRIORITY_DEFAULT_IDLE, this._cancellable, async (e, r2) => {
                                    try {
                                        const infos = e.next_files_finish(r2) ?? [];
                                        if (!infos.length) {
                                            try { e.close(null); } catch (_e) {}
                                            for (const sd of subDirs) {
                                                if (visited >= MAX_SCAN_ENTRIES || this._destroyed || Main.sessionMode.isLocked)
                                                    break;
                                                await walk(sd, depth + 1);
                                            }
                                            resolve();
                                            return;
                                        }
                                        for (const info of infos) {
                                            if (++visited > MAX_SCAN_ENTRIES) break;
                                            if (info.get_is_hidden()) continue;
                                            const name = info.get_name();
                                            const ftype = info.get_file_type();
                                            const full = GLib.build_filenamev([dirPath, name]);
                                            if (ftype === Gio.FileType.DIRECTORY) {
                                                subDirs.push(full);
                                            } else if (ftype === Gio.FileType.REGULAR && IMAGE_EXT.test(name)) {
                                                const mt = info.get_modification_date_time()?.to_unix() ?? 0;
                                                consider(name, full, mt);
                                            }
                                        }
                                        readBatch();
                                    } catch (_e2) {
                                        try { e.close(null); } catch (_e) {}
                                        resolve();
                                    }
                                });
                            };
                            readBatch();
                        } catch (_e) { resolve(); }
                    }
                );
            });

            await walk(rootDir, 0);
            if (this._destroyed) return [];
            const defaultImgIcon = Gio.ThemedIcon.new('image-x-generic-symbolic');
            const finalItems = top.map(it => ({...it, icon: defaultImgIcon}));
            this._hub.state.s26.recentPhotos = finalItems;
            this._hub.state.s26.galleryCount = totalImages;
            this._lastGalleryScanAt = Date.now();
            return finalItems;
        } finally {
            this._scanBusy = false;
            if (this._rescanPending && !this._destroyed && !Main.sessionMode.isLocked) {
                this._rescanPending = false;
                this.scanLocalGalleryRecursive(limit, true).then(() => this._hub._emit()).catch(() => {});
            }
        }
    }

    async copyPhotoToClipboard(path) {
        if (!path || this._destroyed) return false;
        const lower = path.toLowerCase();
        const mime = lower.endsWith('.png')
            ? 'image/png'
            : (lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg' : null);

        if (mime) {
            const bytes = await readBytesLimitedAsync(path, MAX_CLIP_IMG_BYTES, this._cancellable);
            if (bytes && !this._destroyed) {
                try {
                    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, mime, bytes);
                    const devName = this._hub.state.s26.name || 'Smartphone';
                    this._hub.notifyDevice('s26', `Galeria · ${devName}`, `Imagem "${GLib.path_get_basename(path)}" copiada — pronta para Ctrl+V.`);
                    return true;
                } catch (_e) {}
            }
        }
        try {
            const uri = `${Gio.File.new_for_path(path).get_uri()}\r\n`;
            St.Clipboard.get_default().set_content(
                St.ClipboardType.CLIPBOARD,
                'text/uri-list',
                new GLib.Bytes(new TextEncoder().encode(uri))
            );
            const devName = this._hub.state.s26.name || 'Smartphone';
            this._hub.notifyDevice('s26', `Galeria · ${devName}`, `"${GLib.path_get_basename(path)}" copiado.`);
            return true;
        } catch (_e) {
            return false;
        }
    }

    openGalleryInPhotos() {
        const dir = this._hub.getGalleryDir();
        try { GLib.mkdir_with_parents(dir, 0o700); } catch (_e) {}
        const newest = this._hub.state.s26.recentPhotos?.[0]?.path;
        if (newest && GLib.file_test(newest, GLib.FileTest.IS_REGULAR)) {
            try {
                Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(newest).get_uri(), null);
                return;
            } catch (_e) {}
        }
        try {
            Gio.AppInfo.launch_default_for_uri(Gio.File.new_for_path(dir).get_uri(), null);
        } catch (_e) {}
    }

    checkSyncthingLocal(force = false) {
        if (this._destroyed) return;
        const now = Date.now();
        if (!force && now - this._lastSyncthingCheck < 60_000) return;
        this._lastSyncthingCheck = now;

        const base = (this._settings.get_string('galaxy-gallery-syncthing-url') || '').trim().replace(/\/+$/, '');
        if (!isLocalSyncthingUrl(base)) {
            if (this._hub.state.s26.syncthingOnline) {
                this._hub.state.s26.syncthingOnline = false;
                this._hub._emit(); // C10
            }
            return;
        }
        try {
            const msg = Soup.Message.new('GET', `${base}/rest/noauth/health`);
            if (!msg) return;
            msg.set_flags(Soup.MessageFlags.NO_REDIRECT);
            this._soup.send_and_read_async(msg, GLib.PRIORITY_DEFAULT_IDLE, this._cancellable, (sess, res) => {
                if (this._destroyed) return;
                let ok = false;
                try {
                    sess.send_and_read_finish(res);
                    ok = msg.get_status() === 200;
                } catch (_e) {}
                if (this._hub.state.s26.syncthingOnline !== ok) {
                    this._hub.state.s26.syncthingOnline = ok;
                    this._hub._emit();
                }
            });
        } catch (_e) {}
    }

    openSyncthingUi() {
        const base = (this._settings.get_string('galaxy-gallery-syncthing-url') || '').trim();
        if (!isLocalSyncthingUrl(base)) {
            this._hub.notifyDevice('s26', 'Syncthing', 'Por segurança, apenas endereços locais (127.0.0.1 / localhost) são aceitos.');
            return;
        }
        try { Gio.AppInfo.launch_default_for_uri(base, null); } catch (_e) {}
    }

    // ── 2) Multi Control (Mouse e Teclado do PC no S26 + Gatilho de Borda) ─
    _stopMultiControlProc() {
        const proc = this._mcProc;
        if (!proc) return;
        this._mcProc = null;
        this._mcDyingProcs.add(proc);
        try { proc.send_signal(15); } catch (_e) {
            try { proc.force_exit(); } catch (_e2) {}
            this._mcDyingProcs.delete(proc);
            return;
        }
        // Fallback force_exit após 2 s; _mcDyingProcs garante limpeza também no destroy() (C8)
        let tid = 0;
        tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
            this._mcKillTimers.delete(tid);
            if (this._mcDyingProcs.has(proc)) {
                try { proc.force_exit(); } catch (_e) {}
                this._mcDyingProcs.delete(proc);
            }
            return GLib.SOURCE_REMOVE;
        });
        this._mcKillTimers.add(tid);
    }

    async toggleMultiControl() {
        const devName = this._hub.state.s26.name || 'Smartphone';
        if (this._mcProc) {
            this._stopMultiControlProc();
            this._hub.state.s26.multiControlRunning = false;
            this._hub._emit();
            this._hub.notifyDevice('s26', `Multi Control · ${devName}`, 'Controle de mouse e teclado encerrado.');
            return;
        }
        if (this._mcStarting) return;
        this._mcStarting = true;
        try {
            const mode = this._settings.get_string('galaxy-multicontrol-mode') || 'uhid';
            let argv;
            if (mode === 'otg') {
                argv = ['scrcpy', '--otg', `--window-title=Multi Control (OTG) · ${devName}`];
            } else {
                let serial = this._hub.state.s26.adbSerial;
                if (!serial || !VALID_SERIAL.test(serial)) {
                    serial = await this._hub._requireAdbSerialAsync({notify: false});
                    if (this._destroyed || this._mcProc) return;
                }
                if (!serial || !VALID_SERIAL.test(serial)) {
                    this._hub.notifyDevice('s26', `Multi Control · ${devName}`, `Conecte ${devName} via ADB (Wi-Fi/USB) ou selecione o modo OTG nas configurações.`);
                    return;
                }
                argv = [
                    'scrcpy', '-s', serial,
                    '--no-video', '--no-audio',
                    '--mouse=uhid', '--keyboard=uhid',
                    `--window-title=Multi Control · ${devName}`,
                ];
            }

            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_PIPE);
            this._mcProc = proc;
            this._hub.state.s26.multiControlRunning = true;
            this._hub._emit();
            this._hub.notifyDevice('s26', 'Multi Control ativo', `Use seu mouse e teclado direto na tela de ${devName} (feche a janela para sair).`);
            proc.communicate_utf8_async(null, null, (p, res) => {
                let err = '';
                try { [, , err] = p.communicate_utf8_finish(res); } catch (_e) {}
                this._mcDyingProcs.delete(p);
                if (this._mcProc === p) {
                    this._mcProc = null;
                    this._hub.state.s26.multiControlRunning = false;
                    this._hub._emit();
                }
                if (!this._destroyed && !p.get_successful() && err && !/killed|terminated/i.test(err))
                    this._hub.notifyDevice('s26', `Multi Control · ${devName}`, err.trim().slice(0, 140));
            });
        } catch (e) {
            this._hub.notifyDevice('s26', `Multi Control · ${devName}`, `Erro ao iniciar: ${e.message}`);
        } finally {
            this._mcStarting = false;
        }
    }

    _syncEdgeTrigger() {
        this._destroyEdgeTrigger();
        if (this._destroyed || Main.sessionMode.isLocked) return;
        const edge = this._settings.get_string('galaxy-multicontrol-edge') || 'off';
        if (edge !== 'right' && edge !== 'left') return;

        const mon = Main.layoutManager.primaryMonitor;
        if (!mon) return;

        const stripH = Math.round(mon.height * 0.56);
        const stripY = Math.round(mon.y + (mon.height - stripH) / 2);
        const stripX = edge === 'right' ? (mon.x + mon.width - 2) : mon.x;

        const actor = new St.Widget({
            style_class: 'sd-galaxy-mc-edge',
            reactive: true,
            x: stripX,
            y: stripY,
            width: 2,
            height: stripH,
        });
        actor.connect('enter-event', () => {
            if (this._destroyed || Main.sessionMode.isLocked) return Clutter.EVENT_PROPAGATE;
            this._clearEdgeHover();
            this._edgeHoverId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 520, () => {
                this._edgeHoverId = 0;
                if (this._destroyed || Main.sessionMode.isLocked) return GLib.SOURCE_REMOVE;
                if (this._mcProc) {
                    const win = global.get_window_actors()
                        .map(a => a.meta_window)
                        .find(w => w && /^Multi Control/i.test(w.get_title?.() || ''));
                    if (win) win.activate(global.get_current_time());
                } else if (this._hub.state.s26.adbSerial || this._settings.get_string('galaxy-multicontrol-mode') === 'otg') {
                    this.toggleMultiControl();
                }
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('leave-event', () => {
            this._clearEdgeHover();
            return Clutter.EVENT_PROPAGATE;
        });

        Main.layoutManager.addChrome(actor, {affectsStruts: false, trackFullscreen: true});
        this._edgeActor = actor;

        if (!this._monSigId)
            this._monSigId = Main.layoutManager.connect('monitors-changed', () => this._syncEdgeTrigger());
    }

    _clearEdgeHover() {
        if (this._edgeHoverId) {
            GLib.source_remove(this._edgeHoverId);
            this._edgeHoverId = 0;
        }
    }

    _destroyEdgeTrigger() {
        this._clearEdgeHover();
        if (this._edgeActor) {
            try { Main.layoutManager.removeChrome(this._edgeActor); } catch (_e) {}
            try { this._edgeActor.destroy(); } catch (_e) {}
            this._edgeActor = null;
        }
    }

    // ── 3) Apps Recentes do S26 (Continuidade de Apps) ───────────────────
    async refreshRecentApps(force = false) {
        if (this._destroyed || this._recentAppsBusy) return;
        const serial = this._hub.state.s26.adbSerial;
        if (!serial || !VALID_SERIAL.test(serial)) {
            if (this._hub.state.s26.recentApps.length) {
                this._hub.state.s26.recentApps = [];
                this._hub._emit();
            }
            return;
        }
        const now = Date.now();
        if (!force && now - this._lastRecentAppsAt < 60_000) return;
        this._lastRecentAppsAt = now;
        this._recentAppsBusy = true;

        try {
            const res = await runSubprocess(
                ['adb', '-s', serial, 'shell', 'dumpsys', 'activity', 'recents'],
                4500,
                this._cancellable
            );
            if (!res.ok || !res.out || this._destroyed) return;
            const seen = new Set();
            const found = [];
            const re = /baseIntent=[^\n]*?cmp=([a-zA-Z0-9_.-]+)\//g;
            let m;
            while ((m = re.exec(res.out)) !== null) {
                const pkg = m[1];
                if (!VALID_PKG.test(pkg) || seen.has(pkg) || IGNORED_RECENT_PKGS.has(pkg))
                    continue;
                if (/^(com\.android\.|com\.google\.android\.gms|com\.samsung\.android\.oneconnect\.stub)/.test(pkg))
                    continue;
                seen.add(pkg);
                found.push({pkg, label: friendlyAndroidAppName(pkg)});
                if (found.length >= 6) break;
            }
            this._hub.state.s26.recentApps = found;
            this._hub._emit();
        } finally {
            this._recentAppsBusy = false;
        }
    }

    // ── 4) Auto-Switch Inteligente dos Galaxy Buds 4 Pro (C6) ────────────
    _syncAutoSwitch() {
        if (this._mprisSubId) {
            try { Gio.DBus.session.signal_unsubscribe(this._mprisSubId); } catch (_e) {}
            this._mprisSubId = 0;
        }
        if (this._destroyed || !this._settings.get_boolean('galaxy-buds-autoswitch'))
            return;
        try {
            this._mprisSubId = Gio.DBus.session.signal_subscribe(
                null,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                '/org/mpris/MediaPlayer2',
                'org.mpris.MediaPlayer2.Player',
                Gio.DBusSignalFlags.NONE,
                (_conn, _sender, _path, _iface, _sig, params) => {
                    if (this._destroyed || Main.sessionMode.isLocked) return;
                    try {
                        const [, changed] = params.recursiveUnpack();
                        if (changed?.PlaybackStatus === 'Playing')
                            this._maybePullBudsToPc().catch(() => {});
                    } catch (_e) {}
                }
            );
        } catch (e) {
            console.error(`[meny] galaxy mpris autoswitch: ${e.message}`);
        }
    }

    _hasLocalMprisPlaying() {
        return new Promise(resolve => {
            try {
                Gio.DBus.session.call(
                    'org.freedesktop.DBus',
                    '/org/freedesktop/DBus',
                    'org.freedesktop.DBus',
                    'ListNames',
                    null,
                    new GLib.VariantType('(as)'),
                    Gio.DBusCallFlags.NONE,
                    2000,
                    this._cancellable,
                    (conn, res) => {
                        if (this._destroyed) { resolve(false); return; }
                        try {
                            const [names] = conn.call_finish(res).deepUnpack();
                            // Ignora players espelhados do celular via GSConnect/KDE Connect (C6)
                            const localPlayers = names.filter(
                                n => n.startsWith('org.mpris.MediaPlayer2.')
                                    && !/kdeconnect|gsconnect/i.test(n)
                            );
                            if (!localPlayers.length) { resolve(false); return; }
                            let pending = localPlayers.length;
                            let found = false;
                            for (const busName of localPlayers) {
                                Gio.DBus.session.call(
                                    busName,
                                    '/org/mpris/MediaPlayer2',
                                    'org.freedesktop.DBus.Properties',
                                    'Get',
                                    new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'PlaybackStatus']),
                                    new GLib.VariantType('(v)'),
                                    Gio.DBusCallFlags.NO_AUTO_START,
                                    1500,
                                    this._cancellable,
                                    (c2, r2) => {
                                        try {
                                            const [v] = c2.call_finish(r2).deepUnpack();
                                            const st = v?.deepUnpack?.() ?? v;
                                            if (st === 'Playing' && !found) {
                                                found = true;
                                                resolve(true);
                                            }
                                        } catch (_e) {}
                                        if (--pending === 0 && !found)
                                            resolve(false);
                                    }
                                );
                            }
                        } catch (_e) { resolve(false); }
                    }
                );
            } catch (_e) { resolve(false); }
        });
    }

    async _maybePullBudsToPc() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        if (!this._settings.get_boolean('galaxy-buds-autoswitch')) return;
        const b = this._hub.state.buds;
        if (!b.mac || b.connected) return;
        const now = Date.now();
        if (now - this._lastAutoSwitchAt < 45_000) return;
        if (now - this._manualBudsDisconnectAt < 90_000) return;

        // Confirma que existe player LOCAL tocando (e não mídia do próprio celular via GSConnect — C6)
        const localPlaying = await this._hasLocalMprisPlaying();
        if (!localPlaying || this._destroyed || Main.sessionMode.isLocked || this._hub.state.buds.connected)
            return;
        this._lastAutoSwitchAt = Date.now();
        this._hub.connectBudsAutoSwitch?.().catch(() => {});
    }

    onIncomingCall() {
        if (this._destroyed || !this._settings.get_boolean('galaxy-buds-autoswitch'))
            return;
        try {
            Gio.DBus.session.call(
                'org.freedesktop.DBus',
                '/org/freedesktop/DBus',
                'org.freedesktop.DBus',
                'ListNames',
                null,
                new GLib.VariantType('(as)'),
                Gio.DBusCallFlags.NONE,
                2000,
                this._cancellable,
                (conn, res) => {
                    if (this._destroyed) return;
                    try {
                        const [names] = conn.call_finish(res).deepUnpack();
                        for (const busName of names) {
                            if (!busName.startsWith('org.mpris.MediaPlayer2.') || /kdeconnect|gsconnect/i.test(busName))
                                continue;
                            Gio.DBus.session.call(
                                busName,
                                '/org/mpris/MediaPlayer2',
                                'org.mpris.MediaPlayer2.Player',
                                'Pause',
                                null,
                                null,
                                Gio.DBusCallFlags.NO_AUTO_START,
                                1500,
                                null,
                                () => {}
                            );
                        }
                    } catch (_e) {}
                }
            );
        } catch (_e) {}
    }

    // ── 5) Instant Hotspot 5G (1-Clique + Aviso Offline — C7) ────────────
    _setupNetworkMonitor() {
        try {
            this._netMon = Gio.NetworkMonitor.get_default();
            this._hub.state.s26.networkOffline = !this._netMon.get_network_available();
            this._netSigId = this._netMon.connect('network-changed', (_m, available) => {
                if (this._destroyed) return;
                this._hub.state.s26.networkOffline = !available;
                this._hub._emit();
                if (!available)
                    this._maybeNotifyInstantHotspot();
            });
        } catch (_e) {}
    }

    _maybeNotifyInstantHotspot() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        if (!this._settings.get_boolean('galaxy-hotspot-auto-prompt')) return;
        const ssid = (this._settings.get_string('galaxy-hotspot-ssid') || '').trim();
        const hasDevice = Boolean(this._hub.state.s26.adbSerial || ssid);
        if (!hasDevice) return;
        const now = Date.now();
        if (now - this._lastOfflinePromptAt < 600_000) return;
        this._lastOfflinePromptAt = now;
        const devName = this._hub.state.s26.name || 'Smartphone';
        this._hub.notifyDevice(
            's26',
            'Sem internet — Instant Hotspot 5G',
            ssid
                ? `Abra o applet Ecossistema → ${devName} e clique em "Hotspot 5G" para conectar à rede "${ssid}".`
                : `Abra o applet Ecossistema → ${devName} e clique em "Hotspot 5G" para ativar o roteador do celular.`
        );
    }

    async connectInstantHotspot() {
        if (this._destroyed || this._hotspotBusy) return true;
        this._hotspotBusy = true;
        try {
            const ssid = (this._settings.get_string('galaxy-hotspot-ssid') || '').trim();
            // Rejeita SSID com controle, > 64 chars ou hífen inicial (C7)
            const safeSsid = ssid && ssid.length <= 64 && !/[\r\n\0]/.test(ssid) && !ssid.startsWith('-') ? ssid : '';
            const serial = this._hub.state.s26.adbSerial;
            let triggeredPhone = false;

            if (serial && VALID_SERIAL.test(serial)) {
                await runSubprocess(['adb', '-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'], 3000, this._cancellable);
                const tether = await runSubprocess(
                    ['adb', '-s', serial, 'shell', 'cmd', 'connectivity', 'start-tethering', 'wifi'],
                    4000,
                    this._cancellable
                );
                if (!tether.ok) {
                    await runSubprocess(
                        ['adb', '-s', serial, 'shell', 'am', 'start', '-n', 'com.android.settings/.TetherSettings'],
                        4000,
                        this._cancellable
                    );
                }
                triggeredPhone = true;
            }

            if (safeSsid && !this._destroyed) {
                const devName = this._hub.state.s26.name || 'Smartphone';
                this._hub.notifyDevice('s26', 'Instant Hotspot 5G', `Conectando à rede "${safeSsid}" de ${devName}…`);
                if (triggeredPhone) {
                    await new Promise(resolve => {
                        this._hotspotResolve = resolve;
                        this._hotspotTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
                            this._hotspotTimerId = 0;
                            const fn = this._hotspotResolve;
                            this._hotspotResolve = null;
                            fn?.();
                            return GLib.SOURCE_REMOVE;
                        });
                    });
                    if (this._destroyed) return true;
                }
                // safeSsid já rejeita hífen inicial (C7); nmcli trata '--' como nome de conexão se usado após 'id'
                let nm = await runSubprocess(['nmcli', 'connection', 'up', 'id', safeSsid], 15_000, this._cancellable);
                if (!nm.ok && !this._destroyed)
                    nm = await runSubprocess(['nmcli', 'device', 'wifi', 'connect', safeSsid], 15_000, this._cancellable);
                if (!this._destroyed) {
                    this._hub.notifyDevice(
                        's26',
                        'Instant Hotspot 5G',
                        nm.ok
                            ? `Conectado ao Hotspot 5G "${safeSsid}"!`
                            : `Ative o Roteador Wi-Fi em ${this._hub.state.s26.name || 'seu celular'} (a rede não apareceu ainda).`
                    );
                }
                return true;
            }

            return triggeredPhone;
        } finally {
            this._hotspotBusy = false;
        }
    }

    destroy() {
        this._destroyed = true;
        try { this._cancellable.cancel(); } catch (_e) {}
        this._destroyEdgeTrigger();
        if (this._monSigId) {
            try { Main.layoutManager.disconnect(this._monSigId); } catch (_e) {}
            this._monSigId = 0;
        }
        if (this._galleryTimerId) {
            GLib.source_remove(this._galleryTimerId);
            this._galleryTimerId = 0;
        }
        if (this._hotspotTimerId) {
            GLib.source_remove(this._hotspotTimerId);
            this._hotspotTimerId = 0;
        }
        if (this._hotspotResolve) {
            const fn = this._hotspotResolve;
            this._hotspotResolve = null;
            fn();
        }
        if (this._mprisSubId) {
            try { Gio.DBus.session.signal_unsubscribe(this._mprisSubId); } catch (_e) {}
            this._mprisSubId = 0;
        }
        if (this._netMon && this._netSigId) {
            try { this._netMon.disconnect(this._netSigId); } catch (_e) {}
            this._netSigId = 0;
        }
        for (const tid of this._mcKillTimers)
            GLib.source_remove(tid);
        this._mcKillTimers.clear();
        for (const p of this._mcDyingProcs) {
            try { p.force_exit(); } catch (_e) {}
        }
        this._mcDyingProcs.clear();
        if (this._mcProc) {
            try { this._mcProc.send_signal(15); } catch (_e) {}
            try { this._mcProc.force_exit(); } catch (_e2) {}
            this._mcProc = null;
        }
        try { this._notifSource?.destroy?.(); } catch (_e) {}
        this._notifSource = null;
        try { this._soup?.abort(); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}
