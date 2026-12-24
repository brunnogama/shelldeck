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
    constructor(settings) {
        this._settings = settings;
        this._destroyed = false;
        this._action = null;
        this._bindingName = null;
        this._accelId = 0;
        this._lastTriggerMs = 0;

        this._overlay = null;
        this._canvas = null;
        this._toolbar = null;
        this._toolbarBlur = null;
        this._hint = null;
        this._grab = null;
        this._capId = 0;
        this._sel = null;     // {x, y, w, h}
        this._dragMode = null; // 'new' | 'move' | 'nw' | 'ne' | 'sw' | 'se'
        this._dragAnchor = null;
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
        this._pinDragCapId = 0;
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

    _unbindKey() {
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
    }

    _bindKey() {
        this._unbindKey();
        if (this._destroyed || !this._settings.get_boolean('smart-print-enabled'))
            return;
        const accel = (this._settings.get_string('smart-print-key') || 'Print').trim();
        if (!accel)
            return;
        try {
            const action = global.display.grab_accelerator(accel, 0);
            if (action === Meta.KeyBindingAction.NONE) {
                console.warn(`[meny] smartPrint: não foi possível capturar "${accel}" (outro atalho já está usando)`);
                return;
            }
            this._action = action;
            this._bindingName = Meta.external_binding_name_for_action(action);
            Main.wm.allowKeybinding(this._bindingName,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
            this._accelId = global.display.connect('accelerator-activated', (_d, act) => {
                if (act === this._action)
                    this.start();
            });
        } catch (e) {
            console.error(`[meny] smartPrint bind: ${e.message}`);
        }
    }

    start() {
        if (this._destroyed || Main.sessionMode.isLocked) return;
        const now = Math.floor(GLib.get_monotonic_time() / 1000);
        if (now - this._lastTriggerMs < 400)
            return;
        this._lastTriggerMs = now;
        if (this._overlay) {
            this.cancel();
            return;
        }
        this._openSelector();
    }

    setLocked(locked) {
        if (locked) {
            this.cancel();
            this._hideOcrLoader();
            this._closeOcrCard();
            for (const pin of this._pins) {
                try { pin.visible = false; } catch (_e) {}
            }
        } else {
            for (const pin of this._pins) {
                try { pin.visible = true; } catch (_e) {}
            }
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

            // Borda luminosa da seleção
            cr.setSourceRGBA(0.42, 0.84, 1.0, 0.95);
            cr.setLineWidth(1.6);
            cr.rectangle(s.x + 0.5, s.y + 0.5, s.w - 1, s.h - 1);
            cr.stroke();

            // 4 alças de canto sutis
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

            // Etiqueta de dimensões
            const dimText = `${Math.round(s.w)} × ${Math.round(s.h)}`;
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
        if (!this._toolbar?.visible) return false;
        const [tx, ty] = this._toolbar.get_transformed_position();
        const [tw, th] = this._toolbar.get_transformed_size();
        return mx >= tx && mx <= tx + tw && my >= ty && my <= ty + th;
    }

    _onEvent(ev) {
        const t = ev.type();
        if (t === Clutter.EventType.KEY_PRESS) {
            const sym = ev.get_key_symbol();
            const ctrl = !!(ev.get_state() & Clutter.ModifierType.CONTROL_MASK);
            if (sym === Clutter.KEY_Escape) {
                this.cancel();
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
            return Clutter.EVENT_STOP;
        }

        if (t === Clutter.EventType.BUTTON_PRESS) {
            const [mx, my] = ev.get_coords();
            if (this._pointInToolbar(mx, my))
                return Clutter.EVENT_PROPAGATE;
            if (ev.get_button() === 3) {
                this.cancel();
                return Clutter.EVENT_STOP;
            }
            if (ev.get_button() !== 1)
                return Clutter.EVENT_STOP;

            this._hideToolbar();
            const hit = this._hitHandle(mx, my);
            if (hit) {
                this._dragMode = hit;
                this._dragAnchor = {mx, my, orig: {...this._sel}};
            } else {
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

    _hideToolbar() {
        if (this._toolbarBlur) {
            try { this._toolbarBlur.destroy(); } catch (_e) {}
            this._toolbarBlur = null;
        }
        if (this._toolbar) {
            try { this._toolbar.destroy(); } catch (_e) {}
            this._toolbar = null;
        }
    }

    _showToolbar() {
        this._hideToolbar();
        if (!this._overlay || !this._sel) return;

        const bar = new St.BoxLayout({style_class: 'sd-print-bar', reactive: true});
        const addBtn = (iconName, label, action, primary = false) => {
            const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner'});
            inner.add_child(new St.Icon({icon_name: iconName, icon_size: 15}));
            if (label)
                inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({
                style_class: primary ? 'button sd-print-btn sd-print-btn-primary' : 'button sd-print-btn',
                can_focus: true,
                child: inner,
            });
            b.connect('clicked', () => this._executeAction(action));
            bar.add_child(b);
        };

        addBtn('edit-copy-symbolic', 'Copiar', 'copy', true);
        addBtn('document-edit-symbolic', 'OCR', 'ocr');
        addBtn('view-pin-symbolic', 'Fixar', 'pin');
        addBtn('starred-symbolic', 'Gemini', 'gemini');
        addBtn('document-save-symbolic', 'Salvar', 'save');
        if (GLib.find_program_in_path('printy'))
            addBtn('applications-graphics-symbolic', 'Anotar', 'printy');
        addBtn('window-close-symbolic', '', 'cancel');

        this._overlay.add_child(bar);
        this._toolbar = bar;

        if (this._barIdleId) { GLib.source_remove(this._barIdleId); this._barIdleId = 0; }
        this._barIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._barIdleId = 0;
            if (this._destroyed || !bar.get_stage() || !this._sel) return GLib.SOURCE_REMOVE;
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
            try {
                this._toolbarBlur = new RoundedBlur(bar, 16, {blurRadius: 24, brightness: 0.90});
                this._toolbarBlur.layout(bx, by, Math.round(bw), Math.round(bh));
            } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
    }

    cancel() {
        if (this._hintIdleId) { GLib.source_remove(this._hintIdleId); this._hintIdleId = 0; }
        if (this._barIdleId) { GLib.source_remove(this._barIdleId); this._barIdleId = 0; }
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
        this._sel = null;
        this._dragMode = null;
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
        const rect = this._sel ? {...this._sel} : null;
        this.cancel();
        if (!rect || rect.w < 4 || rect.h < 4)
            return;

        // Aguarda 1 frame (~45ms) para o overlay desaparecer completamente antes de capturar
        if (this._captureDelayId) { GLib.source_remove(this._captureDelayId); this._captureDelayId = 0; }
        this._captureDelayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
            this._captureDelayId = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._captureRect(rect).then(({gbytes, arr}) => {
                if (this._destroyed || !arr?.length) return;
                if (action === 'copy') {
                    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', gbytes);
                    Main.notify('Captura copiada', `${Math.round(rect.w)}×${Math.round(rect.h)} px na área de transferência.`);
                } else if (action === 'save') {
                    this._savePng(gbytes);
                } else if (action === 'ocr') {
                    this._runOcr(arr, rect);
                } else if (action === 'pin') {
                    this._createPin(gbytes, arr, rect);
                } else if (action === 'gemini') {
                    const gem = global._shelldeck?.gemini;
                    if (gem?.openWithImage)
                        gem.openWithImage(arr, '');
                    else
                        Main.notify('ShellDeck', 'Gemini indisponível no momento.');
                }
            }).catch(e => {
                console.error(`[meny] smartPrint capture: ${e.message}`);
                Main.notify('Captura de tela', `Falha ao capturar área: ${e.message}`);
            });
            return GLib.SOURCE_REMOVE;
        });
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
                    Main.notify('Captura salva e copiada', GLib.path_get_basename(full));
                } catch (e) {
                    Main.notify('Captura de tela', `Erro ao salvar: ${e.message}`);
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
        const maxW = 560, maxH = 420;
        const scale = Math.min(1, maxW / Math.max(1, rect.w), maxH / Math.max(1, rect.h));
        const dw = Math.max(120, Math.round(rect.w * scale));
        const dh = Math.max(80, Math.round(rect.h * scale));

        const pin = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-pin-card',
            reactive: true,
        });
        const hdr = new St.BoxLayout({x_expand: true, style_class: 'sd-pin-hdr'});
        hdr.add_child(new St.Icon({icon_name: 'view-pin-symbolic', icon_size: 13}));
        hdr.add_child(new St.Label({
            text: `${Math.round(rect.w)}×${Math.round(rect.h)} · role p/ opacidade`,
            style_class: 'sd-pin-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const mkBtn = (ic, tip, cb) => {
            const b = new St.Button({
                style_class: 'button sd-dl-act',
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
        hdr.add_child(mkBtn('edit-copy-symbolic', 'Copiar imagem', () => {
            St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', gbytes);
            Main.notify('Captura fixada', 'Imagem copiada!');
        }));
        hdr.add_child(mkBtn('document-edit-symbolic', 'Extrair texto (OCR)', () => this._runOcr(pngArr)));
        hdr.add_child(mkBtn('starred-symbolic', 'Perguntar ao Gemini', () => {
            global._shelldeck?.gemini?.openWithImage?.(pngArr, '');
        }));
        hdr.add_child(mkBtn('window-close-symbolic', 'Fechar', closePin));
        pin.add_child(hdr);

        const pic = new St.Widget({
            width: dw,
            height: dh,
            content: img,
            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
            reactive: false,
        });
        pin.add_child(pic);

        Main.layoutManager.addTopChrome(pin, {affectsStruts: false, trackFullscreen: false});
        pin.set_position(Math.round(rect.x), Math.round(rect.y));
        this._pins.add(pin);

        // Scroll sobre o pin ajusta a transparência (35%..100%)
        pin.connect('scroll-event', (_a, ev) => {
            const dir = ev.get_scroll_direction();
            let d = 0;
            if (dir === Clutter.ScrollDirection.UP) d = 20;
            else if (dir === Clutter.ScrollDirection.DOWN) d = -20;
            else if (dir === Clutter.ScrollDirection.SMOOTH) d = -ev.get_scroll_delta()[1] * 14;
            if (!d) return Clutter.EVENT_PROPAGATE;
            pin.opacity = Math.max(90, Math.min(255, Math.round(pin.opacity + d)));
            return Clutter.EVENT_STOP;
        });

        // Arrastar o pin livremente pela tela
        pin.connect('button-press-event', (_a, ev) => {
            if (ev.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
            let src = ev.get_source();
            while (src && src !== pin) {
                if (src instanceof St.Button) return Clutter.EVENT_PROPAGATE;
                src = src.get_parent();
            }
            const [sx, sy] = ev.get_coords();
            const [ox, oy] = pin.get_position();
            if (this._pinDragCapId) {
                try { global.stage.disconnect(this._pinDragCapId); } catch (_e) {}
                this._pinDragCapId = 0;
            }
            const endDrag = () => {
                if (this._pinDragCapId) {
                    try { global.stage.disconnect(this._pinDragCapId); } catch (_e) {}
                    this._pinDragCapId = 0;
                }
            };
            this._pinDragCapId = global.stage.connect('captured-event', (_s, e2) => {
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
                    pin.set_position(Math.round(ox + (mx - sx)), Math.round(oy + (my - sy)));
                    return Clutter.EVENT_STOP;
                }
                if (tp === Clutter.EventType.BUTTON_RELEASE) {
                    endDrag();
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            return Clutter.EVENT_STOP;
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._captureDelayId) { GLib.source_remove(this._captureDelayId); this._captureDelayId = 0; }
        if (this._pinDragCapId) {
            try { global.stage.disconnect(this._pinDragCapId); } catch (_e) {}
            this._pinDragCapId = 0;
        }
        this._unbindKey();
        this.cancel();
        this._hideOcrLoader();
        this._closeOcrCard();
        for (const pin of [...this._pins]) {
            try { Main.layoutManager.removeChrome(pin); } catch (_e) {}
            try { pin.destroy(); } catch (_e) {}
        }
        this._pins.clear();
        this._settings?.disconnectObject(this);
    }
}
