// Captura Inteligente nativa no ShellDeck (tecla Print padrão):
// - Seleção fluida estilo Flameshot/Printy com alças de redimensionamento, mover e Ctrl+A (tela inteira).
// - Barra flutuante gnome-blur com: Copiar, OCR (Tesseract offline ou Gemini Vision automático!),
//   Fixar na tela (Pin flutuante arrastável), Perguntar ao Gemini (multimodal), Salvar e Anotar no Printy.
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {RoundedBlur} from './blur.js';
import {ocrImageWithGemini} from './geminiOverlay.js';
import {imageContent} from './imageUtil.js';

function expandHome(p) {
    if (!p) return '';
    const t = p.trim();
    if (t === '~') return GLib.get_home_dir();
    if (t.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), t.slice(2)]);
    return t;
}

const ANNOT_COLORS = ['#ff453a', '#ffd60a', '#30d158', '#64d2ff', '#ffffff', '#18181c'];
const STROKE_WIDTHS = [2, 4, 7];

function hexToRgb(hex) {
    const s = (hex || '#ff453a').replace('#', '');
    if (s.length !== 6) return [1, 0.27, 0.23];
    return [
        parseInt(s.slice(0, 2), 16) / 255,
        parseInt(s.slice(2, 4), 16) / 255,
        parseInt(s.slice(4, 6), 16) / 255,
    ];
}

