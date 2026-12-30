// Audio Deck — Mixer Avançado por Aplicativo, VU Meter ao Vivo e Controle de Microfone (ShellDeck)
// - AudioDeckPanel: embutido no SoundApplet (VU Meter Cairo em tempo real, seção de apps usando
//   microfone, ganho até 150% por app, silenciar todos e roteamento de saída por aplicativo).
// - AudioDeckController: atalhos globais (silenciar microfone com OSD + abrir Audio Deck) e
//   pílula flutuante discreta de privacidade "Mic ao vivo" clicável.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

import {RoundedBlur} from './blur.js';

const IGNORED_MIC_STREAMS = /^(gnome-shell|parec|shelldeck[-_a-z0-9]*|peak[-_ ]?detect|pavucontrol|pw-record|easyeffects|pulseeffects)$/i;
const IGNORED_PLAYBACK_STREAMS = /^gnome-shell$/i;
const VU_BARS = 16;

function runPactlAsync(argv, cancellable, onDone) {
    let proc;
    try {
        proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
        );
    } catch (_e) {
        onDone(null, false);
        return;
    }
    proc.communicate_utf8_async(null, cancellable, (p, res) => {
        try {
            const [, stdout] = p.communicate_utf8_finish(res);
            onDone(p.get_successful() ? (stdout ?? '') : null, true);
        } catch (_e) {
            onDone(null, true);
        }
    });
}

// Cache assíncrono leve para identificar quais source-outputs são capturas de monitor
// (ex.: OBS/gravador capturando áudio do desktop) e não microfone real.
class MonitorStreamFilter {
    constructor(onUpdated) {
        this._onUpdated = onUpdated;
        this._destroyed = false;
        this._cancellable = null;
        this._monitorStreamIds = new Set();
        this._knownStreamIds = new Set();
        this._pactlAvailable = true;
        this._refreshing = false;
        this._pending = false;
    }

    isMonitorStream(streamId) {
        if (!this._pactlAvailable || !Number.isInteger(streamId))
            return false;
        return this._monitorStreamIds.has(streamId);
    }

    isPendingResolution(streamId) {
        if (!this._pactlAvailable || !Number.isInteger(streamId))
            return false;
        return !this._knownStreamIds.has(streamId);
    }

    refresh() {
        if (this._destroyed || !this._pactlAvailable)
            return;
        if (this._refreshing) {
            this._pending = true;
            return;
        }
        this._refreshing = true;
        this._pending = false;
        try { this._cancellable?.cancel(); } catch (_e) {}
        const canc = new Gio.Cancellable();
        this._cancellable = canc;

        runPactlAsync(['pactl', 'list', 'short', 'sources'], canc, (sourcesOut, avail1) => {
            if (this._destroyed || this._cancellable !== canc)
                return;
            if (!avail1 || sourcesOut === null) {
                this._pactlAvailable = false;
                this._refreshing = false;
                this._onUpdated?.();
                return;
            }
            const monitorSourceIds = new Set();
            for (const line of (sourcesOut ?? '').split('\n')) {
                const cols = line.split('\t');
                if (cols.length < 2) continue;
                const idx = Number.parseInt(cols[0], 10);
                const name = cols[1].trim();
                if (Number.isInteger(idx) && name.endsWith('.monitor'))
                    monitorSourceIds.add(idx);
            }

            runPactlAsync(['pactl', 'list', 'short', 'source-outputs'], canc, (outOut, avail2) => {
                if (this._destroyed || this._cancellable !== canc)
                    return;
                this._refreshing = false;
                if (!avail2 || outOut === null) {
                    this._pactlAvailable = false;
                    this._onUpdated?.();
                    return;
                }
                const nextMon = new Set();
                const nextKnown = new Set();
                for (const line of (outOut ?? '').split('\n')) {
                    const cols = line.split('\t');
                    if (cols.length < 2) continue;
                    const streamId = Number.parseInt(cols[0], 10);
                    const sourceId = Number.parseInt(cols[1], 10);
                    if (!Number.isInteger(streamId)) continue;
                    nextKnown.add(streamId);
                    if (Number.isInteger(sourceId) && monitorSourceIds.has(sourceId))
                        nextMon.add(streamId);
                }
                this._monitorStreamIds = nextMon;
                this._knownStreamIds = nextKnown;
                this._onUpdated?.();
                if (this._pending && !this._destroyed) {
                    this._pending = false;
                    this.refresh();
                }
            });
        });
    }

    destroy() {
        this._destroyed = true;
        this._pending = false;
        this._refreshing = false;
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        this._monitorStreamIds.clear();
        this._knownStreamIds.clear();
    }
}

function isRealAppStream(stream, forMic = false, monitorFilter = null) {
    if (!stream || stream.is_event_stream?.())
        return false;
    const name = (stream.get_name?.() || stream.get_description?.() || '').trim();
    if (!name)
        return false;
    if (forMic) {
        if (IGNORED_MIC_STREAMS.test(name))
            return false;
        if (monitorFilter && Number.isInteger(stream.index)) {
            if (monitorFilter.isMonitorStream(stream.index))
                return false;
            if (monitorFilter.isPendingResolution(stream.index))
                return false;
        }
        return true;
    }
    return !IGNORED_PLAYBACK_STREAMS.test(name);
}

function shortDeviceName(sink) {
    const raw = (sink?.get_description?.() || sink?.get_name?.() || 'Saída').trim();
    if (raw.length <= 16)
        return raw;
    return `${raw.slice(0, 15)}…`;
}

