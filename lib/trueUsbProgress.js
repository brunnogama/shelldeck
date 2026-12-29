// Progresso Real de Cópia USB (incorpora true-usb-progress@ktauchathuranga.github.io):
// - Monitora /sys/block/<dev>/stat e /proc/meminfo (Dirty + Writeback) sem subprocessos.
// - Só ativa o polling quando há pelo menos um dispositivo USB removível conectado (0% CPU ocioso).
// - Exibe notificação flutuante no padrão gnome-blur do ShellDeck com velocidade real (MB/s),
//   bytes transferidos, cache pendente do kernel, barra de progresso real e botão "Ejetar" ao concluir.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';

const DEC = new TextDecoder();
const SECTOR_BYTES = 512;
const POLL_MS = 1000;
const ACTIVE_BPS_THRESHOLD = 48 * 1024;   // 48 KB/s para considerar transferência ativa
const IDLE_BPS_THRESHOLD = 16 * 1024;     // 16 KB/s para considerar ocioso
const MIN_NOTIFY_BYTES = 512 * 1024;      // 512 KB mínimo para exibir "Concluído"

function readFileText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? DEC.decode(bytes) : '';
    } catch (_e) {
        return '';
    }
}

function fmtBytes(b) {
    if (!Number.isFinite(b) || b <= 0) return '0 B';
    if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
    if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.round(b / 1024)} KB`;
    return `${Math.round(b)} B`;
}

function fmtSpeed(bps) {
    if (!Number.isFinite(bps) || bps < 1024) return '0 KB/s';
    if (bps >= 1073741824) return `${(bps / 1073741824).toFixed(2)} GB/s`;
    if (bps >= 1048576) return `${(bps / 1048576).toFixed(1)} MB/s`;
    return `${Math.round(bps / 1024)} KB/s`;
}

function readDirtyWritebackBytes() {
    const txt = readFileText('/proc/meminfo');
    if (!txt) return 0;
    const dM = txt.match(/^Dirty:\s+(\d+)\s+kB/m);
    const wM = txt.match(/^Writeback:\s+(\d+)\s+kB/m);
    const dirtyKb = dM ? parseInt(dM[1], 10) : 0;
    const wbKb = wM ? parseInt(wM[1], 10) : 0;
    return (dirtyKb + wbKb) * 1024;
}

function readBlockStat(devName) {
    const txt = readFileText(`/sys/block/${devName}/stat`).trim();
    if (!txt) return null;
    const parts = txt.split(/\s+/);
    if (parts.length < 9) return null;
    return {
        readBytes: parseInt(parts[2], 10) * SECTOR_BYTES,
        writeBytes: parseInt(parts[6], 10) * SECTOR_BYTES,
        inFlight: parseInt(parts[8], 10) || 0,
    };
}

function isUsbBlockDevice(devName) {
    if (!devName || /^(loop|ram|zram|dm-|md|sr|nbd)/.test(devName))
        return false;
    try {
        const link = GLib.file_read_link(`/sys/block/${devName}`);
        if (link && link.includes('/usb'))
            return true;
    } catch (_e) {}
    const rem = readFileText(`/sys/block/${devName}/removable`).trim();
    if (rem === '1') {
        // Confirma que não é disco interno SATA/NVMe não-USB se possível
        const uevent = readFileText(`/sys/block/${devName}/device/uevent`);
        if (uevent && /usb/i.test(uevent))
            return true;
        // Fallback: removível com tamanho > 0
        const sz = parseInt(readFileText(`/sys/block/${devName}/size`).trim(), 10) || 0;
        return sz > 0;
    }
    return false;
}

function scanUsbDevices(volumeMonitor) {
    const result = new Map(); // devName -> {devName, label, mount}
    try {
        const dir = Gio.File.new_for_path('/sys/block');
        const iter = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = iter.next_file(null)) !== null) {
            const devName = info.get_name();
            if (!isUsbBlockDevice(devName))
                continue;
            const model = readFileText(`/sys/block/${devName}/device/model`).trim();
            result.set(devName, {
                devName,
                label: model || `USB (${devName})`,
                mount: null,
            });
        }
        iter.close(null);
    } catch (_e) {}

    if (!result.size)
        return result;

    // Associa nome amigável e Gio.Mount a partir do VolumeMonitor
    try {
        const mounts = volumeMonitor?.get_mounts?.() ?? [];
        for (const m of mounts) {
            const vol = m.get_volume?.();
            const unixDev = vol?.get_identifier?.('unix-device') || '';
            if (!unixDev) continue;
            const base = GLib.path_get_basename(unixDev); // ex.: sdb1
            for (const [devName, entry] of result) {
                if (base === devName || base.startsWith(devName)) {
                    entry.label = m.get_name?.() || vol?.get_name?.() || entry.label;
                    entry.mount = m;
                }
            }
        }
    } catch (_e) {}

    return result;
}

export class TrueUsbProgressController {
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._locked = false;
        this._vm = null;
        this._pollId = 0;
        this._dismissId = 0;
        this._rescanId = 0;
        this._hovering = false;
        this._devices = new Map();
        this._tracks = new Map(); // devName -> state
        this._activeDev = null;

        this._wrap = null;
        this._blur = null;
        this._visible = false;
        this._pulsePhase = 0;
    }

    enable() {
        this._destroyed = false;
        this._vm = Gio.VolumeMonitor.get();
        this._vm.connectObject(
            'mount-added', () => this._scheduleRescan(),
            'mount-removed', () => this._scheduleRescan(),
            'volume-added', () => this._scheduleRescan(),
            'volume-removed', () => this._scheduleRescan(),
            'drive-connected', () => this._scheduleRescan(),
            'drive-disconnected', () => this._scheduleRescan(),
            this
        );
        this._settings.connectObject(
            'changed::true-usb-progress-enabled', () => this._syncEnabled(),
            this
        );
        this._syncEnabled();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this._hideToast(true);
    }

    _syncEnabled() {
        if (this._destroyed) return;
        const on = this._settings?.get_boolean('true-usb-progress-enabled') ?? true;
        if (!on) {
            this._stopPolling();
            this._hideToast(true);
            return;
        }
        this._rescanDevices();
    }

    _scheduleRescan() {
        if (this._destroyed) return;
        if (this._rescanId) {
            GLib.source_remove(this._rescanId);
            this._rescanId = 0;
        }
        this._rescanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
            this._rescanId = 0;
            if (!this._destroyed)
                this._rescanDevices();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rescanDevices() {
        if (this._destroyed || !(this._settings?.get_boolean('true-usb-progress-enabled') ?? true))
            return;
        this._devices = scanUsbDevices(this._vm);

        // Limpa rastreamento de dispositivos removidos
        for (const devName of [...this._tracks.keys()]) {
            if (!this._devices.has(devName)) {
                this._tracks.delete(devName);
                if (this._activeDev === devName) {
                    this._activeDev = null;
                    this._hideToast();
                }
            }
        }

        if (this._devices.size > 0)
            this._startPolling();
        else
            this._stopPolling();
    }

    _startPolling() {
        if (this._pollId || this._destroyed) return;
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            if (this._destroyed) {
                this._pollId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopPolling() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _tick() {
        if (this._locked || !this._devices.size)
            return;
        const now = GLib.get_monotonic_time() / 1_000_000;
        const dirtyBytes = readDirtyWritebackBytes();

        let bestActive = null;

        for (const [devName, dev] of this._devices) {
            const st = readBlockStat(devName);
            if (!st) continue;

            let tr = this._tracks.get(devName);
            if (!tr) {
                tr = {
                    devName,
                    lastRead: st.readBytes,
                    lastWrite: st.writeBytes,
                    lastTime: now,
                    active: false,
                    mode: 'write', // 'write' | 'read'
                    sessionRead: 0,
                    sessionWrite: 0,
                    idleTicks: 0,
                    peakDirty: 0,
                    readBps: 0,
                    writeBps: 0,
                    inFlight: 0,
                };
                this._tracks.set(devName, tr);
                continue;
            }

            const dt = Math.max(0.25, now - tr.lastTime);
            const dRead = Math.max(0, st.readBytes - tr.lastRead);
            const dWrite = Math.max(0, st.writeBytes - tr.lastWrite);
            tr.lastRead = st.readBytes;
            tr.lastWrite = st.writeBytes;
            tr.lastTime = now;
            tr.readBps = dRead / dt;
            tr.writeBps = dWrite / dt;
            tr.inFlight = st.inFlight;

            const writingNow = tr.writeBps >= ACTIVE_BPS_THRESHOLD || (tr.active && tr.mode === 'write' && (tr.writeBps >= IDLE_BPS_THRESHOLD || st.inFlight > 0));
            const readingNow = tr.readBps >= ACTIVE_BPS_THRESHOLD || (tr.active && tr.mode === 'read' && (tr.readBps >= IDLE_BPS_THRESHOLD || st.inFlight > 0));

            if (writingNow || readingNow) {
                if (!tr.active) {
                    tr.active = true;
                    tr.sessionRead = 0;
                    tr.sessionWrite = 0;
                    tr.peakDirty = dirtyBytes;
                    tr.mode = tr.writeBps >= tr.readBps ? 'write' : 'read';
                } else if (tr.writeBps > tr.readBps * 1.5 && tr.writeBps >= ACTIVE_BPS_THRESHOLD) {
                    tr.mode = 'write';
                } else if (tr.readBps > tr.writeBps * 1.5 && tr.readBps >= ACTIVE_BPS_THRESHOLD) {
                    tr.mode = 'read';
                }
                tr.sessionRead += dRead;
                tr.sessionWrite += dWrite;
                if (dirtyBytes > tr.peakDirty) tr.peakDirty = dirtyBytes;
                tr.idleTicks = 0;
                bestActive = {dev, tr, dirtyBytes};
            } else if (tr.active) {
                tr.idleTicks++;
                // Aguarda 2 ticks sem atividade e inFlight == 0; o flush real é garantido pelo `sync` em _showCompleted
                if (tr.idleTicks >= 2 && st.inFlight === 0) {
                    const total = tr.mode === 'write' ? tr.sessionWrite : tr.sessionRead;
                    const mode = tr.mode;
                    tr.active = false;
                    tr.sessionRead = 0;
                    tr.sessionWrite = 0;
                    tr.idleTicks = 0;
                    tr.peakDirty = 0;
                    if (total >= MIN_NOTIFY_BYTES && (this._settings?.get_boolean('true-usb-progress-notify-done') ?? true)) {
                        this._showCompleted(dev, mode, total);
                    } else if (this._activeDev === devName) {
                        this._hideToast();
                    }
                } else {
                    bestActive = {dev, tr, dirtyBytes};
                }
            }
        }

        if (bestActive) {
            this._activeDev = bestActive.dev.devName;
            this._renderActive(bestActive.dev, bestActive.tr, bestActive.dirtyBytes);
        }
    }

    _ensureToast() {
        if (this._wrap) return;
        const wrap = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-usb-toast popup-menu-content',
            reactive: true,
            visible: false,
        });
        wrap.connect('enter-event', () => {
            this._hovering = true;
            this._cancelDismiss();
            return Clutter.EVENT_PROPAGATE;
        });
        wrap.connect('leave-event', () => {
            this._hovering = false;
            if (this._doneMode)
                this._scheduleDismiss(3500);
            return Clutter.EVENT_PROPAGATE;
        });

        const topRow = new St.BoxLayout({style_class: 'sd-usb-top', x_expand: true});
        this._icon = new St.Icon({
            icon_name: 'drive-removable-media-usb-symbolic',
            icon_size: 20,
            style_class: 'sd-usb-ico',
            y_align: Clutter.ActorAlign.CENTER,
        });
        topRow.add_child(this._icon);

        const titleCol = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'spacing: 2px;',
        });
        this._titleLbl = new St.Label({text: 'USB', style_class: 'sd-usb-title'});
        this._titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._subLbl = new St.Label({text: '', style_class: 'sd-usb-sub'});
        this._subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        titleCol.add_child(this._titleLbl);
        titleCol.add_child(this._subLbl);
        topRow.add_child(titleCol);

        this._pctLbl = new St.Label({
            text: '',
            style_class: 'sd-usb-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        topRow.add_child(this._pctLbl);

        this._closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: 'Fechar aviso USB',
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        this._closeBtn.connect('clicked', () => this._hideToast());
        topRow.add_child(this._closeBtn);

        wrap.add_child(topRow);

        this._track = new St.Widget({
            style_class: 'sd-usb-track',
            x_expand: true,
            clip_to_allocation: true,
        });
        this._fill = new St.Widget({
            style_class: 'sd-usb-fill',
            width: 12,
        });
        this._track.add_child(this._fill);
        wrap.add_child(this._track);

        this._metaRow = new St.BoxLayout({style_class: 'sd-usb-meta-row', x_expand: true});
        this._metaLbl = new St.Label({
            text: '',
            style_class: 'sd-usb-meta',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._metaLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._metaRow.add_child(this._metaLbl);

        this._ejectBtn = new St.Button({
            label: 'Ejetar',
            style_class: 'button sd-usb-eject-btn',
            can_focus: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._ejectBtn.connect('clicked', () => this._ejectCurrent());
        this._metaRow.add_child(this._ejectBtn);
        wrap.add_child(this._metaRow);

        Main.layoutManager.addTopChrome(wrap, {affectsStruts: false, trackFullscreen: false});
        this._wrap = wrap;

        try {
            this._blur = new RoundedBlur(wrap, 18, {blurRadius: 34, brightness: 0.85});
        } catch (_e) {}

        wrap.connect('notify::allocation', () => this._syncPositionAndBlur());
    }

    _syncPositionAndBlur() {
        if (!this._wrap?.get_stage()) return;
        const mon = Main.layoutManager.primaryMonitor;
        if (mon) {
            const [, natW] = this._wrap.get_preferred_width(-1);
            const w = Math.max(340, Math.min(420, natW));
            const panelH = Main.layoutManager.panelBox?.height || 34;
            const x = Math.round(mon.x + (mon.width - w) / 2);
            const y = Math.round(mon.y + panelH + 14);
            this._wrap.set_width(w);
            this._wrap.set_position(x, y);
        }
        const [bx, by] = this._wrap.get_position();
        const [bw, bh] = this._wrap.get_size();
        if (bw > 0 && bh > 0)
            this._blur?.layout(bx, by, bw, bh);
    }

    _showToast() {
        this._ensureToast();
        this._cancelDismiss();
        if (this._visible) {
            this._syncPositionAndBlur();
            return;
        }
        this._visible = true;
        this._wrap.visible = true;
        if (this._blur?._root)
            this._blur._root.visible = true;
        this._syncPositionAndBlur();
        this._wrap.set({opacity: 0, translation_y: -14});
        this._wrap.ease({
            opacity: 255,
            translation_y: 0,
            duration: 200,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => this._syncPositionAndBlur(),
        });
    }

    _renderActive(dev, tr, dirtyBytes) {
        this._doneMode = false;
        this._ejectMount = dev.mount ?? null;
        this._showToast();

        this._fill.remove_style_class_name('sd-usb-fill-ok');
        this._icon.remove_style_class_name('sd-usb-ico-ok');
        this._ejectBtn.visible = false;

        const isWrite = tr.mode === 'write';
        this._titleLbl.text = dev.label;

        const trackW = Math.max(this._track.width || 310, 260);
        if (isWrite) {
            const written = tr.sessionWrite;
            const pending = Math.max(0, dirtyBytes);
            const denom = Math.max(1, written + pending);
            const pct = Math.max(2, Math.min(99, Math.round((100 * written) / denom)));
            const flushing = pending > 1024 * 1024 && tr.writeBps > 0;

            this._subLbl.text = flushing
                ? 'Gravando no USB · esvaziando cache do kernel'
                : 'Gravando no dispositivo USB…';
            this._pctLbl.text = `${pct}%`;
            this._metaLbl.text = `${fmtSpeed(tr.writeBps)} · ${fmtBytes(written)} gravados${pending > 512 * 1024 ? ` · Cache: ${fmtBytes(pending)}` : ''}`;

            this._fill.ease({
                x: 0,
                width: Math.max(10, Math.round((trackW * pct) / 100)),
                duration: 280,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            // Leitura do USB: progresso contínuo animado + velocidade real
            this._pulsePhase = (this._pulsePhase + 1) % 3;
            const barW = Math.round(trackW * 0.36);
            const targetX = Math.round(((trackW - barW) * this._pulsePhase) / 2);

            this._subLbl.text = 'Copiando do dispositivo USB…';
            this._pctLbl.text = fmtSpeed(tr.readBps);
            this._metaLbl.text = `${fmtBytes(tr.sessionRead)} lidos · Não remova o USB`;

            this._fill.ease({
                x: targetX,
                width: barW,
                duration: 450,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            });
        }
    }

    _getDeviceMountPaths(dev) {
        const paths = new Set();
        const base = dev?.devName || '';
        try {
            for (const m of this._vm?.get_mounts?.() ?? []) {
                const vol = m.get_volume?.();
                const udev = vol?.get_identifier?.('unix-device') || '';
                const part = udev.replace(/^\/dev\//, '');
                if (base && part && (part === base || part.startsWith(base))) {
                    const mp = m.get_root?.()?.get_path?.();
                    if (mp) paths.add(mp);
                }
            }
        } catch (_e) {}
        const fallback = dev?.mount?.get_root?.()?.get_path?.();
        if (fallback) paths.add(fallback);
        return [...paths];
    }

    _showCompleted(dev, mode, totalBytes) {
        this._doneMode = true;
        this._ejectMount = dev.mount ?? null;
        this._syncGen = (this._syncGen || 0) + 1;
        const myGen = this._syncGen;
        this._showToast();

        this._titleLbl.text = dev.label;
        this._pctLbl.text = '100%';
        this._ejectBtn.visible = Boolean(this._ejectMount);
        this._ejectBtn.reactive = true;
        this._ejectBtn.label = 'Ejetar';

        const markReady = (syncOk = true) => {
            if (this._destroyed || !this._doneMode || myGen !== this._syncGen) return;
            if (mode === 'write') {
                this._subLbl.text = syncOk
                    ? 'Cópia concluída · Seguro para remover'
                    : 'Cópia concluída · Ejete antes de remover';
                this._metaLbl.text = syncOk
                    ? `${fmtBytes(totalBytes)} transferidos · Cache sincronizado`
                    : `${fmtBytes(totalBytes)} transferidos · Falha ao sincronizar cache`;
            } else {
                this._subLbl.text = 'Leitura do USB concluída';
                this._metaLbl.text = `${fmtBytes(totalBytes)} transferidos`;
            }
            if (syncOk) {
                this._fill.add_style_class_name('sd-usb-fill-ok');
                this._icon.add_style_class_name('sd-usb-ico-ok');
            }
            const trackW = Math.max(this._track.width || 310, 260);
            this._fill.ease({
                x: 0,
                width: trackW,
                duration: 240,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            });
            this._syncPositionAndBlur();
            if (!this._hovering)
                this._scheduleDismiss(6500);
        };

        if (mode === 'write') {
            this._subLbl.text = 'Sincronizando cache no dispositivo…';
            this._metaLbl.text = `${fmtBytes(totalBytes)} transferidos · Aguarde o sync`;
            this._syncPositionAndBlur();
            const mountPaths = this._getDeviceMountPaths(dev);
            const argv = mountPaths.length ? ['sync', '-f', ...mountPaths] : ['sync'];
            try {
                const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
                p.wait_async(null, (proc, res) => {
                    let ok = false;
                    try {
                        proc.wait_finish(res);
                        ok = proc.get_successful();
                    } catch (_e) {
                        ok = false;
                    }
                    markReady(ok);
                });
            } catch (_e) {
                markReady(false);
            }
        } else {
            markReady(true);
        }
    }

    _ejectCurrent() {
        const m = this._ejectMount;
        if (!m) return;
        this._ejectBtn.reactive = false;
        this._ejectBtn.label = 'Ejetando…';
        const done = (ok, errMsg) => {
            if (this._destroyed) return;
            if (ok) {
                this._subLbl.text = 'Dispositivo ejetado com segurança';
                this._ejectBtn.visible = false;
                this._scheduleDismiss(2500);
            } else {
                this._ejectBtn.reactive = true;
                this._ejectBtn.label = 'Ejetar';
                this._metaLbl.text = errMsg || 'Dispositivo em uso';
            }
        };
        try {
            if (m.can_eject?.()) {
                m.eject_with_operation(Gio.MountUnmountFlags.NONE, null, null, (mount, res) => {
                    try {
                        mount.eject_with_operation_finish(res);
                        done(true);
                    } catch (e) {
                        done(false, e.message);
                    }
                });
            } else if (m.can_unmount?.()) {
                m.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, null, (mount, res) => {
                    try {
                        mount.unmount_with_operation_finish(res);
                        done(true);
                    } catch (e) {
                        done(false, e.message);
                    }
                });
            } else {
                done(false, 'Ejeção indisponível');
            }
        } catch (e) {
            done(false, e.message);
        }
    }

    _cancelDismiss() {
        if (this._dismissId) {
            GLib.source_remove(this._dismissId);
            this._dismissId = 0;
        }
    }

    _scheduleDismiss(ms) {
        this._cancelDismiss();
        this._dismissId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._dismissId = 0;
            this._hideToast();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideToast(immediate = false) {
        this._cancelDismiss();
        if (!this._wrap || !this._visible) return;
        this._visible = false;
        this._doneMode = false;
        if (immediate) {
            this._wrap.visible = false;
            if (this._blur?._root) this._blur._root.visible = false;
            return;
        }
        this._wrap.ease({
            opacity: 0,
            translation_y: -12,
            duration: 180,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._wrap && !this._visible) {
                    this._wrap.visible = false;
                    if (this._blur?._root) this._blur._root.visible = false;
                }
            },
        });
    }

    destroy() {
        this._destroyed = true;
        this._stopPolling();
        this._cancelDismiss();
        if (this._rescanId) {
            GLib.source_remove(this._rescanId);
            this._rescanId = 0;
        }
        try { this._vm?.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        try { this._blur?.destroy(); } catch (_e) {}
        this._blur = null;
        try { this._wrap?.destroy(); } catch (_e) {}
        this._wrap = null;
        this._devices.clear();
        this._tracks.clear();
    }
}