function drawRoundedRectPath(cr, x, y, w, h, r) {
    const rad = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

function compositeAnnotationsPng(scriptPath, pngBytes, rect, annotations) {
    return new Promise((resolve, reject) => {
        let tid = 0;
        let tmpPath = '';
        const cleanupTmp = () => {
            if (!tmpPath) return;
            try { Gio.File.new_for_path(tmpPath).delete(null); } catch (_e) {}
            tmpPath = '';
        };
        try {
            const rel = annotations.map(a => {
                const copy = {...a};
                if ('x' in copy) copy.x -= rect.x;
                if ('y' in copy) copy.y -= rect.y;
                if ('x1' in copy) copy.x1 -= rect.x;
                if ('y1' in copy) copy.y1 -= rect.y;
                if ('x2' in copy) copy.x2 -= rect.x;
                if ('y2' in copy) copy.y2 -= rect.y;
                if (Array.isArray(copy.points))
                    copy.points = copy.points.map(([px, py]) => [px - rect.x, py - rect.y]);
                return copy;
            });
            const payload = JSON.stringify({rect: {w: rect.w, h: rect.h}, annotations: rel});
            // Passa JSON via arquivo temporário privado (0600) em $XDG_RUNTIME_DIR (sem limite ARG_MAX)
            const rtDir = GLib.get_user_runtime_dir() || GLib.get_tmp_dir();
            tmpPath = GLib.build_filenamev([rtDir, `shelldeck-annot-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`]);
            const tmpFile = Gio.File.new_for_path(tmpPath);
            const stream = tmpFile.replace(null, false, Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
            stream.write_bytes(new GLib.Bytes(new TextEncoder().encode(payload)), null);
            stream.close(null);

            const p = Gio.Subprocess.new(
                ['python3', scriptPath, `@${tmpPath}`],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 12_000, () => {
                tid = 0;
                try { p.force_exit(); } catch (_e) {}
                cleanupTmp();
                reject(new Error('Tempo esgotado ao aplicar anotações'));
                return GLib.SOURCE_REMOVE;
            });
            p.communicate_async(new GLib.Bytes(pngBytes), null, (proc, res) => {
                if (tid) { GLib.source_remove(tid); tid = 0; }
                cleanupTmp();
                try {
                    const [, outBytes, errBytes] = proc.communicate_finish(res);
                    if (proc.get_successful() && outBytes && outBytes.get_size() > 0) {
                        resolve({gbytes: outBytes, arr: outBytes.toArray()});
                    } else {
                        const err = errBytes ? new TextDecoder().decode(errBytes.toArray()).trim() : '';
                        reject(new Error(err || 'Falha ao compositar anotações'));
                    }
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (tid) GLib.source_remove(tid);
            cleanupTmp();
            reject(e);
        }
    });
}

function runTesseractOcr(pngBytes) {
    return new Promise((resolve, reject) => {
        let tid = 0;
        try {
            const p = Gio.Subprocess.new(
                ['tesseract', 'stdin', 'stdout', '-l', 'por+eng', '--psm', '6'],
                Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 14_000, () => {
                tid = 0;
                try { p.force_exit(); } catch (_e) {}
                reject(new Error('Tempo esgotado no Tesseract'));
                return GLib.SOURCE_REMOVE;
            });
            p.communicate_async(new GLib.Bytes(pngBytes), null, (proc, res) => {
                if (tid) { GLib.source_remove(tid); tid = 0; }
                try {
                    const [, outBytes, errBytes] = proc.communicate_finish(res);
                    const dec = new TextDecoder();
                    const out = outBytes ? dec.decode(outBytes.toArray()).trim() : '';
                    const err = errBytes ? dec.decode(errBytes.toArray()).trim() : '';
                    if (proc.get_successful())
                        resolve(out);
                    else
                        reject(new Error(err || 'Falha no Tesseract'));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (tid) GLib.source_remove(tid);
            reject(e);
        }
    });
}

export class SmartPrintController {
    constructor(settings, extDir = null) {
        this._settings = settings;
        this._extDir = extDir;
        this._destroyed = false;
        this._action = null;
        this._bindingName = null;
        this._accelId = 0;
        this._bindRetryId = 0;
        this._savedShellKeys = new Map();
        this._lastTriggerMs = 0;

        this._overlay = null;
        this._frozenContent = null;
        this._frozenTexture = null;
        this._frozenScale = 1;
        this._starting = false;
        this._canvas = null;
        this._toolbar = null;
        this._toolbarBlur = null;
        this._annotRow = null;
        this._annotToggleBtn = null;
        this._annotRowOpen = false;
        this._toolBtns = new Map();
        this._colorBtn = null;
        this._colorPop = null;
        this._szBtn = null;
        this._hint = null;
        this._grab = null;
        this._capId = 0;
        this._sel = null;     // {x, y, w, h}
        this._dragMode = null; // 'new' | 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'draw'
        this._dragAnchor = null;
        this._tool = 'select'; // 'select'|'arrow'|'line'|'rect'|'ellipse'|'freehand'|'highlight'|'text'|'step'|'redact'
        this._color = ANNOT_COLORS[0];
        this._strokeIdx = 1; // 4px
        this._annots = [];
        this._redoStack = [];
        this._activeAnnot = null;
        this._stepCounter = 1;
        this._textEntry = null;
        this._textPos = null;
        this._pins = new Set();
        this._ocrCard = null;
        this._ocrBlur = null;
        this._ocrCapId = 0;
        this._ocrLoadWrap = null;
        this._ocrLoadPill = null;
        this._ocrLoadBlur = null;
        this._ocrLoadAnimId = 0;
        this._ocrScanPhase = 0;
        this._hintIdleId = 0;
        this._barIdleId = 0;
        this._captureDelayId = 0;
        this._recording = false;
        this._recFile = '';
        this._recStartSec = 0;
        this._recPill = null;
        this._recBlur = null;
        this._recTimerId = 0;
        this._recTimeLbl = null;
        this._recDot = null;
        this._recKcSig = 0;
        this._recEnabledKeycaster = false;
        this._ffmpegProc = null;
    }

    enable() {
        this._destroyed = false;
        this._bindKey();
        this._settings.connectObject(
            'changed::smart-print-enabled', () => this._bindKey(),
            'changed::smart-print-key', () => this._bindKey(),
            this
        );
    }

    _unbindKey(restoreShell = true) {
        if (this._bindRetryId) {
            GLib.source_remove(this._bindRetryId);
            this._bindRetryId = 0;
        }
        if (this._accelId) {
            try { global.display.disconnect(this._accelId); } catch (_e) {}
            this._accelId = 0;
        }
        if (this._action !== null && this._action !== undefined) {
            try { global.display.ungrab_accelerator(this._action); } catch (_e) {}
            if (this._bindingName) {
                try { Main.wm.allowKeybinding(this._bindingName, Shell.ActionMode.NONE); } catch (_e) {}
            }
        }
        this._action = null;
        this._bindingName = null;
        if (restoreShell)
            this._restoreConflictingShellKeys();
    }

    _savedKeysFile() {
        return GLib.build_filenamev([GLib.get_user_cache_dir(), 'shelldeck', 'smart-print-saved-keys.json']);
    }

    _readPersistedShellKeys() {
        try {
            const [ok, bytes] = GLib.file_get_contents(this._savedKeysFile());
            if (ok) {
                const obj = JSON.parse(new TextDecoder().decode(bytes));
                if (obj && typeof obj === 'object')
                    return obj;
            }
        } catch (_e) {}
        return {};
    }

    _writePersistedShellKeys(obj) {
        try {
            const path = this._savedKeysFile();
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
            GLib.file_set_contents(path, JSON.stringify(obj));
        } catch (_e) {}
    }

    _releaseConflictingShellKey(accel) {
        const target = accel.toLowerCase();
        try {
            const shellKb = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'});
            const persisted = this._readPersistedShellKeys();
            let dirty = false;
            for (const key of ['show-screenshot-ui', 'screenshot', 'screenshot-window']) {
                const cur = shellKb.get_strv(key);
                if (!cur.some(k => k.toLowerCase() === target))
                    continue;
                if (!this._savedShellKeys.has(key))
                    this._savedShellKeys.set(key, Array.isArray(persisted[key]) ? [...persisted[key]] : [...cur]);
                if (!Array.isArray(persisted[key])) {
                    persisted[key] = [...cur];
                    dirty = true;
                }
                shellKb.set_strv(key, cur.filter(k => k.toLowerCase() !== target));
            }
            if (dirty)
                this._writePersistedShellKeys(persisted);
        } catch (_e) {}
    }

    _restoreConflictingShellKeys() {
        const persisted = this._readPersistedShellKeys();
        const entries = new Map(Object.entries(persisted));
        for (const [k, v] of this._savedShellKeys.entries())
            entries.set(k, v);
        if (!entries.size)
            return;
        try {
            const shellKb = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'});
            for (const [key, orig] of entries.entries()) {
                if (Array.isArray(orig)) {
                    try { shellKb.set_strv(key, orig); } catch (_e) {}
                }
            }
        } catch (_e) {}
        this._savedShellKeys.clear();
        try { Gio.File.new_for_path(this._savedKeysFile()).delete(null); } catch (_e) {}
    }

    _bindKey(attempt = 0) {
        this._unbindKey(attempt === 0);
        if (this._destroyed || !this._settings.get_boolean('smart-print-enabled'))
            return;
        const accel = (this._settings.get_string('smart-print-key') || 'Print').trim();
        if (!accel)
            return;
        // Libera o atalho padrão do GNOME (show-screenshot-ui = ['Print']) que bloqueia grab_accelerator após reiniciar
        this._releaseConflictingShellKey(accel);
        try {
            const action = global.display.grab_accelerator(accel, 0);
            if (action === Meta.KeyBindingAction.NONE) {
                const delays = [150, 300, 600, 1200, 2500, 4500];
                if (attempt < delays.length) {
                    this._bindRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delays[attempt], () => {
                        this._bindRetryId = 0;
                        if (!this._destroyed)
                            this._bindKey(attempt + 1);
                        return GLib.SOURCE_REMOVE;
                    });
                } else {
                    console.warn(`[meny] smartPrint: não foi possível capturar "${accel}" após ${delays.length} tentativas`);
                }
                return;
            }
            this._action = action;
            this._bindingName = Meta.external_binding_name_for_action(action);
            Main.wm.allowKeybinding(this._bindingName,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP);
            this._accelId = global.display.connect('accelerator-activated', (_d, act) => {
                if (act === this._action)
                    this.start();
            });
        } catch (e) {
            console.error(`[meny] smartPrint bind: ${e.message}`);
        }
    }

    async start() {
        if (this._destroyed || this._starting || Main.sessionMode.isLocked) return;
        const now = Math.floor(GLib.get_monotonic_time() / 1000);
        if (now - this._lastTriggerMs < 400)
            return;
        this._lastTriggerMs = now;
        if (this._overlay) {
            this.cancel();
            return;
        }
        // Congela o stage ANTES de abrir o modal para preservar menus de applets,
        // popovers da Dock, widgets e tooltips exatamente como estão na tela.
        this._starting = true;
        this._frozenContent = null;
        this._frozenTexture = null;
        this._frozenScale = 1;
        try {
            const ss = new Shell.Screenshot();
            const [content, scale] = await ss.screenshot_stage_to_content();
            if (!this._destroyed && content) {
                this._frozenContent = content;
                this._frozenTexture = content.get_texture();
                this._frozenScale = scale || 1;
            }
        } catch (_e) {
            // Fallback: captura dinâmica sem congelamento
        } finally {
            this._starting = false;
        }
        if (this._destroyed || Main.sessionMode.isLocked) {
            this._frozenContent = null;
            this._frozenTexture = null;
            return;
        }
        this._openSelector();
    }

    setLocked(locked) {
        if (locked) {
            this.cancel();
            if (this._recording)
                this._stopRecording('mp4');
            this._hideOcrLoader();
            this._closeOcrCard();
            for (const pin of this._pins) {
                try { pin.visible = false; } catch (_e) {}
            }
        } else {
            for (const pin of this._pins) {
                try { pin.visible = true; } catch (_e) {}
            }
            if (this._action === null && this._settings?.get_boolean('smart-print-enabled'))
                this._bindKey();
        }
    }

    _activeMonitor() {
        const [px, py] = global.get_pointer();
        for (const m of Main.layoutManager.monitors) {
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return m;
        }
        return Main.layoutManager.primaryMonitor;
    }

    _openSelector() {
        this._sel = null;
        this._dragMode = null;
        this._tool = 'select';
        this._annotRowOpen = false;
        this._annots = [];
        this._redoStack = [];
        this._activeAnnot = null;
        this._stepCounter = 1;
        this._closeTextEntry(false);
        const sw = global.stage.width;
        const sh = global.stage.height;

        const overlay = new St.Widget({
            reactive: true,
            x: 0,
            y: 0,
            width: sw,
            height: sh,
            layout_manager: new Clutter.FixedLayout(),
        });
        if (this._frozenContent) {
            overlay.add_child(new St.Widget({
                x: 0,
                y: 0,
                width: sw,
                height: sh,
                content: this._frozenContent,
                reactive: false,
            }));
        }
        const canvas = new St.DrawingArea({width: sw, height: sh, reactive: false});
        canvas.connect('repaint', area => this._drawOverlay(area));
        overlay.add_child(canvas);

        const hint = new St.Label({
            text: 'Arraste para capturar · Ctrl+A tela inteira · Enter copiar · Esc cancelar',
            style_class: 'sd-print-hint',
        });
        overlay.add_child(hint);
        const mon = this._activeMonitor();
        if (this._hintIdleId) { GLib.source_remove(this._hintIdleId); this._hintIdleId = 0; }
        this._hintIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._hintIdleId = 0;
            if (!this._destroyed && hint.get_stage() && mon) {
                const [, hw] = hint.get_preferred_width(-1);
                hint.set_position(Math.round(mon.x + (mon.width - hw) / 2), Math.round(mon.y + 44));
            }
            return GLib.SOURCE_REMOVE;
        });

        Main.layoutManager.addTopChrome(overlay, {affectsStruts: false, trackFullscreen: false});
        this._overlay = overlay;
        this._canvas = canvas;
        this._hint = hint;

        try {
            this._grab = Main.pushModal(overlay, {actionMode: Shell.ActionMode.POPUP});
        } catch (_e) {
            this._grab = null;
        }
        if (!this._grab) {
            this.cancel();
            return;
        }
        try { global.display.set_cursor(Meta.Cursor.CROSSHAIR); } catch (_e) {}

        this._capId = overlay.connect('captured-event', (_a, ev) => this._onEvent(ev));
    }

    _drawSingleAnnot(cr, a) {
        if (!a) return;
        const [r, g, b] = hexToRgb(a.color);
        const w = a.width || 4;
        cr.save();
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);

        if (a.type === 'redact') {
            if (a.w >= 2 && a.h >= 2) {
                cr.setSourceRGBA(0.08, 0.10, 0.14, 0.82);
                cr.rectangle(a.x, a.y, a.w, a.h);
                cr.fill();
                // Grade visual de mosaico para indicar a área censurada
                cr.save();
                cr.rectangle(a.x, a.y, a.w, a.h);
                cr.clip();
                const cell = 10;
                for (let gx = a.x; gx < a.x + a.w; gx += cell) {
                    for (let gy = a.y; gy < a.y + a.h; gy += cell) {
                        const odd = (Math.floor((gx - a.x) / cell) + Math.floor((gy - a.y) / cell)) % 2 === 0;
                        cr.setSourceRGBA(1, 1, 1, odd ? 0.10 : 0.03);
                        cr.rectangle(gx, gy, cell, cell);
                        cr.fill();
                    }
                }
                cr.restore();
                cr.setSourceRGBA(0.60, 0.78, 0.95, 0.72);
                cr.setLineWidth(1.2);
                cr.rectangle(a.x + 0.5, a.y + 0.5, a.w - 1, a.h - 1);
                cr.stroke();
            }
        } else if (a.type === 'highlight') {
            const pts = a.points || [];
            if (pts.length >= 2) {
                cr.setSourceRGBA(r, g, b, 0.38);
                cr.setLineWidth(w * 4.5);
                cr.moveTo(pts[0][0], pts[0][1]);
                for (let i = 1; i < pts.length; i++)
                    cr.lineTo(pts[i][0], pts[i][1]);
                cr.stroke();
            }
        } else if (a.type === 'freehand') {
            const pts = a.points || [];
            if (pts.length >= 2) {
                cr.setSourceRGBA(r, g, b, 0.98);
                cr.setLineWidth(w);
                cr.moveTo(pts[0][0], pts[0][1]);
                for (let i = 1; i < pts.length; i++)
                    cr.lineTo(pts[i][0], pts[i][1]);
                cr.stroke();
            }
        } else if (a.type === 'line') {
            cr.setSourceRGBA(r, g, b, 0.98);
            cr.setLineWidth(w);
            cr.moveTo(a.x1, a.y1);
            cr.lineTo(a.x2, a.y2);
            cr.stroke();
        } else if (a.type === 'arrow') {
            const dx = a.x2 - a.x1;
            const dy = a.y2 - a.y1;
            const dist = Math.hypot(dx, dy);
            if (dist >= 3) {
                const ang = Math.atan2(dy, dx);
                const headLen = Math.max(w * 3.8, Math.min(dist * 0.42, w * 5.2 + 12));
                const headAng = 27 * Math.PI / 180;
                cr.setSourceRGBA(r, g, b, 0.98);
                cr.setLineWidth(w);
                cr.moveTo(a.x1, a.y1);
                cr.lineTo(a.x2 - Math.cos(ang) * headLen * 0.68, a.y2 - Math.sin(ang) * headLen * 0.68);
                cr.stroke();
                cr.moveTo(a.x2, a.y2);
                cr.lineTo(a.x2 - headLen * Math.cos(ang - headAng), a.y2 - headLen * Math.sin(ang - headAng));
                cr.lineTo(a.x2 - headLen * Math.cos(ang + headAng), a.y2 - headLen * Math.sin(ang + headAng));
                cr.closePath();
                cr.fill();
            }
        } else if (a.type === 'rect') {
            if (a.w >= 2 && a.h >= 2) {
                cr.setSourceRGBA(r, g, b, 0.98);
                cr.setLineWidth(w);
                drawRoundedRectPath(cr, a.x, a.y, a.w, a.h, 8);
                cr.stroke();
            }
        } else if (a.type === 'ellipse') {
            if (a.w >= 2 && a.h >= 2) {
                cr.save();
                cr.translate(a.x + a.w / 2, a.y + a.h / 2);
                cr.scale(a.w / 2, a.h / 2);
                cr.arc(0, 0, 1, 0, Math.PI * 2);
                cr.restore();
                cr.setSourceRGBA(r, g, b, 0.98);
                cr.setLineWidth(w);
                cr.stroke();
            }
        } else if (a.type === 'step') {
            const rad = 15;
            cr.arc(a.x, a.y + 1.5, rad, 0, Math.PI * 2);
            cr.setSourceRGBA(0, 0, 0, 0.36);
            cr.fill();
            cr.arc(a.x, a.y, rad, 0, Math.PI * 2);
            cr.setSourceRGBA(r, g, b, 0.98);
            cr.fill();
            cr.arc(a.x, a.y, rad, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.95);
            cr.setLineWidth(2);
            cr.stroke();
            const txt = String(a.num ?? 1);
            cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(14);
            const ext = cr.textExtents(txt);
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            cr.setSourceRGBA(lum > 0.68 ? 0.08 : 1, lum > 0.68 ? 0.09 : 1, lum > 0.68 ? 0.11 : 1, 0.98);
            cr.moveTo(a.x - ext.width / 2 - (ext.xBearing ?? 0), a.y - ext.height / 2 - (ext.yBearing ?? 0));
            cr.showText(txt);
        } else if (a.type === 'text' && a.text) {
            const sz = a.size || 20;
            cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(sz);
            const ext = cr.textExtents(a.text);
            const padX = 8, padY = 4;
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            if (lum > 0.35)
                cr.setSourceRGBA(0.06, 0.07, 0.10, 0.72);
            else
                cr.setSourceRGBA(1, 1, 1, 0.82);
            drawRoundedRectPath(cr, a.x - padX, a.y - padY, ext.width + padX * 2, ext.height + padY * 2 + 4, 7);
            cr.fill();
            cr.setSourceRGBA(r, g, b, 0.98);
            cr.moveTo(a.x - (ext.xBearing ?? 0), a.y - (ext.yBearing ?? 0));
            cr.showText(a.text);
        }
        cr.restore();
    }

    _drawOverlay(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        // Véu suave fora da área selecionada
        cr.setSourceRGBA(0.03, 0.04, 0.07, 0.46);
        cr.rectangle(0, 0, w, h);
        const s = this._sel;
        if (s && s.w >= 4 && s.h >= 4) {
            cr.newSubPath();
            cr.rectangle(s.x, s.y, s.w, s.h);
            cr.setFillRule(Cairo.FillRule.EVEN_ODD);
            cr.fill();

            // Renderiza anotações recortadas dentro da área selecionada
            if (this._annots.length > 0 || this._activeAnnot) {
                cr.save();
                cr.rectangle(s.x, s.y, s.w, s.h);
                cr.clip();
                for (const a of this._annots)
                    this._drawSingleAnnot(cr, a);
                if (this._activeAnnot)
                    this._drawSingleAnnot(cr, this._activeAnnot);
                cr.restore();
            }

            // Borda luminosa da seleção
            cr.setSourceRGBA(0.42, 0.84, 1.0, 0.95);
            cr.setLineWidth(1.6);
            cr.rectangle(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1);
            cr.stroke();

            // 4 alças de canto sutis (apenas no modo seleção/ajuste)
            if (this._tool === 'select') {
                const corners = [
                    [s.x, s.y],
                    [s.x + s.w, s.y],
                    [s.x, s.y + s.h],
                    [s.x + s.w, s.y + s.h],
                ];
                for (const [cx, cy] of corners) {
                    cr.arc(cx, cy, 5, 0, Math.PI * 2);
                    cr.setSourceRGBA(1, 1, 1, 0.96);
                    cr.fill();
                    cr.arc(cx, cy, 5, 0, Math.PI * 2);
                    cr.setSourceRGBA(0.39, 0.82, 1.0, 0.95);
                    cr.setLineWidth(1.6);
                    cr.stroke();
                }
            }

            // Etiqueta de dimensões + ferramenta ativa
            const toolNames = {
                select: '', arrow: ' · Seta', line: ' · Linha', rect: ' · Retângulo',
                ellipse: ' · Círculo', freehand: ' · Lápis', highlight: ' · Marca-texto',
                text: ' · Texto', step: ` · Passo #${this._stepCounter}`, redact: ' · Desfocar',
            };
            const dimText = `${Math.round(s.w)} × ${Math.round(s.h)}${toolNames[this._tool] || ''}`;
            cr.selectFontFace('Cantarell', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(12);
            const ext = cr.textExtents(dimText);
            const pw = ext.width + 16;
            const ph = 22;
            const px = Math.max(8, Math.min(s.x, w - pw - 8));
            const py = s.y >= ph + 10 ? s.y - ph - 6 : s.y + 8;
            cr.setSourceRGBA(0.08, 0.10, 0.14, 0.84);
            cr.rectangle(px, py, pw, ph);
            cr.fill();
            cr.setSourceRGBA(1, 1, 1, 0.95);
            cr.moveTo(px + 8, py + 15);
            cr.showText(dimText);
        } else {
            cr.fill();
        }
        cr.$dispose();
    }

    _hitHandle(mx, my) {
        const s = this._sel;
        if (!s || s.w < 12 || s.h < 12) return null;
        const near = (x, y) => Math.hypot(mx - x, my - y) <= 12;
        if (near(s.x, s.y)) return 'nw';
        if (near(s.x + s.w, s.y)) return 'ne';
        if (near(s.x, s.y + s.h)) return 'sw';
        if (near(s.x + s.w, s.y + s.h)) return 'se';
        if (mx > s.x && mx < s.x + s.w && my > s.y && my < s.y + s.h) return 'move';
        return null;
    }

    _pointInToolbar(mx, my) {
        for (const actor of [this._toolbar, this._colorPop]) {
            if (!actor?.visible) continue;
            const [tx, ty] = actor.get_transformed_position();
            const [tw, th] = actor.get_transformed_size();
            if (mx >= tx && mx <= tx + tw && my >= ty && my <= ty + th)
                return true;
        }
        return false;
    }

    _pointInTextEntry(mx, my) {
        if (!this._textEntry?.visible) return false;
        const [tx, ty] = this._textEntry.get_transformed_position();
        const [tw, th] = this._textEntry.get_transformed_size();
        return mx >= tx && mx <= tx + tw && my >= ty && my <= ty + th;
    }

    _openTextEntry(mx, my) {
        this._closeTextEntry(true);
        if (!this._overlay || !this._sel) return;
        const s = this._sel;
        const x = Math.max(s.x + 6, Math.min(mx, s.x + s.w - 170));
        const y = Math.max(s.y + 6, Math.min(my - 14, s.y + s.h - 36));
        const entry = new St.Entry({
            style_class: 'sd-print-text-entry',
            hint_text: 'Digite e Enter…',
            can_focus: true,
        });
        entry.set_style(`color: ${this._color};`);
        entry.set_position(Math.round(x), Math.round(y));
        this._overlay.add_child(entry);
        this._textEntry = entry;
        this._textPos = {x, y};
        entry.clutter_text.connect('activate', () => this._closeTextEntry(true));
        entry.grab_key_focus();
    }

    _closeTextEntry(commit = true) {
        if (!this._textEntry) return;
        const txt = (this._textEntry.get_text?.() || '').trim();
        const pos = this._textPos;
        try { this._textEntry.destroy(); } catch (_e) {}
        this._textEntry = null;
        this._textPos = null;
        if (commit && txt && pos) {
            const szMap = [16, 20, 26];
            this._annots.push({
                type: 'text',
                x: pos.x + 8,
                y: pos.y + 6,
                text: txt,
                color: this._color,
                size: szMap[this._strokeIdx] ?? 20,
            });
            this._redoStack = [];
            this._canvas?.queue_repaint();
        }
    }

    _undoAnnot() {
        if (!this._annots.length) return;
        const last = this._annots.pop();
        if (last.type === 'step')
            this._stepCounter = Math.max(1, this._stepCounter - 1);
        this._redoStack.push(last);
        this._canvas?.queue_repaint();
    }

    _redoAnnot() {
        if (!this._redoStack.length) return;
        const item = this._redoStack.pop();
        if (item.type === 'step')
            this._stepCounter = Math.max(this._stepCounter + 1, (item.num || 0) + 1);
        this._annots.push(item);
        this._canvas?.queue_repaint();
    }

    _clearAnnots() {
        this._closeTextEntry(false);
        this._annots = [];
        this._redoStack = [];
        this._activeAnnot = null;
        this._stepCounter = 1;
        this._canvas?.queue_repaint();
    }

    _onEvent(ev) {
        const t = ev.type();
        if (t === Clutter.EventType.KEY_PRESS) {
            const sym = ev.get_key_symbol();
            const state = ev.get_state();
            const ctrl = !!(state & Clutter.ModifierType.CONTROL_MASK);
            const shift = !!(state & Clutter.ModifierType.SHIFT_MASK);

            // Se a caixa de texto inline está aberta, deixa digitar livremente (Esc cancela, Enter confirma)
            if (this._textEntry) {
                if (sym === Clutter.KEY_Escape) {
                    this._closeTextEntry(false);
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
                    this._closeTextEntry(true);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (sym === Clutter.KEY_Escape) {
                if (this._colorPop?.visible) {
                    this._closeColorPop();
                    return Clutter.EVENT_STOP;
                }
                if (this._tool !== 'select') {
                    this._tool = 'select';
                    this._syncToolbarState();
                    this._canvas?.queue_repaint();
                    return Clutter.EVENT_STOP;
                }
                this.cancel();
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (sym === Clutter.KEY_z || sym === Clutter.KEY_Z)) {
                if (shift) this._redoAnnot();
                else this._undoAnnot();
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (sym === Clutter.KEY_y || sym === Clutter.KEY_Y)) {
                this._redoAnnot();
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (sym === Clutter.KEY_a || sym === Clutter.KEY_A)) {
                const mon = this._activeMonitor();
                if (mon) {
                    this._sel = {x: mon.x, y: mon.y, w: mon.width, h: mon.height};
                    if (this._hint) this._hint.visible = false;
                    this._canvas?.queue_repaint();
                    this._showToolbar();
                }
                return Clutter.EVENT_STOP;
            }
            if ((sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) && this._sel?.w >= 8 && this._sel?.h >= 8) {
                this._executeAction('copy');
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (sym === Clutter.KEY_c || sym === Clutter.KEY_C) && this._sel?.w >= 8) {
                this._executeAction('copy');
                return Clutter.EVENT_STOP;
            }
            if (ctrl && (sym === Clutter.KEY_s || sym === Clutter.KEY_S) && this._sel?.w >= 8) {
                this._executeAction('save');
                return Clutter.EVENT_STOP;
            }
            // Atalhos rápidos de ferramenta (sem modificadores e com seleção ativa)
            const hasMod = (ev.get_state() & (
                Clutter.ModifierType.CONTROL_MASK |
                Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.SUPER_MASK |
                Clutter.ModifierType.META_MASK
            )) !== 0;
            if (!hasMod && !this._dragMode && !this._activeAnnot && this._sel?.w >= 8 && this._sel?.h >= 8) {
                const toolKeys = {
                    [Clutter.KEY_b]: 'redact', [Clutter.KEY_B]: 'redact',
                    [Clutter.KEY_a]: 'arrow',  [Clutter.KEY_A]: 'arrow',
                    [Clutter.KEY_r]: 'rect',   [Clutter.KEY_R]: 'rect',
                    [Clutter.KEY_h]: 'highlight', [Clutter.KEY_H]: 'highlight',
                    [Clutter.KEY_t]: 'text',   [Clutter.KEY_T]: 'text',
                    [Clutter.KEY_v]: 'select', [Clutter.KEY_V]: 'select',
                };
                if (sym in toolKeys) {
                    const nextTool = toolKeys[sym];
                    this._tool = this._tool === nextTool ? 'select' : nextTool;
                    if (this._tool !== 'select' && !this._annotRowOpen) {
                        this._annotRowOpen = true;
                        if (this._annotRow) {
                            this._annotRow.visible = true;
                            this._positionToolbar();
                        }
                    }
                    this._syncToolbarState();
                    this._canvas?.queue_repaint();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_p || sym === Clutter.KEY_P) {
                    this._executeAction('pin');
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.BUTTON_PRESS) {
            const [mx, my] = ev.get_coords();
            if (this._pointInTextEntry(mx, my))
                return Clutter.EVENT_PROPAGATE;
            if (this._textEntry)
                this._closeTextEntry(true);
            if (this._pointInToolbar(mx, my))
                return Clutter.EVENT_PROPAGATE;
            if (this._colorPop?.visible)
                this._closeColorPop();
            if (ev.get_button() === 3) {
                if (this._tool !== 'select') {
                    this._tool = 'select';
                    this._syncToolbarState();
                    this._canvas?.queue_repaint();
                    return Clutter.EVENT_STOP;
                }
                this.cancel();
                return Clutter.EVENT_STOP;
            }
            if (ev.get_button() !== 1)
                return Clutter.EVENT_STOP;

            // Modo desenho/texto ativo dentro da área selecionada
            const s = this._sel;
            const inSel = s && s.w >= 12 && s.h >= 12 &&
                mx >= s.x && mx <= s.x + s.w && my >= s.y && my <= s.y + s.h;
            if (this._tool !== 'select' && inSel) {
                if (this._tool === 'text') {
                    this._openTextEntry(mx, my);
                    return Clutter.EVENT_STOP;
                }
                if (this._tool === 'step') {
                    this._annots.push({
                        type: 'step',
                        x: mx,
                        y: my,
                        num: this._stepCounter++,
                        color: this._color,
                    });
                    this._redoStack = [];
                    this._canvas?.queue_repaint();
                    return Clutter.EVENT_STOP;
                }
                this._dragMode = 'draw';
                this._dragAnchor = {mx, my};
                const w = STROKE_WIDTHS[this._strokeIdx] ?? 4;
                if (this._tool === 'freehand' || this._tool === 'highlight') {
                    this._activeAnnot = {type: this._tool, points: [[mx, my]], color: this._color, width: w};
                } else if (this._tool === 'arrow' || this._tool === 'line') {
                    this._activeAnnot = {type: this._tool, x1: mx, y1: my, x2: mx, y2: my, color: this._color, width: w};
                } else if (this._tool === 'rect' || this._tool === 'ellipse' || this._tool === 'redact') {
                    this._activeAnnot = {type: this._tool, x: mx, y: my, w: 0, h: 0, color: this._color, width: w};
                }
                this._canvas?.queue_repaint();
                return Clutter.EVENT_STOP;
            }

            this._hideToolbar();
            const hit = this._tool === 'select' ? this._hitHandle(mx, my) : null;
            if (hit) {
                this._dragMode = hit;
                this._dragAnchor = {mx, my, orig: {...this._sel}};
            } else {
                this._tool = 'select';
                this._dragMode = 'new';
                this._dragAnchor = {mx, my};
                this._sel = {x: mx, y: my, w: 0, h: 0};
            }
            if (this._hint) this._hint.visible = false;
            this._canvas?.queue_repaint();
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.MOTION && this._dragMode) {
            const [mx, my] = ev.get_coords();
            if (this._dragMode === 'draw' && this._activeAnnot) {
                const a = this._activeAnnot;
                const ax = this._dragAnchor.mx;
                const ay = this._dragAnchor.my;
                const shift = !!(ev.get_state() & Clutter.ModifierType.SHIFT_MASK);
                if (a.type === 'freehand' || a.type === 'highlight') {
                    const last = a.points[a.points.length - 1];
                    if (Math.hypot(mx - last[0], my - last[1]) >= 2.5)
                        a.points.push([mx, my]);
                } else if (a.type === 'arrow' || a.type === 'line') {
                    if (shift) {
                        const dx = mx - ax;
                        const dy = my - ay;
                        const dist = Math.hypot(dx, dy);
                        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
                        a.x2 = ax + Math.cos(ang) * dist;
                        a.y2 = ay + Math.sin(ang) * dist;
                    } else {
                        a.x2 = mx;
                        a.y2 = my;
                    }
                } else if (a.type === 'rect' || a.type === 'ellipse' || a.type === 'redact') {
                    let dx = mx - ax;
                    let dy = my - ay;
                    if (shift) {
                        const side = Math.max(Math.abs(dx), Math.abs(dy));
                        dx = Math.sign(dx || 1) * side;
                        dy = Math.sign(dy || 1) * side;
                    }
                    a.x = Math.min(ax, ax + dx);
                    a.y = Math.min(ay, ay + dy);
                    a.w = Math.abs(dx);
                    a.h = Math.abs(dy);
                }
                this._canvas?.queue_repaint();
                return Clutter.EVENT_STOP;
            }

            const sw = global.stage.width;
            const sh = global.stage.height;
            if (this._dragMode === 'new') {
                const ax = this._dragAnchor.mx;
                const ay = this._dragAnchor.my;
                this._sel = {
                    x: Math.min(ax, mx),
                    y: Math.min(ay, my),
                    w: Math.abs(mx - ax),
                    h: Math.abs(my - ay),
                };
            } else if (this._dragMode === 'move') {
                const o = this._dragAnchor.orig;
                this._sel = {
                    x: Math.max(0, Math.min(sw - o.w, o.x + (mx - this._dragAnchor.mx))),
                    y: Math.max(0, Math.min(sh - o.h, o.y + (my - this._dragAnchor.my))),
                    w: o.w,
                    h: o.h,
                };
            } else {
                const o = this._dragAnchor.orig;
                let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
                if (this._dragMode.includes('w')) x1 = mx;
                if (this._dragMode.includes('e')) x2 = mx;
                if (this._dragMode.includes('n')) y1 = my;
                if (this._dragMode.includes('s')) y2 = my;
                this._sel = {
                    x: Math.min(x1, x2),
                    y: Math.min(y1, y2),
                    w: Math.abs(x2 - x1),
                    h: Math.abs(y2 - y1),
                };
            }
            this._canvas?.queue_repaint();
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.BUTTON_RELEASE && this._dragMode) {
            if (this._dragMode === 'draw') {
                this._dragMode = null;
                const a = this._activeAnnot;
                this._activeAnnot = null;
                if (a) {
                    const valid =
                        ((a.type === 'freehand' || a.type === 'highlight') && a.points.length >= 2) ||
                        ((a.type === 'arrow' || a.type === 'line') && Math.hypot(a.x2 - a.x1, a.y2 - a.y1) >= 6) ||
                        ((a.type === 'rect' || a.type === 'ellipse' || a.type === 'redact') && a.w >= 6 && a.h >= 6);
                    if (valid) {
                        this._annots.push(a);
                        this._redoStack = [];
                    }
                }
                this._canvas?.queue_repaint();
                return Clutter.EVENT_STOP;
            }
            this._dragMode = null;
            if (this._sel && this._sel.w >= 12 && this._sel.h >= 12)
                this._showToolbar();
            else
                this._sel = null;
            this._canvas?.queue_repaint();
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _closeColorPop() {
        if (this._colorPop) {
            try { this._colorPop.destroy(); } catch (_e) {}
            this._colorPop = null;
        }
    }

    _toggleColorPop() {
        if (this._colorPop) {
            this._closeColorPop();
            return;
        }
        if (!this._overlay || !this._colorBtn) return;
        const pop = new St.BoxLayout({style_class: 'sd-print-color-pop', reactive: true});
        for (const hex of ANNOT_COLORS) {
            const sw = new St.Button({
                style_class: this._color === hex ? 'sd-print-swatch sd-print-swatch-active' : 'sd-print-swatch',
                can_focus: true,
                accessible_name: `Cor ${hex}`,
                y_align: Clutter.ActorAlign.CENTER,
            });
            sw.set_style(`background-color: ${hex};`);
            sw.connect('clicked', () => {
                this._color = hex;
                if (this._textEntry)
                    this._textEntry.set_style(`color: ${hex};`);
                this._syncToolbarState();
                this._closeColorPop();
            });
            pop.add_child(sw);
        }
        this._overlay.add_child(pop);
        this._colorPop = pop;
        const [bx, by] = this._colorBtn.get_transformed_position();
        const [bw] = this._colorBtn.get_transformed_size();
        const [, pw] = pop.get_preferred_width(-1);
        const [, ph] = pop.get_preferred_height(-1);
        const mon = this._activeMonitor() ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};
        const px = Math.max(mon.x + 8, Math.min(Math.round(bx + bw / 2 - pw / 2), mon.x + mon.width - pw - 8));
        const py = by - ph - 8 >= mon.y + 8 ? Math.round(by - ph - 8) : Math.round(by + 36);
        pop.set_position(px, py);
    }

    _syncToolbarState() {
        for (const [id, btn] of this._toolBtns) {
            if (id === this._tool)
                btn.add_style_class_name('sd-print-tool-btn-active');
            else
                btn.remove_style_class_name('sd-print-tool-btn-active');
        }
        if (this._annotToggleBtn) {
            if (this._annotRowOpen || this._tool !== 'select')
                this._annotToggleBtn.add_style_class_name('sd-print-tool-btn-active');
            else
                this._annotToggleBtn.remove_style_class_name('sd-print-tool-btn-active');
        }
        if (this._colorBtn) {
            const dot = this._colorBtn.get_child();
            if (dot) dot.set_style(`background-color: ${this._color};`);
        }
        if (this._szBtn) {
            const dot = this._szBtn.get_child();
            if (dot?.queue_repaint)
                dot.queue_repaint();
        }
    }

    _geminiGicon() {
        try {
            const f = this._extDir?.get_child('icons')?.get_child('gemini-symbolic.svg');
            if (f?.query_exists(null))
                return new Gio.FileIcon({file: f});
        } catch (_e) {}
        return null;
    }

    _makeToolIcon(kind) {
        const area = new St.DrawingArea({
            width: 15,
            height: 15,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        area.connect('repaint', a => {
            const cr = a.get_context();
            try {
                const [w, h] = a.get_surface_size();
                const fg = a.get_theme_node().get_foreground_color();
                cr.setSourceRGBA(fg.red / 255, fg.green / 255, fg.blue / 255, (fg.alpha / 255) || 0.92);
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.setLineWidth(1.5);

                if (kind === 'select') {
                    // Moldura de seleção pontilhada nos cantos
                    const p = 2.5, s = 3.5;
                    cr.moveTo(p, p + s); cr.lineTo(p, p); cr.lineTo(p + s, p);
                    cr.moveTo(w - p - s, p); cr.lineTo(w - p, p); cr.lineTo(w - p, p + s);
                    cr.moveTo(p, h - p - s); cr.lineTo(p, h - p); cr.lineTo(p + s, h - p);
                    cr.moveTo(w - p - s, h - p); cr.lineTo(w - p, h - p); cr.lineTo(w - p, h - p - s);
                    cr.stroke();
                } else if (kind === 'arrow') {
                    cr.moveTo(3, h - 3);
                    cr.lineTo(w - 3, 3);
                    cr.stroke();
                    cr.moveTo(w - 7.5, 3);
                    cr.lineTo(w - 3, 3);
                    cr.lineTo(w - 3, 7.5);
                    cr.stroke();
                } else if (kind === 'line') {
                    cr.moveTo(2.8, h - 2.8);
                    cr.lineTo(w - 2.8, 2.8);
                    cr.stroke();
                } else if (kind === 'rect') {
                    drawRoundedRectPath(cr, 2.5, 3.2, w - 5, h - 6.4, 2);
                    cr.stroke();
                } else if (kind === 'ellipse') {
                    cr.save();
                    cr.translate(w / 2, h / 2);
                    cr.scale(1, 0.86);
                    cr.arc(0, 0, Math.min(w, h) / 2 - 2.4, 0, Math.PI * 2);
                    cr.restore();
                    cr.stroke();
                } else if (kind === 'highlight') {
                    // Ponta chanfrada de marca-texto + traço embaixo
                    cr.moveTo(4, h - 5.5);
                    cr.lineTo(9.5, 2.2);
                    cr.lineTo(12.8, 5.5);
                    cr.lineTo(7.3, h - 2.2);
                    cr.closePath();
                    cr.stroke();
                    cr.setLineWidth(2.2);
                    cr.moveTo(2.5, h - 2.2);
                    cr.lineTo(12.5, h - 2.2);
                    cr.stroke();
                } else if (kind === 'text') {
                    cr.moveTo(3.2, 3.2);
                    cr.lineTo(w - 3.2, 3.2);
                    cr.moveTo(w / 2, 3.2);
                    cr.lineTo(w / 2, h - 2.6);
                    cr.moveTo(w / 2 - 2.4, h - 2.6);
                    cr.lineTo(w / 2 + 2.4, h - 2.6);
                    cr.stroke();
                } else if (kind === 'step') {
                    cr.arc(w / 2, h / 2, Math.min(w, h) / 2 - 1.8, 0, Math.PI * 2);
                    cr.stroke();
                    cr.setLineWidth(1.4);
                    cr.moveTo(w / 2 - 1.4, h / 2 - 1.8);
                    cr.lineTo(w / 2 + 0.3, h / 2 - 3.0);
                    cr.lineTo(w / 2 + 0.3, h / 2 + 3.0);
                    cr.stroke();
                } else if (kind === 'stroke') {
                    const radii = [2.4, 4.0, 5.6];
                    const r = radii[this._strokeIdx] ?? 4.0;
                    cr.arc(w / 2, h / 2, r, 0, Math.PI * 2);
                    cr.fill();
                }
            } finally {
                cr.$dispose();
            }
        });
        area.connect('style-changed', () => area.queue_repaint());
        return area;
    }

    _hideToolbar() {
        this._closeColorPop();
        this._toolBtns.clear();
        this._annotRow = null;
        this._annotToggleBtn = null;
        this._colorBtn = null;
        this._szBtn = null;
        if (this._toolbarBlur) {
            try { this._toolbarBlur.destroy(); } catch (_e) {}
            this._toolbarBlur = null;
        }
        if (this._toolbar) {
            try { this._toolbar.destroy(); } catch (_e) {}
            this._toolbar = null;
        }
    }

    _positionToolbar() {
        const bar = this._toolbar;
        if (this._destroyed || !bar?.get_stage() || !this._sel)
            return;
        const s = this._sel;
        const [, bw] = bar.get_preferred_width(-1);
        const [, bh] = bar.get_preferred_height(-1);
        const mon = this._activeMonitor() ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};
        const bx = Math.max(mon.x + 12, Math.min(Math.round(s.x + (s.w - bw) / 2), mon.x + mon.width - bw - 12));
        let by = Math.round(s.y + s.h + 12);
        if (by + bh > mon.y + mon.height - 16)
            by = Math.round(s.y - bh - 12);
        if (by < mon.y + 12)
            by = Math.round(s.y + s.h - bh - 14);
        bar.set_position(bx, by);
        bar.opacity = 255;
        try {
            if (!this._toolbarBlur)
                this._toolbarBlur = new RoundedBlur(bar, 14, {blurRadius: 24, brightness: 0.90});
            this._toolbarBlur.layout(bx, by, Math.round(bw), Math.round(bh));
        } catch (_e) {}
    }

    _showToolbar() {
        this._hideToolbar();
        if (!this._overlay || !this._sel) return;

        // Barra compacta em 2 níveis: linha principal curta + gaveta retrátil de anotações
        const bar = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-print-bar',
            reactive: true,
            opacity: 0,
        });

        const mainRow = new St.BoxLayout({
            style_class: 'sd-print-row',
            x_align: Clutter.ActorAlign.CENTER,
        });

        // Botão retrátil para abrir/ocultar ferramentas de desenho/anotação
        const annotToggleBtn = new St.Button({
            style_class: 'button sd-print-tool-btn sd-print-annot-toggle',
            can_focus: true,
            accessible_name: 'Ferramentas de anotação',
            child: new St.Icon({icon_name: 'document-edit-symbolic', icon_size: 14}),
        });
        this._annotToggleBtn = annotToggleBtn;
        mainRow.add_child(annotToggleBtn);
        mainRow.add_child(new St.Widget({style_class: 'sd-print-sep'}));

        // Ações principais compactas
        const addBtn = (iconSpec, label, tip, action, extraClass = '') => {
            const inner = new St.BoxLayout({
                style_class: 'sd-galaxy-mini-inner',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (iconSpec) {
                const ic = typeof iconSpec === 'string'
                    ? new St.Icon({icon_name: iconSpec, icon_size: 14, y_align: Clutter.ActorAlign.CENTER})
                    : new St.Icon({gicon: iconSpec, icon_size: 14, y_align: Clutter.ActorAlign.CENTER});
                inner.add_child(ic);
            }
            if (label)
                inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: extraClass
                    ? `button sd-print-btn ${extraClass}`
                    : (label ? 'button sd-print-btn' : 'button sd-print-btn sd-print-btn-icon'),
                can_focus: true,
                accessible_name: tip,
                child: inner,
            });
            b.connect('clicked', () => this._executeAction(action));
            mainRow.add_child(b);
        };

        const geminiIcon = this._geminiGicon() ?? 'starred-symbolic';
        addBtn('edit-copy-symbolic', 'Copiar', 'Copiar captura (Enter)', 'copy', 'sd-print-btn-primary');
        addBtn('view-pin-symbolic', 'Fixar', 'Fixar imagem flutuante na tela (P)', 'pin');
        addBtn('document-save-symbolic', '', 'Salvar PNG (Ctrl+S)', 'save');
        addBtn('scanner-symbolic', 'OCR', 'Extrair texto (OCR)', 'ocr', 'sd-print-btn-compact');
        addBtn('media-record-symbolic', '', 'Gravar área (MP4 / GIF)', 'record');
        addBtn(geminiIcon, '', 'Perguntar ao Gemini', 'gemini');
        addBtn('window-close-symbolic', '', 'Cancelar (Esc)', 'cancel');

        bar.add_child(mainRow);

        // Linha 2 (retrátil): ferramentas de desenho + cor + espessura + desfazer/limpar
        const showAnnot = this._annotRowOpen || this._tool !== 'select';
        const annotRow = new St.BoxLayout({
            style_class: 'sd-print-row sd-print-annot-row',
            x_align: Clutter.ActorAlign.CENTER,
            visible: showAnnot,
        });

        const tools = [
            ['select', null, 'Ajustar seleção'],
            ['arrow', null, 'Seta'],
            ['line', null, 'Linha'],
            ['rect', null, 'Retângulo'],
            ['ellipse', null, 'Círculo / Elipse'],
            ['freehand', 'document-edit-symbolic', 'Desenho livre'],
            ['highlight', null, 'Marca-texto'],
            ['text', null, 'Escrever texto'],
            ['step', null, 'Numeração (1, 2, 3…)'],
            ['redact', 'view-conceal-symbolic', 'Desfocar / Censurar'],
        ];
        for (const [id, iconName, tip] of tools) {
            const child = iconName
                ? new St.Icon({icon_name: iconName, icon_size: 13})
                : this._makeToolIcon(id);
            const btn = new St.Button({
                style_class: 'button sd-print-tool-btn',
                can_focus: true,
                accessible_name: tip,
                child,
            });
            btn.connect('clicked', () => {
                this._closeTextEntry(true);
                this._closeColorPop();
                this._tool = id;
                this._syncToolbarState();
                this._canvas?.queue_repaint();
            });
            this._toolBtns.set(id, btn);
            annotRow.add_child(btn);
        }

        annotRow.add_child(new St.Widget({style_class: 'sd-print-sep'}));

        // Botão único de cor (abre mini paleta flutuante com as 6 cores)
        const colorDot = new St.Widget({style_class: 'sd-print-color-dot', y_align: Clutter.ActorAlign.CENTER});
        const colorBtn = new St.Button({
            style_class: 'button sd-print-tool-btn sd-print-color-trigger',
            can_focus: true,
            accessible_name: 'Escolher cor',
            child: colorDot,
        });
        colorBtn.connect('clicked', () => this._toggleColorPop());
        this._colorBtn = colorBtn;
        annotRow.add_child(colorBtn);

        // Espessura do traço (F / M / G)
        const szBtn = new St.Button({
            style_class: 'button sd-print-tool-btn',
            can_focus: true,
            accessible_name: 'Espessura do traço',
            child: this._makeToolIcon('stroke'),
        });
        szBtn.connect('clicked', () => {
            this._strokeIdx = (this._strokeIdx + 1) % STROKE_WIDTHS.length;
            this._syncToolbarState();
        });
        this._szBtn = szBtn;
        annotRow.add_child(szBtn);

        // Desfazer / Refazer / Limpar
        const addUtil = (iconName, tip, cb) => {
            const b = new St.Button({
                style_class: 'button sd-print-tool-btn',
                can_focus: true,
                accessible_name: tip,
                child: new St.Icon({icon_name: iconName, icon_size: 13}),
            });
            b.connect('clicked', cb);
            annotRow.add_child(b);
        };
        addUtil('edit-undo-symbolic', 'Desfazer (Ctrl+Z)', () => this._undoAnnot());
        addUtil('edit-redo-symbolic', 'Refazer (Ctrl+Shift+Z)', () => this._redoAnnot());
        addUtil('edit-clear-symbolic', 'Limpar anotações', () => this._clearAnnots());

        this._annotRow = annotRow;
        bar.add_child(annotRow);

        annotToggleBtn.connect('clicked', () => {
            this._closeColorPop();
            this._annotRowOpen = !annotRow.visible;
            annotRow.visible = this._annotRowOpen;
            if (!this._annotRowOpen && this._tool !== 'select') {
                this._closeTextEntry(true);
                this._tool = 'select';
                this._canvas?.queue_repaint();
            }
            this._syncToolbarState();
            if (this._barIdleId) { GLib.source_remove(this._barIdleId); this._barIdleId = 0; }
            this._barIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._barIdleId = 0;
                this._positionToolbar();
                return GLib.SOURCE_REMOVE;
            });
        });

        this._syncToolbarState();
        this._overlay.add_child(bar);
        this._toolbar = bar;

        if (this._barIdleId) { GLib.source_remove(this._barIdleId); this._barIdleId = 0; }
        this._barIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._barIdleId = 0;
            this._positionToolbar();
            return GLib.SOURCE_REMOVE;
        });
    }

    cancel() {
        if (this._hintIdleId) { GLib.source_remove(this._hintIdleId); this._hintIdleId = 0; }
        if (this._barIdleId) { GLib.source_remove(this._barIdleId); this._barIdleId = 0; }
        this._closeTextEntry(false);
        this._hideToolbar();
        try { global.display.set_cursor(Meta.Cursor.DEFAULT); } catch (_e) {}
        if (this._capId && this._overlay) {
            try { this._overlay.disconnect(this._capId); } catch (_e) {}
            this._capId = 0;
        }
        if (this._grab) {
            try { Main.popModal(this._grab); } catch (_e) {}
            this._grab = null;
        }
        if (this._overlay) {
            try { Main.layoutManager.removeChrome(this._overlay); } catch (_e) {}
            try { this._overlay.destroy(); } catch (_e) {}
            this._overlay = null;
            this._canvas = null;
            this._hint = null;
        }
        this._frozenContent = null;
        this._frozenTexture = null;
        this._frozenScale = 1;
        this._sel = null;
        this._dragMode = null;
        this._tool = 'select';
        this._annotRowOpen = false;
        this._annots = [];
        this._redoStack = [];
        this._activeAnnot = null;
        this._stepCounter = 1;
    }

    async _captureFromTexture(texture, scale, rect) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        await Shell.Screenshot.composite_to_stream(
            texture,
            Math.round(rect.x * scale),
            Math.round(rect.y * scale),
            Math.max(1, Math.round(rect.w * scale)),
            Math.max(1, Math.round(rect.h * scale)),
            scale,
            null, 0, 0, 1,
            stream
        );
        stream.close(null);
        const gbytes = stream.steal_as_bytes();
        return {gbytes, arr: gbytes.toArray()};
    }

    _captureRect(rect) {
        return new Promise((resolve, reject) => {
            try {
                const ss = new Shell.Screenshot();
                const stream = Gio.MemoryOutputStream.new_resizable();
                ss.screenshot_area(
                    Math.round(rect.x),
                    Math.round(rect.y),
                    Math.max(1, Math.round(rect.w)),
                    Math.max(1, Math.round(rect.h)),
                    stream,
                    (s, res) => {
                        try {
                            s.screenshot_area_finish(res);
                            stream.close(null);
                            const gbytes = stream.steal_as_bytes();
                            resolve({gbytes, arr: gbytes.toArray()});
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            } catch (e) {
                reject(e);
            }
        });
    }

    _annotateScriptPath() {
        if (this._extDir)
            return this._extDir.get_child('lib').get_child('annotate_png.py').get_path();
        const url = import.meta.url;
        const f = Gio.File.new_for_uri(url);
        return f.get_parent().get_child('annotate_png.py').get_path();
    }

    _executeAction(action) {
        if (action === 'cancel') {
            this.cancel();
            return;
        }
        if (action === 'printy') {
            this.cancel();
            try { Gio.Subprocess.new(['printy'], Gio.SubprocessFlags.NONE); } catch (_e) {}
            return;
        }
        if (action === 'record') {
            const rect = this._sel ? {...this._sel} : null;
            this.cancel();
            if (rect && rect.w >= 16 && rect.h >= 16)
                this._startRecording(rect);
            return;
        }
        this._closeTextEntry(true);
        const rect = this._sel ? {...this._sel} : null;
        const frozenTex = this._frozenTexture;
        const frozenScale = this._frozenScale || 1;
        const annots = this._annots.map(a => ({
            ...a,
            ...(Array.isArray(a.points) ? {points: a.points.map(pt => [...pt])} : {}),
        }));
        this.cancel();
        if (!rect || rect.w < 4 || rect.h < 4)
            return;

        const handleCapture = ({gbytes, arr}) => {
            if (this._destroyed || !arr?.length) return;
            Promise.resolve().then(async () => {
                let finalBytes = gbytes;
                let finalArr = arr;
                if (annots.length > 0) {
                    try {
                        const res = await compositeAnnotationsPng(this._annotateScriptPath(), arr, rect, annots);
                        if (this._destroyed) return;
                        finalBytes = res.gbytes;
                        finalArr = res.arr;
                    } catch (e) {
                        console.error(`[meny] smartPrint annotate: ${e.message}`);
                        Main.notify('Captura cancelada', `Falha ao aplicar anotações/censura: ${e.message}`);
                        return;
                    }
                }
                if (this._destroyed) return;
                if (action === 'copy') {
                    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', finalBytes);
                    let thumb = null;
                    try { thumb = Gio.BytesIcon.new(finalBytes); } catch (_e) {}
                    this._notify(
                        'Captura copiada',
                        `${Math.round(rect.w)}×${Math.round(rect.h)} px na área de transferência.`,
                        {
                            gicon: thumb,
                            actions: [
                                {
                                    label: 'Salvar',
                                    cb: () => this._savePng(finalBytes),
                                },
                                {
                                    label: 'Copiar',
                                    cb: () => {
                                        try {
                                            St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', finalBytes);
                                        } catch (_e) {}
                                    },
                                },
                                {
                                    label: 'Fixar',
                                    cb: () => this._createPin(finalBytes, finalArr, rect),
                                },
                            ],
                        }
                    );
                } else if (action === 'save') {
                    this._savePng(finalBytes);
                } else if (action === 'ocr') {
                    this._runOcr(finalArr, rect);
                } else if (action === 'pin') {
                    this._createPin(finalBytes, finalArr, rect);
                } else if (action === 'gemini') {
                    const gem = global._shelldeck?.gemini;
                    if (gem?.openWithImage)
                        gem.openWithImage(finalArr, '');
                    else
                        Main.notify('ShellDeck', 'Gemini indisponível no momento.');
                }
            });
        };

        // Se a tela foi congelada no momento do Print, recorta direto da textura (preserva menus/popups!)
        if (frozenTex) {
            this._captureFromTexture(frozenTex, frozenScale, rect)
                .then(handleCapture)
                .catch(e => {
                    console.error(`[meny] smartPrint frozen capture: ${e.message}`);
                    this._captureRect(rect).then(handleCapture).catch(e2 => {
                        console.error(`[meny] smartPrint capture: ${e2.message}`);
                        Main.notify('Captura de tela', `Falha ao capturar área: ${e2.message}`);
                    });
                });
            return;
        }

        // Fallback sem congelamento: aguarda 1 frame (~45ms) para o overlay sumir antes de capturar
        if (this._captureDelayId) { GLib.source_remove(this._captureDelayId); this._captureDelayId = 0; }
        this._captureDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
            this._captureDelayId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._captureRect(rect).then(handleCapture).catch(e => {
                console.error(`[meny] smartPrint capture: ${e.message}`);
                Main.notify('Captura de tela', `Falha ao capturar área: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    _notify(title, body, {gicon = null, iconName = 'camera-photo-symbolic', actions = [], onActivate = null} = {}) {
        if (this._destroyed)
            return;
        try {
            if (!this._notifSource) {
                this._notifSource = new MessageTray.Source({
                    title: 'Captura de tela',
                    iconName: 'camera-photo-symbolic',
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
                opts.iconName = iconName;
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
            console.error(`[meny] smartPrint notify: ${e.message}`);
            Main.notify(title, body);
        }
    }

    _savePng(gbytes) {
        const dir = expandHome(this._settings.get_string('smart-print-save-dir') || '~/Imagens/Capturas de tela');
        try { GLib.mkdir_with_parents(dir, 0o700); } catch (_e) {}
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        const full = GLib.build_filenamev([dir, `Captura-${stamp}.png`]);
        const file = Gio.File.new_for_path(full);
        file.replace_contents_bytes_async(
            gbytes, null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
            null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', gbytes);
                    const fileUri = file.get_uri();
                    const dirUri = GLib.filename_to_uri(dir, null);
                    let thumb = null;
                    try { thumb = Gio.FileIcon.new(file); } catch (_e) {}
                    const openImage = () => {
                        try { Gio.AppInfo.launch_default_for_uri(fileUri, null); } catch (_e) {}
                    };
                    this._notify(
                        'Captura salva e copiada',
                        GLib.path_get_basename(full),
                        {
                            gicon: thumb,
                            onActivate: openImage,
                            actions: [
                                {label: 'Abrir imagem', cb: openImage},
                                {
                                    label: 'Abrir pasta',
                                    cb: () => {
                                        try { Gio.AppInfo.launch_default_for_uri(dirUri, null); } catch (_e) {}
                                    },
                                },
                                {
                                    label: 'Copiar',
                                    cb: () => {
                                        try {
                                            St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', gbytes);
                                        } catch (_e) {}
                                    },
                                },
                            ],
                        }
                    );
                } catch (e) {
                    this._notify('Captura de tela', `Erro ao salvar: ${e.message}`);
                }
            }
        );
    }

    _hideOcrLoader() {
        if (this._ocrLoadAnimId) {
            GLib.source_remove(this._ocrLoadAnimId);
            this._ocrLoadAnimId = 0;
        }
        if (this._ocrLoadBlur) {
            try { this._ocrLoadBlur.destroy(); } catch (_e) {}
            this._ocrLoadBlur = null;
        }
        if (this._ocrLoadPill) {
            try { Main.layoutManager.removeChrome(this._ocrLoadPill); } catch (_e) {}
            try { this._ocrLoadPill.destroy(); } catch (_e) {}
            this._ocrLoadPill = null;
        }
        if (this._ocrLoadWrap) {
            try { Main.layoutManager.removeChrome(this._ocrLoadWrap); } catch (_e) {}
            try { this._ocrLoadWrap.destroy(); } catch (_e) {}
            this._ocrLoadWrap = null;
        }
    }

    _showOcrLoader(rect, subtitle) {
        this._hideOcrLoader();
        this._ocrScanPhase = 0;

        // 1) Moldura com feixe laser escaneando exatamente a área capturada
        if (rect && rect.w >= 24 && rect.h >= 24) {
            const rw = Math.round(rect.w);
            const rh = Math.round(rect.h);
            const scan = new St.DrawingArea({
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: rw,
                height: rh,
                reactive: false,
            });
            scan.connect('repaint', area => {
                const cr = area.get_context();
                const [w, h] = area.get_surface_size();
                const p = 0.5 - 0.5 * Math.cos(this._ocrScanPhase); // 0 -> 1 -> 0 suave
                const beamY = p * h;

                // Fundo translúcido bem sutil
                cr.setSourceRGBA(0.06, 0.14, 0.20, 0.18);
                cr.rectangle(0, 0, w, h);
                cr.fill();

                // Rastro luminoso do scanner
                const gradH = Math.max(24, Math.min(72, h * 0.35));
                const g = new Cairo.LinearGradient(0, beamY - gradH, 0, beamY + gradH);
                g.addColorStopRGBA(0, 0.39, 0.82, 1.0, 0.0);
                g.addColorStopRGBA(0.5, 0.39, 0.82, 1.0, 0.36);
                g.addColorStopRGBA(1, 0.39, 0.82, 1.0, 0.0);
                cr.setSource(g);
                cr.rectangle(0, Math.max(0, beamY - gradH), w, gradH * 2);
                cr.fill();

                // Linha central brilhante
                cr.setSourceRGBA(0.75, 0.95, 1.0, 0.92);
                cr.setLineWidth(2);
                cr.moveTo(0, beamY);
                cr.lineTo(w, beamY);
                cr.stroke();

                // Cantos minimalistas
                const cl = Math.min(18, Math.floor(Math.min(w, h) * 0.25));
                cr.setSourceRGBA(0.45, 0.85, 1.0, 0.92);
                cr.setLineWidth(2.4);
                cr.setLineCap(Cairo.LineCap.ROUND);
                for (const [cx, cy, dx, dy] of [
                    [2, 2, 1, 1], [w - 2, 2, -1, 1],
                    [2, h - 2, 1, -1], [w - 2, h - 2, -1, -1],
                ]) {
                    cr.moveTo(cx + dx * cl, cy);
                    cr.lineTo(cx, cy);
                    cr.lineTo(cx, cy + dy * cl);
                    cr.stroke();
                }
                cr.$dispose();
            });
            Main.layoutManager.addTopChrome(scan, {affectsStruts: false, trackFullscreen: false});
            this._ocrLoadWrap = scan;
        }

        // 2) Cápsula flutuante gnome-blur com indicador animado (sem notificação)
        const pill = new St.BoxLayout({
            style_class: 'sd-ocr-loader-pill',
            reactive: false,
        });
        const spinner = new St.DrawingArea({width: 18, height: 18, y_align: Clutter.ActorAlign.CENTER});
        spinner.connect('repaint', area => {
            const cr = area.get_context();
            const [w, h] = area.get_surface_size();
            const cx = w / 2, cy = h / 2, r = 6.5;
            cr.setLineWidth(2.2);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setSourceRGBA(1, 1, 1, 0.16);
            cr.arc(cx, cy, r, 0, Math.PI * 2);
            cr.stroke();
            const start = this._ocrScanPhase * 2.2;
            cr.setSourceRGBA(0.39, 0.82, 1.0, 0.96);
            cr.arc(cx, cy, r, start, start + Math.PI * 1.15);
            cr.stroke();
            cr.$dispose();
        });
        const lbl = new St.Label({
            text: subtitle || 'Extraindo texto…',
            style_class: 'sd-ocr-loader-lbl',
            y_align: Clutter.ActorAlign.CENTER,
        });
        pill.add_child(spinner);
        pill.add_child(lbl);

        Main.layoutManager.addTopChrome(pill, {affectsStruts: false, trackFullscreen: false});
        this._ocrLoadPill = pill;

        const mon = this._activeMonitor() ?? Main.layoutManager.primaryMonitor;
        const [, pw] = pill.get_preferred_width(-1);
        const [, ph] = pill.get_preferred_height(-1);
        const w = Math.max(180, Math.round(pw));
        const h = Math.max(36, Math.round(ph));
        let px = mon ? Math.round(mon.x + (mon.width - w) / 2) : 600;
        let py = mon ? Math.round(mon.y + (Main.panel?.height ?? 32) + 20) : 56;
        if (rect && mon) {
            px = Math.max(mon.x + 14, Math.min(Math.round(rect.x + (rect.w - w) / 2), mon.x + mon.width - w - 14));
            py = Math.round(rect.y + rect.h + 12);
            if (py + h > mon.y + mon.height - 16)
                py = Math.max(mon.y + 44, Math.round(rect.y - h - 12));
        }
        pill.set_position(px, py);
        try {
            this._ocrLoadBlur = new RoundedBlur(pill, 18, {blurRadius: 22, brightness: 0.90});
            this._ocrLoadBlur.layout(px, py, w, h);
        } catch (_e) {}

        this._ocrLoadAnimId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            if (this._destroyed) {
                this._ocrLoadAnimId = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._ocrScanPhase += 0.14;
            this._ocrLoadWrap?.queue_repaint();
            spinner.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    async _runOcr(pngArr, rect = null) {
        const pref = this._settings.get_string('smart-print-ocr-engine') || 'auto';
        const hasTess = !!GLib.find_program_in_path('tesseract');
        const useTess = pref === 'tesseract' || (pref === 'auto' && hasTess);

        this._showOcrLoader(rect, useTess ? 'Extraindo texto (Tesseract)…' : 'Extraindo texto…');
        try {
            let text = '';
            let engineName = '';
            if (useTess) {
                text = await runTesseractOcr(pngArr);
                engineName = 'Tesseract';
            } else {
                text = await ocrImageWithGemini(pngArr);
                engineName = 'Gemini Vision';
            }
            this._hideOcrLoader();
            if (this._destroyed) return;
            if (!text) {
                Main.notify('OCR', 'Nenhum texto legível encontrado nesta captura.');
                return;
            }
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
            this._showOcrResultCard(text, engineName);
        } catch (e) {
            this._hideOcrLoader();
            if (!this._destroyed)
                Main.notify('Erro no OCR', `${e.message}`);
        }
    }

    _closeOcrCard() {
        if (this._ocrCapId) {
            try { global.stage.disconnect(this._ocrCapId); } catch (_e) {}
            this._ocrCapId = 0;
        }
        if (this._ocrBlur) {
            try { this._ocrBlur.destroy(); } catch (_e) {}
            this._ocrBlur = null;
        }
        if (this._ocrCard) {
            try { Main.layoutManager.removeChrome(this._ocrCard); } catch (_e) {}
            try { this._ocrCard.destroy(); } catch (_e) {}
            this._ocrCard = null;
        }
    }

    _showOcrResultCard(text, engineName) {
        this._closeOcrCard();
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-galaxy-guide',
            reactive: true,
        });
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pop-hdr'});
        hdr.add_child(new St.Icon({icon_name: 'document-edit-symbolic', icon_size: 18}));
        hdr.add_child(new St.Label({
            text: `Texto copiado (${engineName})`,
            style_class: 'sd-galaxy-pop-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const closeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            can_focus: true,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 14}),
        });
        closeBtn.connect('clicked', () => this._closeOcrCard());
        hdr.add_child(closeBtn);
        card.add_child(hdr);

        const scroll = new St.ScrollView({
            x_expand: true,
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style_class: 'sd-ocr-scroll',
        });
        const textBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const lbl = new St.Label({text: text.slice(0, 3000), style_class: 'sd-ocr-text', x_expand: true});
        lbl.clutter_text.line_wrap = true;
        lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        lbl.clutter_text.selectable = true;
        textBox.add_child(lbl);
        scroll.set_child(textBox);
        card.add_child(scroll);

        const acts = new St.BoxLayout({x_expand: true, style_class: 'sd-galaxy-pill-row'});
        acts.layout_manager.homogeneous = true;
        const copyBtn = new St.Button({label: 'Copiar novamente', style_class: 'button sd-galaxy-pill sd-galaxy-pill-on', can_focus: true, x_expand: true});
        copyBtn.connect('clicked', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
            copyBtn.label = 'Copiado ✓';
        });
        const askBtn = new St.Button({label: 'Perguntar ao Gemini', style_class: 'button sd-galaxy-pill', can_focus: true, x_expand: true});
        askBtn.connect('clicked', () => {
            this._closeOcrCard();
            global._shelldeck?.gemini?.askDirect?.(`Analise este texto extraído da minha tela:\n\n${text.slice(0, 4000)}`);
        });
        acts.add_child(copyBtn);
        acts.add_child(askBtn);
        card.add_child(acts);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._ocrCard = card;

        const mon = this._activeMonitor() ?? Main.layoutManager.primaryMonitor;
        const w = 420;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.min(360, Math.max(150, Math.round(natH)));
        const x = mon ? Math.round(mon.x + mon.width - w - 24) : 700;
        const y = mon ? Math.round(mon.y + (Main.panel?.height ?? 32) + 18) : 64;
        card.set_position(x, y);
        try {
            this._ocrBlur = new RoundedBlur(card, 20, {blurRadius: 26, brightness: 0.90});
            this._ocrBlur.layout(x, y, w, h);
        } catch (_e) {}

        this._ocrCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (!this._ocrCard) return Clutter.EVENT_PROPAGATE;
            if (ev.type() === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this._closeOcrCard();
                return Clutter.EVENT_PROPAGATE;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    // ── Pin Screenshot: cartão flutuante sempre no topo, arrastável e com transparência no scroll! ──
    _createPin(gbytes, pngArr, rect) {
        let img;
        try {
            img = imageContent(gbytes);
        } catch (e) {
            Main.notify('Fixar captura', `Erro ao renderizar imagem: ${e.message}`);
            return;
        }
        const maxW = 620, maxH = 460;
        const scale = Math.min(1, maxW / Math.max(1, rect.w), maxH / Math.max(1, rect.h));
        const dw = Math.max(140, Math.round(rect.w * scale));
        const dh = Math.max(90, Math.round(rect.h * scale));

        const pin = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-pin-card',
            reactive: true,
        });
        pin.set_pivot_point(0.5, 0.5);
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-pin-hdr'});
        hdr.add_child(new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 13}));
        const titleLbl = new St.Label({
            text: `${Math.round(rect.w)}×${Math.round(rect.h)} · Arraste`,
            style_class: 'sd-pin-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(titleLbl);

        const mkBtn = (ic, tip, cb, extraCls = '') => {
            const b = new St.Button({
                style_class: extraCls ? `button sd-dl-act ${extraCls}` : 'button sd-dl-act',
                reactive: true,
                can_focus: true,
                accessible_name: tip,
                child: new St.Icon({icon_name: ic, icon_size: 13}),
            });
            b.connect('clicked', cb);
            return b;
        };

        const closePin = () => {
            this._pins.delete(pin);
            try { Main.layoutManager.removeChrome(pin); } catch (_e) {}
            try { pin.destroy(); } catch (_e) {}
        };
        let zoomFactor = 1.0;
        let effectiveZoomPct = 100;
        let shaded = false;
        const pic = new St.Widget({
            width: dw,
            height: dh,
            content: img,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
            reactive: false,
        });
        const updatePinTitle = () => {
            const opPct = Math.round((pin.opacity / 255) * 100);
            titleLbl.text = shaded
                ? `Recolhido · ${Math.round(rect.w)}×${Math.round(rect.h)}`
                : `${effectiveZoomPct}% · ${opPct}% α`;
        };
        const applyPinZoom = nextZoom => {
            const mon = this._activeMonitor() ?? Main.layoutManager.primaryMonitor;
            const maxMonW = mon ? Math.round(mon.width * 0.85) : 1200;
            const maxMonH = mon ? Math.round(mon.height * 0.80) : 820;
            const maxZoom = Math.min(2.2, maxMonW / Math.max(1, dw), maxMonH / Math.max(1, dh));
            zoomFactor = Math.max(0.4, Math.min(Math.max(1.0, maxZoom), nextZoom));
            const nw = Math.max(96, Math.round(dw * zoomFactor));
            const nh = Math.max(64, Math.round(dh * zoomFactor));
            effectiveZoomPct = Math.round((nw / Math.max(1, dw)) * 100);
            pic.set_size(nw, nh);
            if (mon) {
                const [px, py] = pin.get_position();
                const nx = Math.max(mon.x + 8, Math.min(px, mon.x + mon.width - nw - 24));
                const ny = Math.max(mon.y + (Main.panel?.height ?? 32) + 8, Math.min(py, mon.y + mon.height - nh - 56));
                if (nx !== px || ny !== py)
                    pin.set_position(nx, ny);
            }
            updatePinTitle();
        };

        const shadeIco = new St.Icon({icon_name: 'go-up-symbolic', icon_size: 13});
        const shadeBtn = new St.Button({
            style_class: 'button sd-dl-act',
            reactive: true,
            can_focus: true,
            accessible_name: 'Recolher / Expandir captura',
            child: shadeIco,
        });
        shadeBtn.connect('clicked', () => {
            shaded = !shaded;
            pic.visible = !shaded;
            shadeIco.icon_name = shaded ? 'go-down-symbolic' : 'go-up-symbolic';
            updatePinTitle();
        });
        hdr.add_child(shadeBtn);
        hdr.add_child(mkBtn('edit-copy-symbolic', 'Copiar imagem', () => {
            St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', gbytes);
            Main.notify('Captura fixada', 'Imagem copiada!');
        }));
        hdr.add_child(mkBtn('document-save-symbolic', 'Salvar PNG', () => this._savePng(gbytes)));
        hdr.add_child(mkBtn('folder-download-symbolic', 'Enviar para Drop Shelf', () => {
            if (!global._shelldeck?.dropShelf?.addPaths) {
                Main.notify('Drop Shelf', 'Ative o Drop Shelf nas preferências do ShellDeck.');
                return;
            }
            const runtimeDir = GLib.get_user_runtime_dir() || GLib.get_tmp_dir();
            const outPath = GLib.build_filenamev([runtimeDir, `shelldeck-pin-${Date.now()}.png`]);
            Gio.File.new_for_path(outPath).replace_contents_bytes_async(
                gbytes, null, false,
                Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION,
                null, (f, res) => {
                    if (this._destroyed) return;
                    try {
                        f.replace_contents_finish(res);
                        global._shelldeck?.dropShelf?.addPaths?.([outPath], {autoOpen: true});
                    } catch (e) {
                        Main.notify('Drop Shelf', `Falha ao enviar captura: ${e.message}`);
                    }
                }
            );
        }));
        hdr.add_child(mkBtn('document-edit-symbolic', 'Extrair texto (OCR)', () => this._runOcr(pngArr)));
        hdr.add_child(mkBtn('starred-symbolic', 'Perguntar ao Gemini', () => {
            global._shelldeck?.gemini?.openWithImage?.(pngArr, '');
        }));
        hdr.add_child(mkBtn('window-close-symbolic', 'Fechar imagem fixada', closePin, 'sd-pin-close-btn'));
        pin.add_child(hdr);
        pin.add_child(pic);

        Main.layoutManager.addTopChrome(pin, {
            affectsStruts: false,
            affectsInputRegion: true,
            trackFullscreen: false,
        });
        const mon = this._activeMonitor() ?? Main.layoutManager.primaryMonitor;
        const panelH = Main.panel?.height ?? 32;
        const cardW = dw + 16;
        const cardH = dh + 42;
        let initX = Math.round(rect.x);
        let initY = Math.round(rect.y);
        if (mon) {
            if (rect.w >= mon.width * 0.85 && rect.h >= mon.height * 0.85) {
                initX = Math.round(mon.x + (mon.width - cardW) / 2);
                initY = Math.round(mon.y + panelH + (mon.height - panelH - cardH) / 2);
            } else {
                initX = Math.max(mon.x + 10, Math.min(initX, mon.x + mon.width - cardW - 10));
                initY = Math.max(mon.y + panelH + 8, Math.min(initY, mon.y + mon.height - cardH - 12));
            }
        }
        pin.set_position(initX, initY);
        pin.set({opacity: 0, scale_x: 0.94, scale_y: 0.94});
        pin.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                try { Main.layoutManager._queueUpdateRegions?.(); } catch (_e) {}
            },
        });
        this._pins.add(pin);

        // Scroll: Ctrl+Scroll redimensiona (40%..220%); Scroll simples ajusta opacidade (35%..100%)
        pin.connect('scroll-event', (_a, ev) => {
            const dir = ev.get_scroll_direction();
            let steps = 0;
            if (dir === Clutter.ScrollDirection.UP) steps = 1;
            else if (dir === Clutter.ScrollDirection.DOWN) steps = -1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) steps = -ev.get_scroll_delta()[1];
            if (!steps) return Clutter.EVENT_PROPAGATE;
            const ctrl = (ev.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            if (ctrl && !shaded) {
                applyPinZoom(zoomFactor + steps * 0.12);
            } else {
                pin.opacity = Math.max(90, Math.min(255, Math.round(pin.opacity + steps * 20)));
                updatePinTitle();
            }
            return Clutter.EVENT_STOP;
        });

        // Arrastar o pin livremente pela tela (duplo-clique reseta; clique do meio fecha)
        let lastClickTime = 0;
        let lastClickX = 0;
        let lastClickY = 0;
        let dragCapId = 0;
        const endDrag = () => {
            if (dragCapId) {
                try { global.stage.disconnect(dragCapId); } catch (_e) {}
                dragCapId = 0;
            }
        };
        const isInsideButton = ev => {
            let src = null;
            try { src = global.stage.get_event_actor?.(ev) ?? null; } catch (_e) {}
            if (!src) {
                try { src = ev.get_source?.() ?? null; } catch (_e) {}
            }
            while (src && src !== pin) {
                if (src instanceof St.Button)
                    return true;
                src = src.get_parent();
            }
            return false;
        };

        pin.connect('destroy', endDrag);
        pin.connect('button-press-event', (_a, ev) => {
            const btnNum = ev.get_button();
            if (btnNum === 2) {
                closePin();
                return Clutter.EVENT_STOP;
            }
            if (btnNum !== 1) return Clutter.EVENT_PROPAGATE;
            // Nunca intercepta nem reordena o ator quando o clique é em um botão do cabeçalho
            // (no GNOME Shell 51, set_child_above_sibling ou capturar o release cancela o ClickGesture do St.Button)
            if (isInsideButton(ev))
                return Clutter.EVENT_PROPAGATE;
            // Traz o pin clicado para cima dos demais pins somente se ainda não estiver no topo
            try {
                const parent = pin.get_parent();
                if (parent && parent.get_last_child() !== pin)
                    parent.set_child_above_sibling(pin, null);
            } catch (_e) {}
            const nowT = ev.get_time();
            const [cx, cy] = ev.get_coords();
            if (lastClickTime > 0 && (nowT - lastClickTime) < 400 && Math.hypot(cx - lastClickX, cy - lastClickY) <= 6) {
                lastClickTime = 0;
                pin.opacity = 255;
                if (shaded) {
                    shaded = false;
                    pic.visible = true;
                    shadeIco.icon_name = 'go-up-symbolic';
                }
                applyPinZoom(1.0);
                return Clutter.EVENT_STOP;
            }
            lastClickTime = nowT;
            lastClickX = cx;
            lastClickY = cy;
            const [sx, sy] = ev.get_coords();
            const [ox, oy] = pin.get_position();
            let moved = false;
            endDrag();
            dragCapId = global.stage.connect('captured-event', (_s, e2) => {
                if (this._destroyed || !pin.get_stage()) {
                    endDrag();
                    return Clutter.EVENT_PROPAGATE;
                }
                const tp = e2.type();
                if (tp === Clutter.EventType.MOTION) {
                    if (!(e2.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                        endDrag();
                        return Clutter.EVENT_STOP;
                    }
                    const [mx, my] = e2.get_coords();
                    if (!moved && Math.hypot(mx - sx, my - sy) < 3)
                        return Clutter.EVENT_PROPAGATE;
                    moved = true;
                    const sw = global.stage.width;
                    const sh = global.stage.height;
                    const [pw, ph] = pin.get_size();
                    const nx = Math.max(-pw + 48, Math.min(sw - 48, Math.round(ox + (mx - sx))));
                    const ny = Math.max(0, Math.min(sh - 36, Math.round(oy + (my - sy))));
                    pin.set_position(nx, ny);
                    return Clutter.EVENT_STOP;
                }
                if (tp === Clutter.EventType.BUTTON_RELEASE) {
                    const wasDrag = moved;
                    endDrag();
                    if (wasDrag) {
                        try { Main.layoutManager._queueUpdateRegions?.(); } catch (_e) {}
                    }
                    return wasDrag ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            return Clutter.EVENT_STOP;
        });
    }

    // ── Gravador de Tela Rápido (MP4 / GIF) via org.gnome.Shell.Screencast ──
    _startRecording(rect) {
        if (this._recording || this._destroyed)
            return;
        const dir = expandHome(this._settings.get_string('smart-print-save-dir') || '~/Vídeos/Gravações');
        try { GLib.mkdir_with_parents(dir, 0o700); } catch (_e) {}
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        const template = GLib.build_filenamev([dir, `Gravacao-${stamp}.webm`]);

        const x = Math.max(0, Math.round(rect.x));
        const y = Math.max(0, Math.round(rect.y));
        const w = Math.max(16, Math.round(rect.w) & ~1);
        const h = Math.max(16, Math.round(rect.h) & ~1);

        const opts = {
            framerate: new GLib.Variant('i', 30),
            'draw-cursor': new GLib.Variant('b', true),
        };
        Gio.DBus.session.call(
            'org.gnome.Shell.Screencast',
            '/org/gnome/Shell/Screencast',
            'org.gnome.Shell.Screencast',
            'ScreencastArea',
            new GLib.Variant('(iiiisa{sv})', [x, y, w, h, template, opts]),
            null,
            Gio.DBusCallFlags.NONE,
            8000,
            null,
            (conn, res) => {
                if (this._destroyed) return;
                try {
                    const ret = conn.call_finish(res);
                    const [ok, filename] = ret.deepUnpack();
                    if (!ok || !filename) {
                        Main.notify('Gravador de tela', 'Não foi possível iniciar a gravação da área.');
                        return;
                    }
                    this._recording = true;
                    this._recFile = filename;
                    this._recStartSec = Math.floor(GLib.get_monotonic_time() / 1_000_000);
                    this._showRecPill(rect);
                } catch (e) {
                    console.error(`[meny] screencast start: ${e.message}`);
                    Main.notify('Gravador de tela', `Erro ao gravar: ${e.message}`);
                }
            }
        );
    }

    _hideRecPill() {
        if (this._recKcSig && this._settings) {
            try { this._settings.disconnect(this._recKcSig); } catch (_e) {}
            this._recKcSig = 0;
        }
        if (this._recTimerId) {
            GLib.source_remove(this._recTimerId);
            this._recTimerId = 0;
        }
        if (this._recBlur) {
            try { this._recBlur.destroy(); } catch (_e) {}
            this._recBlur = null;
        }
        if (this._recPill) {
            try { Main.layoutManager.removeChrome(this._recPill); } catch (_e) {}
            try { this._recPill.destroy(); } catch (_e) {}
            this._recPill = null;
        }
        this._recTimeLbl = null;
        this._recDot = null;
    }

    _showRecPill(rect) {
        this._hideRecPill();
        const pill = new St.BoxLayout({style_class: 'sd-print-rec-pill', reactive: true});
        const dot = new St.Widget({style_class: 'sd-print-rec-dot', y_align: Clutter.ActorAlign.CENTER});
        const timeLbl = new St.Label({text: 'REC 00:00', style_class: 'sd-print-rec-time', y_align: Clutter.ActorAlign.CENTER});
        pill.add_child(dot);
        pill.add_child(timeLbl);

        const mkBtn = (iconName, label, primary, cb) => {
            const inner = new St.BoxLayout({
                style_class: 'sd-galaxy-mini-inner',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            if (iconName)
                inner.add_child(new St.Icon({icon_name: iconName, icon_size: 13, y_align: Clutter.ActorAlign.CENTER}));
            if (label)
                inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: primary ? 'button sd-print-btn sd-print-btn-rec' : 'button sd-print-btn',
                can_focus: true,
                child: inner,
            });
            b.connect('clicked', cb);
            return b;
        };
        pill.add_child(mkBtn('media-playback-stop-symbolic', 'Parar (MP4)', true, () => this._stopRecording('mp4')));
        if (GLib.find_program_in_path('ffmpeg'))
            pill.add_child(mkBtn('video-x-generic-symbolic', 'GIF', false, () => this._stopRecording('gif')));
        const kcInner = new St.BoxLayout({
            style_class: 'sd-galaxy-mini-inner',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        kcInner.add_child(new St.Icon({icon_name: 'input-keyboard-symbolic', icon_size: 13, y_align: Clutter.ActorAlign.CENTER}));
        kcInner.add_child(new St.Label({text: 'Teclas', y_align: Clutter.ActorAlign.CENTER}));
        const kcBtn = new St.Button({
            child: kcInner,
            style_class: this._settings.get_boolean('keycaster-enabled')
                ? 'button sd-print-btn sd-print-btn-primary'
                : 'button sd-print-btn',
            can_focus: true,
        });
        const syncKcBtn = () => {
            const on = this._settings.get_boolean('keycaster-enabled');
            if (on) kcBtn.add_style_class_name('sd-print-btn-primary');
            else kcBtn.remove_style_class_name('sd-print-btn-primary');
        };
        kcBtn.connect('clicked', () => {
            const next = !this._settings.get_boolean('keycaster-enabled');
            this._recEnabledKeycaster = next;
            this._settings.set_boolean('keycaster-enabled', next);
            syncKcBtn();
        });
        this._recKcSig = this._settings.connect('changed::keycaster-enabled', syncKcBtn);
        pill.add_child(kcBtn);

        Main.layoutManager.addTopChrome(pill, {affectsStruts: false, trackFullscreen: false});
        this._recPill = pill;
        this._recTimeLbl = timeLbl;
        this._recDot = dot;

        const mon = this._activeMonitor() ?? Main.layoutManager.primaryMonitor;
        const [, pw] = pill.get_preferred_width(-1);
        const [, ph] = pill.get_preferred_height(-1);
        const w = Math.round(pw);
        const h = Math.round(ph);
        let px = mon ? Math.round(mon.x + (mon.width - w) / 2) : 600;
        let py = mon ? Math.round(mon.y + (Main.panel?.height ?? 32) + 12) : 48;
        // Se a pílula cair dentro da área sendo gravada, tenta colocar abaixo ou acima dela
        if (rect && mon && py + h > rect.y && py < rect.y + rect.h) {
            if (rect.y - h - 14 >= mon.y + 36)
                py = Math.round(rect.y - h - 14);
            else if (rect.y + rect.h + 14 + h <= mon.y + mon.height - 16)
                py = Math.round(rect.y + rect.h + 14);
        }
        pill.set_position(px, py);
        try {
            this._recBlur = new RoundedBlur(pill, 16, {blurRadius: 22, brightness: 0.90});
            this._recBlur.layout(px, py, w, h);
        } catch (_e) {}

        let pulse = true;
        this._recTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            if (!this._recording || this._destroyed) {
                this._recTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const elapsed = Math.max(0, Math.floor(GLib.get_monotonic_time() / 1_000_000) - this._recStartSec);
            const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
            const ss = String(elapsed % 60).padStart(2, '0');
            if (this._recTimeLbl)
                this._recTimeLbl.text = `REC ${mm}:${ss}`;
            pulse = !pulse;
            if (this._recDot)
                this._recDot.opacity = pulse ? 255 : 110;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopRecording(format = 'mp4') {
        if (!this._recording)
            return;
        this._recording = false;
        if (this._recEnabledKeycaster) {
            this._recEnabledKeycaster = false;
            try { this._settings.set_boolean('keycaster-enabled', false); } catch (_e) {}
        }
        const srcPath = this._recFile;
        this._recFile = '';
        this._hideRecPill();

        Gio.DBus.session.call(
            'org.gnome.Shell.Screencast',
            '/org/gnome/Shell/Screencast',
            'org.gnome.Shell.Screencast',
            'StopScreencast',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                try { conn.call_finish(res); } catch (_e) {}
                if (this._destroyed || !srcPath) return;
                // Aguarda 250ms para o encoder fechar o arquivo em disco
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                    if (!this._destroyed)
                        this._finalizeRecording(srcPath, format);
                    return GLib.SOURCE_REMOVE;
                });
            }
        );
    }

    _finalizeRecording(srcPath, format) {
        const hasFfmpeg = !!GLib.find_program_in_path('ffmpeg');
        const finishFile = finalPath => {
            try {
                const uri = Gio.File.new_for_path(finalPath).get_uri();
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, uri);
                global._shelldeck?.dropShelf?.addFiles?.([finalPath]);
            } catch (_e) {}
            Main.notify('Gravação pronta', `${GLib.path_get_basename(finalPath)} (adicionada à Prateleira)`);
        };

        if (!hasFfmpeg || !GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR)) {
            if (GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR))
                finishFile(srcPath);
            return;
        }

        const outPath = srcPath.replace(/\.webm$/i, format === 'gif' ? '.gif' : '.mp4');
        const runFfmpeg = (argv, onFail) => {
            if (this._destroyed) return;
            try {
                const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE);
                this._ffmpegProc = p;
                p.wait_check_async(null, (proc, res) => {
                    if (this._ffmpegProc === proc)
                        this._ffmpegProc = null;
                    try {
                        proc.wait_check_finish(res);
                        if (!this._destroyed && GLib.file_test(outPath, GLib.FileTest.IS_REGULAR)) {
                            try { Gio.File.new_for_path(srcPath).delete(null); } catch (_e) {}
                            finishFile(outPath);
                            return;
                        }
                    } catch (_e) {}
                    try { Gio.File.new_for_path(outPath).delete(null); } catch (_e) {}
                    if (!this._destroyed)
                        onFail();
                });
            } catch (_e) {
                try { Gio.File.new_for_path(outPath).delete(null); } catch (_e2) {}
                onFail();
            }
        };

        const fallbackWebm = () => {
            try { Gio.File.new_for_path(outPath).delete(null); } catch (_e) {}
            if (!this._destroyed && GLib.file_test(srcPath, GLib.FileTest.IS_REGULAR))
                finishFile(srcPath);
        };

        if (format === 'gif') {
            runFfmpeg([
                'ffmpeg', '-y', '-i', srcPath,
                '-vf', 'fps=12,scale=min(iw\\,960):-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3',
                '-loop', '0', outPath,
            ], fallbackWebm);
        } else {
            // No Fedora padrão o ffmpeg usa libopenh264 (e sistemas com RPM Fusion têm libx264)
            runFfmpeg([
                'ffmpeg', '-y', '-i', srcPath,
                '-c:v', 'libopenh264', '-b:v', '4M',
                '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath,
            ], () => runFfmpeg([
                'ffmpeg', '-y', '-i', srcPath,
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
                '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outPath,
            ], fallbackWebm));
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._ffmpegProc) {
            try { this._ffmpegProc.force_exit(); } catch (_e) {}
            this._ffmpegProc = null;
        }
        if (this._recording)
            this._stopRecording('mp4');
        if (this._recEnabledKeycaster) {
            this._recEnabledKeycaster = false;
            try { this._settings.set_boolean('keycaster-enabled', false); } catch (_e) {}
        }
        this._hideRecPill();
        if (this._captureDelayId) { GLib.source_remove(this._captureDelayId); this._captureDelayId = 0; }
        this._unbindKey();
        this.cancel();
        this._hideOcrLoader();
        this._closeOcrCard();
        for (const pin of [...this._pins]) {
            try { Main.layoutManager.removeChrome(pin); } catch (_e) {}
            try { pin.destroy(); } catch (_e) {}
        }
        this._pins.clear();
        try { this._notifSource?.destroy(); } catch (_e) {}
        this._notifSource = null;
        this._settings?.disconnectObject(this);
    }
}