function showAudioOsd(iconName, label, level = null) {
    try {
        const gicon = new Gio.ThemedIcon({name: iconName});
        if (Main.osdWindowManager.showAll)
            Main.osdWindowManager.showAll(gicon, label, level, 1);
        else
            Main.osdWindowManager.show(-1, gicon, label, level, 1);
    } catch (_e) {}
}

// ── Medidor VU segmentado (16 barras Cairo com ataque rápido e decaimento suave) ──
class VuMeterCanvas {
    constructor(onUnavailable = null) {
        this._onUnavailable = onUnavailable;
        this._running = false;
        this._destroyed = false;
        this._proc = null;
        this._cancellable = null;
        this._carry = new Uint8Array(0);
        this._targetLevel = 0;
        this._level = 0;
        this._peakHold = 0;
        this._peakHoldTicks = 0;
        this._tickId = 0;

        this.actor = new St.DrawingArea({
            style_class: 'sd-audiodeck-vu-canvas',
            x_expand: true,
            height: 16,
        });
        this.actor.connect('repaint', area => this._draw(area));
    }

    start() {
        if (this._destroyed || this._running)
            return;
        this._running = true;
        this._targetLevel = 0;
        this._level = 0;
        this._peakHold = 0;
        this._peakHoldTicks = 0;
        this._carry = new Uint8Array(0);

        const argv = [
            'parec',
            '--client-name=shelldeck-vu',
            '--device=@DEFAULT_MONITOR@',
            '--format=s16le',
            '--rate=16000',
            '--channels=1',
            '--latency-msec=50',
        ];
        try {
            this._proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (_e) {
            this._running = false;
            this.actor.visible = false;
            this._onUnavailable?.();
            return;
        }

        const proc = this._proc;
        const canc = new Gio.Cancellable();
        this._cancellable = canc;
        const stream = proc.get_stdout_pipe();

        const readNext = () => {
            if (!this._running || this._destroyed || this._proc !== proc)
                return;
            stream.read_bytes_async(2048, GLib.PRIORITY_DEFAULT, canc, (src, res) => {
                if (!this._running || this._destroyed || this._proc !== proc)
                    return;
                let bytes;
                try {
                    bytes = src.read_bytes_finish(res);
                } catch (_e) {
                    return;
                }
                if (!bytes || bytes.get_size() === 0)
                    return;
                this._feed(bytes.toArray());
                readNext();
            });
        };
        readNext();

        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 42, () => {
            if (!this._running || this._destroyed) {
                this._tickId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const prevLevel = this._level;
            const prevPeak = this._peakHold;

            if (this._targetLevel > this._level)
                this._level = this._level * 0.35 + this._targetLevel * 0.65;
            else
                this._level = Math.max(0, this._level * 0.78);

            // Decaimento suave do alvo caso o fluxo fique em silêncio
            this._targetLevel *= 0.84;
            if (this._targetLevel < 0.004)
                this._targetLevel = 0;

            if (this._level >= this._peakHold) {
                this._peakHold = this._level;
                this._peakHoldTicks = 12;
            } else if (this._peakHoldTicks > 0) {
                this._peakHoldTicks--;
            } else {
                this._peakHold = Math.max(0, this._peakHold - 0.045);
            }

            if (Math.abs(this._level - prevLevel) > 0.004 || Math.abs(this._peakHold - prevPeak) > 0.004)
                this.actor.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
        this.actor.queue_repaint();
    }

    _feed(chunk) {
        const data = new Uint8Array(this._carry.length + chunk.length);
        data.set(this._carry, 0);
        data.set(chunk, this._carry.length);
        const n = Math.floor(data.length / 2);
        this._carry = data.slice(n * 2);
        if (!n)
            return;
        const view = new DataView(data.buffer, data.byteOffset, n * 2);
        let sum = 0;
        for (let i = 0; i < n; i++) {
            const v = view.getInt16(i * 2, true);
            sum += v * v;
        }
        const rms = Math.sqrt(sum / n) / 32768;
        const db = rms > 0 ? 20 * Math.log10(rms) : -90;
        this._targetLevel = Math.max(0, Math.min(1, (db + 54) / 54));
    }

    _draw(area) {
        const cr = area.get_context();
        try {
            const [w, h] = area.get_surface_size();
            if (w <= 0 || h <= 0)
                return;
            const gap = 3;
            const barW = Math.max(3, (w - gap * (VU_BARS - 1)) / VU_BARS);
            const litCount = Math.round(this._level * VU_BARS);
            const peakIdx = this._peakHold > 0.04 ? Math.min(VU_BARS - 1, Math.floor(this._peakHold * VU_BARS)) : -1;
            const barH = Math.max(4, h - 4);
            const y0 = Math.round((h - barH) / 2);
            const r = Math.min(2.5, barW / 2, barH / 2);

            const drawRoundRect = (x, y, rw, rh, rad) => {
                cr.newSubPath();
                cr.arc(x + rw - rad, y + rad, rad, -Math.PI / 2, 0);
                cr.arc(x + rw - rad, y + rh - rad, rad, 0, Math.PI / 2);
                cr.arc(x + rad, y + rh - rad, rad, Math.PI / 2, Math.PI);
                cr.arc(x + rad, y + rad, rad, Math.PI, 1.5 * Math.PI);
                cr.closePath();
            };

            for (let i = 0; i < VU_BARS; i++) {
                const x = i * (barW + gap);
                const frac = i / (VU_BARS - 1);
                const isLit = i < litCount;
                const isPeak = i === peakIdx;

                if (isLit || isPeak) {
                    if (frac < 0.45)
                        cr.setSourceRGBA(0.22, 0.74, 0.97, isLit ? 0.92 : 0.70); // ciano
                    else if (frac < 0.75)
                        cr.setSourceRGBA(0.20, 0.83, 0.60, isLit ? 0.94 : 0.72); // esmeralda
                    else if (frac < 0.90)
                        cr.setSourceRGBA(0.98, 0.75, 0.14, isLit ? 0.96 : 0.78); // âmbar
                    else
                        cr.setSourceRGBA(0.97, 0.44, 0.44, isLit ? 0.98 : 0.82); // coral pico
                } else {
                    cr.setSourceRGBA(1, 1, 1, 0.11);
                }
                drawRoundRect(x, y0, barW, barH, r);
                cr.fill();
            }
        } finally {
            cr.$dispose();
        }
    }

    stop() {
        this._running = false;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        const p = this._proc;
        this._proc = null;
        this._carry = new Uint8Array(0);
        if (p) {
            try { p.force_exit(); } catch (_e) {}
        }
        this._targetLevel = 0;
        this._level = 0;
        this._peakHold = 0;
        this._peakHoldTicks = 0;
        if (!this._destroyed) {
            try { this.actor.queue_repaint(); } catch (_e) {}
        }
    }

    destroy() {
        this._destroyed = true;
        this.stop();
    }
}

// ── Painel Audio Deck (embutido no SoundApplet) ─────────────────────────────
export class AudioDeckPanel {
    constructor(settings, isMenuOpenFn) {
        this._settings = settings;
        this._isMenuOpen = isMenuOpenFn;
        this._destroyed = false;
        this._dragging = false;
        this._pendingRebuild = false;
        this._rebuildId = 0;
        this._streams = [];
        this._streamOwner = {};
        this._realSinkMap = new Map(); // stream.index -> sink.index real lido do pactl
        this._sinkMapCanc = null;
        this._monitorFilter = new MonitorStreamFilter(() => {
            if (!this._destroyed && this._isMenuOpen?.())
                this._scheduleRebuild();
        });
        this._mixer = null;

        this.actor = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-audiodeck-root',
        });

        // 1) Faixa de VU Meter ao vivo (Saída)
        this._vuBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-audiodeck-vu-box',
            visible: Boolean(this._settings?.get_boolean('audio-vu-meter-enabled')),
        });
        const vuHdr = new St.BoxLayout({x_expand: true, style_class: 'sd-audiodeck-sec-hdr'});
        vuHdr.add_child(new St.Label({
            text: 'Nível de saída ao vivo',
            style_class: 'sd-clima-sec-lbl',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._vuBox.add_child(vuHdr);
        this._vu = new VuMeterCanvas(() => {
            if (!this._destroyed && this._vuBox)
                this._vuBox.visible = false;
        });
        this._vuBox.add_child(this._vu.actor);
        this.actor.add_child(this._vuBox);

        // 2) Seção de Microfone em uso (Privacidade)
        this._micBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
            style_class: 'sd-mixer-section',
        });
        const micHdr = new St.BoxLayout({x_expand: true, style_class: 'sd-audiodeck-sec-hdr'});
        const liveDot = new St.Widget({
            style_class: 'sd-audiodeck-live-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        micHdr.add_child(liveDot);
        micHdr.add_child(new St.Label({
            text: 'Microfone em uso',
            style_class: 'sd-clima-sec-lbl',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._globalMicBtn = new St.Button({
            label: 'Mutar mic',
            style_class: 'button sd-audiodeck-hdr-btn',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._globalMicBtn.connect('clicked', () => this._toggleGlobalMic());
        micHdr.add_child(this._globalMicBtn);
        this._micBox.add_child(micHdr);

        this._micList = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-list',
        });
        this._micBox.add_child(this._micList);
        this.actor.add_child(this._micBox);

        // 3) Seção de Aplicativos (Saída)
        this._appBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            visible: false,
            style_class: 'sd-mixer-section',
        });
        const appHdr = new St.BoxLayout({x_expand: true, style_class: 'sd-audiodeck-sec-hdr'});
        appHdr.add_child(new St.Label({
            text: 'Aplicativos',
            style_class: 'sd-clima-sec-lbl',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._muteAllBtn = new St.Button({
            label: 'Silenciar todos',
            style_class: 'button sd-audiodeck-hdr-btn',
            can_focus: true,
            visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._muteAllBtn.connect('clicked', () => this._toggleMuteAllApps());
        appHdr.add_child(this._muteAllBtn);
        this._appBox.add_child(appHdr);

        this._appList = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'sd-cc-list',
        });
        this._appBox.add_child(this._appList);
        this.actor.add_child(this._appBox);

        this._settings?.connectObject(
            'changed::audio-vu-meter-enabled', () => this._syncVuVisibility(),
            'changed::audio-app-boost-enabled', () => this._scheduleRebuild(),
            this
        );

        try {
            this._mixer = Volume.getMixerControl();
            const isInternalMicStream = id => {
                try {
                    const st = this._mixer?.lookup_stream_id?.(id);
                    const nm = (st?.get_name?.() || st?.get_description?.() || '').trim();
                    return Boolean(nm) && IGNORED_MIC_STREAMS.test(nm);
                } catch (_e) {
                    return false;
                }
            };
            this._mixer.connectObject(
                'stream-added', (_m, id) => {
                    if (isInternalMicStream(id))
                        return;
                    if (this._isMenuOpen?.()) {
                        this._refreshMonitorAndSinkMaps();
                        this._scheduleRebuild();
                    }
                },
                'stream-removed', (_m, id) => {
                    if (isInternalMicStream(id))
                        return;
                    if (!this._isMenuOpen?.())
                        this._clearStreams();
                    else {
                        this._refreshMonitorAndSinkMaps();
                        this._scheduleRebuild();
                    }
                },
                'default-sink-changed', () => {
                    if (this._isMenuOpen?.() && this._settings?.get_boolean('audio-vu-meter-enabled')) {
                        this._vu?.stop();
                        this._vu?.start();
                    }
                    this._scheduleRebuild();
                },
                'default-source-changed', () => this._scheduleRebuild(),
                'state-changed', () => this._scheduleRebuild(),
                this
            );
        } catch (e) {
            console.error(`[meny] audioDeck mixer: ${e.message}`);
            this._mixer = null;
        }
    }

    _syncVuVisibility() {
        if (this._destroyed)
            return;
        const enabled = Boolean(this._settings?.get_boolean('audio-vu-meter-enabled'));
        this._vuBox.visible = enabled;
        if (enabled && this._isMenuOpen?.())
            this._vu.start();
        else
            this._vu.stop();
    }

    onOpen() {
        if (this._destroyed)
            return;
        this._refreshMonitorAndSinkMaps();
        this._rebuild();
        if (this._settings?.get_boolean('audio-vu-meter-enabled')) {
            this._vuBox.visible = true;
            this._vu.start();
        }
    }

    _refreshMonitorAndSinkMaps() {
        if (this._destroyed || !this._mixer)
            return;
        const rawMics = (this._mixer.get_source_outputs?.() ?? []).filter(s =>
            s && !s.is_event_stream?.() && !IGNORED_MIC_STREAMS.test((s.get_name?.() || s.get_description?.() || '').trim())
        );
        if (rawMics.length > 0)
            this._monitorFilter?.refresh();

        const sinks = this._mixer.get_sinks?.() ?? [];
        if (sinks.length >= 2 && this._getAppInputs().length > 0) {
            try { this._sinkMapCanc?.cancel(); } catch (_e) {}
            const canc = new Gio.Cancellable();
            this._sinkMapCanc = canc;
            runPactlAsync(['pactl', 'list', 'short', 'sink-inputs'], canc, stdout => {
                if (this._destroyed || this._sinkMapCanc !== canc || stdout === null)
                    return;
                const next = new Map();
                for (const line of stdout.split('\n')) {
                    const cols = line.split('\t');
                    if (cols.length < 2) continue;
                    const streamId = Number.parseInt(cols[0], 10);
                    const sinkId = Number.parseInt(cols[1], 10);
                    if (Number.isInteger(streamId) && Number.isInteger(sinkId))
                        next.set(streamId, sinkId);
                }
                let changed = next.size !== this._realSinkMap.size;
                if (!changed) {
                    for (const [k, v] of next.entries()) {
                        if (this._realSinkMap.get(k) !== v) {
                            changed = true;
                            break;
                        }
                    }
                }
                this._realSinkMap = next;
                if (changed && this._isMenuOpen?.())
                    this._scheduleRebuild();
            });
        }
    }

    onClose() {
        this._dragging = false;
        this._pendingRebuild = false;
        this._vu?.stop();
    }

    _toggleGlobalMic() {
        try {
            const src = this._mixer?.get_default_source?.();
            if (!src)
                return;
            const nextMuted = !src.is_muted;
            src.change_is_muted(nextMuted);
            this._syncGlobalMicBtn();
        } catch (_e) {}
    }

    _syncGlobalMicBtn() {
        if (!this._globalMicBtn || this._destroyed)
            return;
        const src = this._mixer?.get_default_source?.();
        const muted = Boolean(src?.is_muted);
        this._globalMicBtn.label = muted ? 'Ativar mic' : 'Mutar mic';
        if (muted)
            this._globalMicBtn.add_style_class_name('sd-card-ico-btn-warn');
        else
            this._globalMicBtn.remove_style_class_name('sd-card-ico-btn-warn');
    }

    _toggleMuteAllApps() {
        const inputs = this._getAppInputs();
        if (!inputs.length)
            return;
        const allMuted = inputs.every(s => s.is_muted);
        for (const s of inputs) {
            try { s.change_is_muted(!allMuted); } catch (_e) {}
        }
    }

    _getAppInputs() {
        try {
            return (this._mixer?.get_sink_inputs?.() ?? []).filter(s => isRealAppStream(s, false));
        } catch (_e) {
            return [];
        }
    }

    _getMicOutputs() {
        try {
            return (this._mixer?.get_source_outputs?.() ?? []).filter(s => isRealAppStream(s, true, this._monitorFilter));
        } catch (_e) {
            return [];
        }
    }

    _scheduleRebuild() {
        if (this._destroyed || !this._isMenuOpen?.())
            return;
        if (this._dragging) {
            this._pendingRebuild = true;
            return;
        }
        if (this._rebuildId)
            return;
        this._rebuildId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._rebuildId = 0;
            if (!this._destroyed && this._isMenuOpen?.() && !this._dragging)
                this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearStreams() {
        for (const st of this._streams) {
            try { st.disconnectObject(this._streamOwner); } catch (_e) {}
        }
        this._streams = [];
    }

    _moveStreamToSink(streamId, sinkId, onDone = null) {
        if (!Number.isInteger(streamId) || streamId < 0 || !Number.isInteger(sinkId) || sinkId < 0)
            return;
        try {
            const proc = Gio.Subprocess.new(
                ['pactl', 'move-sink-input', String(streamId), String(sinkId)],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.wait_check_async(null, (p, res) => {
                let ok = false;
                try { ok = p.wait_check_finish(res); } catch (_e) {}
                if (!this._destroyed)
                    onDone?.(ok);
            });
        } catch (e) {
            console.error(`[meny] audioDeck move-sink-input: ${e.message}`);
            if (!this._destroyed)
                onDone?.(false);
        }
    }

    _rebuild() {
        if (this._destroyed || !this._mixer)
            return;
        this._dragging = false;
        this._pendingRebuild = false;
        this._clearStreams();
        this._micList.destroy_all_children();
        this._appList.destroy_all_children();

        // ── Microfone em uso ──
        const micStreams = this._getMicOutputs();
        this._micBox.visible = micStreams.length > 0;
        if (micStreams.length > 0) {
            this._syncGlobalMicBtn();
            const defSrc = this._mixer.get_default_source?.();
            if (defSrc) {
                this._streams.push(defSrc);
                defSrc.connectObject('notify::is-muted', () => this._syncGlobalMicBtn(), this._streamOwner);
            }
            for (const stream of micStreams) {
                this._streams.push(stream);
                const appName = (stream.get_name?.() || stream.get_description?.() || 'Aplicativo').trim();
                const row = new St.BoxLayout({
                    x_expand: true,
                    style_class: 'sd-cc-row sd-mixer-top',
                });
                row.add_child(new St.Bin({
                    style_class: 'sd-cc-ico-badge',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Icon({
                        icon_name: stream.get_icon_name?.() || 'audio-input-microphone-symbolic',
                        fallback_icon_name: 'audio-input-microphone-symbolic',
                        icon_size: 14,
                    }),
                }));
                const lbl = new St.Label({
                    text: appName,
                    style_class: 'sd-cc-title',
                    x_expand: true,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                row.add_child(lbl);

                const stateLbl = new St.Label({
                    text: stream.is_muted ? 'Mudo' : 'AO VIVO',
                    style_class: `sd-audiodeck-mic-state${stream.is_muted ? ' muted' : ''}`,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                row.add_child(stateLbl);

                const muteIco = new St.Icon({
                    icon_name: stream.is_muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
                    icon_size: 13,
                });
                const muteBtn = new St.Button({
                    style_class: `button sd-card-ico-btn sd-mixer-mute${stream.is_muted ? ' sd-card-ico-btn-warn' : ''}`,
                    can_focus: true,
                    y_align: Clutter.ActorAlign.CENTER,
                    accessible_name: `Silenciar microfone para ${appName}`,
                    child: muteIco,
                });
                muteBtn.connect('clicked', () => {
                    try { stream.change_is_muted(!stream.is_muted); } catch (_e) {}
                });
                row.add_child(muteBtn);

                const syncMic = () => {
                    const muted = Boolean(stream.is_muted);
                    stateLbl.text = muted ? 'Mudo' : 'AO VIVO';
                    if (muted) {
                        stateLbl.add_style_class_name('muted');
                        muteBtn.add_style_class_name('sd-card-ico-btn-warn');
                    } else {
                        stateLbl.remove_style_class_name('muted');
                        muteBtn.remove_style_class_name('sd-card-ico-btn-warn');
                    }
                    muteIco.icon_name = muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic';
                };
                stream.connectObject('notify::is-muted', syncMic, this._streamOwner);
                this._micList.add_child(row);
            }
        }

        // ── Aplicativos reproduzindo (Saída) ──
        const inputs = this._getAppInputs();
        this._appBox.visible = inputs.length > 0;
        if (!inputs.length)
            return;

        // Limpa entradas de streams encerrados
        const liveIndices = new Set(inputs.map(s => s.index));
        for (const idx of [...this._realSinkMap.keys()]) {
            if (!liveIndices.has(idx))
                this._realSinkMap.delete(idx);
        }

        this._muteAllBtn.visible = inputs.length >= 2;
        const syncMuteAllLabel = () => {
            if (!this._muteAllBtn || this._destroyed)
                return;
            const allMuted = inputs.every(s => s.is_muted);
            this._muteAllBtn.label = allMuted ? 'Ativar todos' : 'Silenciar todos';
        };
        syncMuteAllLabel();

        const normVol = Math.max(1, this._mixer.get_vol_max_norm?.() ?? 65536);
        const allowBoost = Boolean(this._settings?.get_boolean('audio-app-boost-enabled'));
        const maxScale = allowBoost ? 1.5 : 1.0;
        const sliderMaxVol = Math.round(normVol * maxScale);

        let sinks = [];
        try {
            sinks = (this._mixer.get_sinks?.() ?? []).filter(s => s && Number.isInteger(s.index));
        } catch (_e) {
            sinks = [];
        }
        const defaultSinkIdx = this._mixer.get_default_sink?.()?.index ?? sinks[0]?.index ?? -1;

        for (const stream of inputs) {
            this._streams.push(stream);
            const appName = (stream.get_name?.() || stream.get_description?.() || 'Aplicativo').trim();
            const iconName = stream.get_icon_name?.() || 'audio-x-generic-symbolic';

            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                style_class: 'sd-cc-row sd-mixer-row',
            });

            const top = new St.BoxLayout({x_expand: true, style_class: 'sd-mixer-top'});
            top.add_child(new St.Bin({
                style_class: 'sd-cc-ico-badge',
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    icon_name: iconName,
                    fallback_icon_name: 'audio-x-generic-symbolic',
                    icon_size: 14,
                }),
            }));
            const lbl = new St.Label({
                text: appName,
                style_class: 'sd-cc-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            top.add_child(lbl);

            const pctLbl = new St.Label({
                text: `${Math.round((stream.volume / normVol) * 100)}%`,
                style_class: 'sd-cc-sub sd-mixer-pct',
                y_align: Clutter.ActorAlign.CENTER,
            });
            top.add_child(pctLbl);

            const muteIco = new St.Icon({
                icon_name: stream.is_muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic',
                icon_size: 13,
            });
            const muteBtn = new St.Button({
                style_class: `button sd-card-ico-btn sd-mixer-mute${stream.is_muted ? ' sd-card-ico-btn-warn' : ''}`,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: `Silenciar ${appName}`,
                child: muteIco,
            });
            muteBtn.connect('clicked', () => {
                try { stream.change_is_muted(!stream.is_muted); } catch (_e) {}
            });
            top.add_child(muteBtn);
            card.add_child(top);

            const slider = new Slider.Slider(Math.max(0, Math.min(1, stream.volume / sliderMaxVol)));
            slider.x_expand = true;
            let syncing = false;
            let draggingThis = false;
            slider.connect('drag-begin', () => {
                draggingThis = true;
                this._dragging = true;
            });
            slider.connect('drag-end', () => {
                draggingThis = false;
                this._dragging = false;
                if (this._pendingRebuild) {
                    this._pendingRebuild = false;
                    this._scheduleRebuild();
                }
            });
            slider.connect('notify::value', () => {
                if (syncing) return;
                try {
                    const target = Math.round(slider.value * sliderMaxVol);
                    if (stream.is_muted && target > 0)
                        stream.change_is_muted(false);
                    stream.volume = target;
                    stream.push_volume();
                    const pct = Math.round((target / normVol) * 100);
                    pctLbl.text = `${pct}%`;
                    if (pct > 100) pctLbl.add_style_class_name('sd-audiodeck-boost-pct');
                    else pctLbl.remove_style_class_name('sd-audiodeck-boost-pct');
                } catch (_e) {}
            });
            card.add_child(slider);

            // Roteamento rápido de dispositivo de saída por app (quando há 2+ saídas)
            if (sinks.length >= 2 && Number.isInteger(stream.index)) {
                let currentSinkIdx = this._realSinkMap.get(stream.index) ?? defaultSinkIdx;
                const findSink = idx => sinks.find(s => s.index === idx) ?? sinks[0];
                const routeLbl = new St.Label({
                    text: shortDeviceName(findSink(currentSinkIdx)),
                    y_align: Clutter.ActorAlign.CENTER,
                });
                const routeInner = new St.BoxLayout({style_class: 'sd-audiodeck-route-inner'});
                routeInner.add_child(new St.Icon({
                    icon_name: 'audio-speakers-symbolic',
                    icon_size: 11,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                routeInner.add_child(routeLbl);

                const routeBtn = new St.Button({
                    style_class: 'button sd-audiodeck-route-btn',
                    can_focus: true,
                    x_align: Clutter.ActorAlign.START,
                    accessible_name: `Trocar saída de áudio de ${appName}`,
                    child: routeInner,
                });
                routeBtn.connect('clicked', () => {
                    const pos = sinks.findIndex(s => s.index === currentSinkIdx);
                    const nextSink = sinks[(pos + 1) % sinks.length];
                    if (!nextSink) return;
                    this._moveStreamToSink(stream.index, nextSink.index, ok => {
                        if (!ok) return;
                        currentSinkIdx = nextSink.index;
                        this._realSinkMap.set(stream.index, currentSinkIdx);
                        try { routeLbl.text = shortDeviceName(nextSink); } catch (_e) {}
                    });
                });
                card.add_child(routeBtn);
            }

            const syncStream = () => {
                syncMuteAllLabel();
                if (draggingThis) return;
                syncing = true;
                try {
                    const muted = Boolean(stream.is_muted);
                    const pct = muted ? 0 : Math.round((stream.volume / normVol) * 100);
                    slider.value = Math.max(0, Math.min(1, (muted ? 0 : stream.volume) / sliderMaxVol));
                    pctLbl.text = muted ? 'Mudo' : `${pct}%`;
                    if (!muted && pct > 100) pctLbl.add_style_class_name('sd-audiodeck-boost-pct');
                    else pctLbl.remove_style_class_name('sd-audiodeck-boost-pct');
                    muteIco.icon_name = muted ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
                    if (muted) muteBtn.add_style_class_name('sd-card-ico-btn-warn');
                    else muteBtn.remove_style_class_name('sd-card-ico-btn-warn');
                } finally {
                    syncing = false;
                }
            };
            stream.connectObject(
                'notify::volume', syncStream,
                'notify::is-muted', syncStream,
                this._streamOwner
            );
            syncStream();

            this._appList.add_child(card);
        }
    }

    destroy() {
        this._destroyed = true;
        this._dragging = false;
        this._pendingRebuild = false;
        if (this._rebuildId) {
            GLib.source_remove(this._rebuildId);
            this._rebuildId = 0;
        }
        this._vu?.destroy();
        this._vu = null;
        this._monitorFilter?.destroy();
        this._monitorFilter = null;
        try { this._sinkMapCanc?.cancel(); } catch (_e) {}
        this._sinkMapCanc = null;
        this._clearStreams();
        this._realSinkMap.clear();
        try { this._mixer?.disconnectObject(this); } catch (_e) {}
        this._mixer = null;
        try { this._settings?.disconnectObject(this); } catch (_e) {}
    }
}

// ── Controlador Global do Audio Deck (Atalhos + Pílula Flutuante "Mic ao Vivo") ──
export class AudioDeckController {
    constructor(settings, getManager) {
        this._settings = settings;
        this._getManager = getManager;
        this._destroyed = false;
        this._locked = false;
        this._inOverview = false;
        this._micKeybound = false;
        this._deckKeybound = false;
        this._mixer = null;
        this._trackedSrc = null;
        this._srcOwner = {};
        this._syncId = 0;
        this._monitorFilter = null;
        this._pill = null;
        this._pillBlur = null;
        this._pillDot = null;
        this._pillIco = null;
        this._pillLbl = null;
    }

    enable() {
        this._inOverview = Boolean(Main.overview.visible);

        this._settings.connectObject(
            'changed::audio-mic-mute-shortcut', () => this._bindKeys(),
            'changed::audio-deck-shortcut', () => this._bindKeys(),
            'changed::audio-live-badge-enabled', () => this._scheduleSync(),
            this
        );
        Main.overview.connectObject(
            'showing', () => {
                this._inOverview = true;
                this._hidePill();
            },
            'hidden', () => {
                this._inOverview = false;
                this._scheduleSync();
            },
            this
        );
        Main.layoutManager.connectObject(
            'monitors-changed', () => this._repositionPill(),
            this
        );

        this._monitorFilter = new MonitorStreamFilter(() => {
            if (!this._destroyed)
                this._scheduleSync();
        });

        try {
            this._mixer = Volume.getMixerControl();
            const isInternalStream = id => {
                try {
                    const st = this._mixer?.lookup_stream_id?.(id);
                    const nm = (st?.get_name?.() || st?.get_description?.() || '').trim();
                    return Boolean(nm) && IGNORED_MIC_STREAMS.test(nm);
                } catch (_e) {
                    return false;
                }
            };
            this._mixer.connectObject(
                'stream-added', (_m, id) => {
                    if (!isInternalStream(id)) {
                        this._maybeRefreshMonitorFilter();
                        this._scheduleSync();
                    }
                },
                'stream-removed', (_m, id) => {
                    if (!isInternalStream(id)) {
                        this._maybeRefreshMonitorFilter();
                        this._scheduleSync();
                    }
                },
                'default-source-changed', () => {
                    this._trackDefaultSource();
                    this._scheduleSync();
                },
                'state-changed', () => {
                    this._trackDefaultSource();
                    this._maybeRefreshMonitorFilter();
                    this._scheduleSync();
                },
                this
            );
            this._trackDefaultSource();
            this._maybeRefreshMonitorFilter();
        } catch (e) {
            console.error(`[meny] audioDeck controller: ${e.message}`);
            this._mixer = null;
        }

        this._bindKeys();
        this._scheduleSync();
    }

    setLocked(locked) {
        this._locked = Boolean(locked);
        if (this._locked)
            this._hidePill();
        else
            this._scheduleSync();
    }

    _unbindKeys() {
        if (this._micKeybound) {
            try { Main.wm.removeKeybinding('audio-mic-mute-shortcut'); } catch (_e) {}
            this._micKeybound = false;
        }
        if (this._deckKeybound) {
            try { Main.wm.removeKeybinding('audio-deck-shortcut'); } catch (_e) {}
            this._deckKeybound = false;
        }
    }

    _bindKeys() {
        this._unbindKeys();
        if (this._destroyed)
            return;

        const micKeys = this._settings.get_strv('audio-mic-mute-shortcut');
        if (micKeys?.some(k => k?.trim())) {
            try {
                Main.wm.addKeybinding(
                    'audio-mic-mute-shortcut',
                    this._settings,
                    Meta.KeyBindingFlags.NONE,
                    Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                    () => this.toggleMicMute()
                );
                this._micKeybound = true;
            } catch (e) {
                console.error(`[meny] audio-mic-mute-shortcut: ${e.message}`);
            }
        }

        const deckKeys = this._settings.get_strv('audio-deck-shortcut');
        if (deckKeys?.some(k => k?.trim())) {
            try {
                Main.wm.addKeybinding(
                    'audio-deck-shortcut',
                    this._settings,
                    Meta.KeyBindingFlags.NONE,
                    Shell.ActionMode.NORMAL,
                    () => this.toggleAudioDeck()
                );
                this._deckKeybound = true;
            } catch (e) {
                console.error(`[meny] audio-deck-shortcut: ${e.message}`);
            }
        }
    }

    toggleMicMute() {
        if (this._destroyed || this._locked)
            return;
        try {
            const src = this._mixer?.get_default_source?.();
            if (!src) {
                showAudioOsd('microphone-sensitivity-muted-symbolic', 'Nenhum microfone detectado', 0);
                return;
            }
            const nextMuted = !src.is_muted;
            src.change_is_muted(nextMuted);
            const norm = Math.max(1, this._mixer.get_vol_max_norm?.() ?? 65536);
            const level = nextMuted ? 0 : Math.max(0, Math.min(1, src.volume / norm));
            showAudioOsd(
                nextMuted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic',
                nextMuted ? 'Microfone silenciado' : 'Microfone ativo',
                level
            );
            this._scheduleSync();
        } catch (e) {
            console.error(`[meny] toggleMicMute: ${e.message}`);
        }
    }

    toggleAudioDeck() {
        if (this._destroyed || this._locked)
            return;
        const soundApplet = this._getManager?.()?.applets?.find(a => a.appletId === 'sound');
        soundApplet?.menu?.toggle();
    }

    _trackDefaultSource() {
        this._monitorFilter?.destroy();
        this._monitorFilter = null;
        if (this._trackedSrc) {
            try { this._trackedSrc.disconnectObject(this._srcOwner); } catch (_e) {}
            this._trackedSrc = null;
        }
        const src = this._mixer?.get_default_source?.() ?? null;
        if (!src)
            return;
        this._trackedSrc = src;
        src.connectObject('notify::is-muted', () => this._scheduleSync(), this._srcOwner);
    }

    _scheduleSync() {
        if (this._syncId || this._destroyed)
            return;
        this._syncId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncId = 0;
            if (!this._destroyed)
                this._syncPill();
            return GLib.SOURCE_REMOVE;
        });
    }

    _maybeRefreshMonitorFilter() {
        if (this._destroyed || !this._mixer)
            return;
        const candidates = (this._mixer.get_source_outputs?.() ?? []).filter(s =>
            s && !s.is_event_stream?.() && !IGNORED_MIC_STREAMS.test((s.get_name?.() || s.get_description?.() || '').trim())
        );
        if (candidates.length > 0)
            this._monitorFilter?.refresh();
    }

    _ensurePill() {
        if (this._pill)
            return;
        const box = new St.BoxLayout({style_class: 'sd-audiodeck-mic-pill-inner'});
        this._pillDot = new St.Widget({
            style_class: 'sd-audiodeck-live-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillIco = new St.Icon({
            icon_name: 'audio-input-microphone-symbolic',
            icon_size: 13,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillLbl = new St.Label({
            text: 'Mic ao vivo',
            style_class: 'sd-audiodeck-mic-pill-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._pillLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        box.add_child(this._pillDot);
        box.add_child(this._pillIco);
        box.add_child(this._pillLbl);

        this._pill = new St.Button({
            style_class: 'button sd-audiodeck-mic-pill',
            can_focus: false,
            visible: false,
            accessible_name: 'Alternar mudo do microfone',
            child: box,
        });
        this._pill.connect('clicked', () => this.toggleMicMute());
        this._pill.connect('notify::allocation', () => this._syncPillBlur());

        Main.layoutManager.addChrome(this._pill, {affectsStruts: false, trackFullscreen: false});
        try {
            this._pillBlur = new RoundedBlur(this._pill, 16, {blurRadius: 24, brightness: 0.88});
            this._pillBlur._root.visible = false;
            this._pill.bind_property('visible', this._pillBlur._root, 'visible', 0);
        } catch (e) {
            console.error(`[meny] audioDeck pill blur: ${e.message}`);
            this._pillBlur = null;
        }
    }

    _syncPillBlur() {
        if (!this._pill || !this._pillBlur || !this._pill.visible)
            return;
        try {
            const [x, y] = this._pill.get_transformed_position();
            const [w, h] = this._pill.get_transformed_size();
            this._pillBlur.layout(x, y, w, h);
        } catch (_e) {}
    }

    _repositionPill() {
        if (!this._pill || !this._pill.visible)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon)
            return;
        const panelH = Math.max(Main.layoutManager.panelBox?.height || 36, 32);
        const [, natW] = this._pill.get_preferred_width(-1);
        const w = Math.max(110, Math.min(240, natW));
        this._pill.set_position(mon.x + mon.width - w - 16, mon.y + panelH + 10);
        this._syncPillBlur();
    }

    _hidePill() {
        if (!this._pill)
            return;
        try {
            this._pill.remove_all_transitions();
            this._pill.visible = false;
        } catch (_e) {}
    }

    _syncPill() {
        if (this._destroyed || this._locked || this._inOverview ||
            !this._settings.get_boolean('audio-live-badge-enabled')) {
            this._hidePill();
            return;
        }

        let activeMics = [];
        try {
            activeMics = (this._mixer?.get_source_outputs?.() ?? []).filter(s => isRealAppStream(s, true, this._monitorFilter));
        } catch (_e) {
            activeMics = [];
        }

        if (!activeMics.length) {
            this._hidePill();
            return;
        }

        this._ensurePill();
        const defSrc = this._mixer?.get_default_source?.();
        const muted = Boolean(defSrc?.is_muted) || activeMics.every(s => s.is_muted);
        const firstApp = (activeMics[0].get_name?.() || activeMics[0].get_description?.() || 'App').trim();
        const suffix = activeMics.length > 1 ? ` +${activeMics.length - 1}` : '';

        this._pillLbl.text = muted ? `Mic mudo · ${firstApp}${suffix}` : `Mic ao vivo · ${firstApp}${suffix}`;
        this._pillIco.icon_name = muted ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic';
        this._pillDot.visible = !muted;
        if (muted)
            this._pill.add_style_class_name('muted');
        else
            this._pill.remove_style_class_name('muted');

        const wasHidden = !this._pill.visible;
        this._pill.visible = true;
        this._repositionPill();
        if (wasHidden) {
            this._pill.remove_all_transitions();
            this._pill.opacity = 0;
            this._pill.ease({
                opacity: 255,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        }
    }

    destroy() {
        this._destroyed = true;
        this._unbindKeys();
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        this._monitorFilter?.destroy();
        this._monitorFilter = null;
        if (this._trackedSrc) {
            try { this._trackedSrc.disconnectObject(this._srcOwner); } catch (_e) {}
            this._trackedSrc = null;
        }
        try { this._mixer?.disconnectObject(this); } catch (_e) {}
        this._mixer = null;
        try { Main.overview.disconnectObject(this); } catch (_e) {}
        try { Main.layoutManager.disconnectObject(this); } catch (_e) {}
        try { this._settings?.disconnectObject(this); } catch (_e) {}
        if (this._pillBlur) {
            try { this._pillBlur.destroy(); } catch (_e) {}
            this._pillBlur = null;
        }
        if (this._pill) {
            try {
                this._pill.remove_all_transitions();
                Main.layoutManager.removeChrome(this._pill);
                this._pill.destroy();
            } catch (_e) {}
            this._pill = null;
        }
    }
}
