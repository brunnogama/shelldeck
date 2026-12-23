// Applet Celular e Tablet: espelha e controla dispositivos Android por USB ou Wi-Fi (scrcpy + adb).
import Clutter from 'gi://Clutter';
import Cairo from 'gi://cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {Applet} from './applet.js';
import {batteryPill, levelColor} from './batteryPill.js';
import {MenuCard} from './card.js';
import {makeExpander} from './expander.js';
import {switchRow} from './rows.js';

const VALID_SERIAL = /^[a-zA-Z0-9._:-]{1,128}$/;
const VALID_ADDR = /^[a-zA-Z0-9._-]+:\d{2,5}$/;
const VALID_CODE = /^\d{6}$/;
const normName = s => `${s ?? ''}`.toLowerCase().replace(/-\d+$/, '').replace(/[^a-z0-9]/g, '');

function fmtEta(secs) {
    if (!Number.isFinite(secs) || secs <= 0)
        return '';
    if (secs < 60)
        return `~${Math.max(1, Math.round(secs))} s`;
    const m = Math.floor(secs / 60);
    const s = Math.round(secs % 60);
    return s ? `~${m} min ${s} s` : `~${m} min`;
}

function fmtSize(b) {
    if (b >= 1048576)
        return `${(b / 1048576).toFixed(1)} MB`;
    if (b >= 1024)
        return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
}

function run(argv, {timeoutMs = 0, onProc = null} = {}) {
    return new Promise((resolve, reject) => {
        let timer = 0;
        try {
            const p = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            onProc?.(p);
            if (timeoutMs > 0) {
                timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                    timer = 0;
                    try { p.force_exit(); } catch (_e) { /* já saiu */ }
                    reject(new Error('Tempo esgotado na transferência'));
                    return GLib.SOURCE_REMOVE;
                });
            }
            p.communicate_utf8_async(null, null, (proc, res) => {
                if (timer) {
                    GLib.source_remove(timer);
                    timer = 0;
                }
                try {
                    const [, out, err] = proc.communicate_utf8_finish(res);
                    resolve({ok: proc.get_successful(), out: out ?? '', err: err ?? ''});
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            if (timer)
                GLib.source_remove(timer);
            reject(e);
        }
    });
}

function findRustDesk() {
    const bin = GLib.find_program_in_path('rustdesk');
    if (bin)
        return [bin];
    const flatpak = GLib.find_program_in_path('flatpak');
    if (flatpak) {
        const home = GLib.get_home_dir();
        for (const p of ['/var/lib/flatpak/app/com.rustdesk.RustDesk',
            `${home}/.local/share/flatpak/app/com.rustdesk.RustDesk`]) {
            if (GLib.file_test(p, GLib.FileTest.IS_DIR))
                return [flatpak, 'run', 'com.rustdesk.RustDesk'];
        }
    }
    return null;
}

function parseAdbDevices(out) {
    const list = [];
    for (const line of out.split('\n').slice(1)) {
        const t = line.trim();
        if (!t)
            continue;
        const parts = t.split(/\s+/);
        const serial = parts[0];
        const state = parts[1];
        if (!serial || !VALID_SERIAL.test(serial) || !state)
            continue;
        const modelMatch = t.match(/\bmodel:(\S+)/);
        const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : serial;
        const wifi = serial.includes(':') || serial.includes('_adb-tls-connect');
        list.push({serial, state, model, wifi, battery: null});
    }
    return list;
}

export const CelularApplet = GObject.registerClass(
class CelularApplet extends Applet {
    _init(ctx) {
        super._init('celular', 'Celular e tablet');
        this._settings = ctx.settings;
        this._destroyed = false;
        this._busy = false;
        this._devices = [];
        this._tailscalePeers = [];
        this._mirrors = new Map(); // serial -> Gio.Subprocess

        this._icon = new St.Icon({
            icon_name: 'phone-symbolic',
            style_class: 'system-status-icon',
            reactive: false,
        });
        this._dot = new St.Widget({
            style_class: 'painel-mail-badge painel-mail-badge-dot',
            width: 8, height: 8,
            reactive: false,
            x_expand: true, y_expand: true,
            x_align: Clutter.ActorAlign.END, y_align: Clutter.ActorAlign.START,
            visible: false,
        });
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), reactive: false});
        stack.add_child(this._icon);
        stack.add_child(this._dot);
        this._iconBox.add_child(stack);

        this._card = this.addWidget(new MenuCard({
            iconName: 'phone-symbolic',
            title: 'Celular e tablet',
            detail: 'Nenhum dispositivo',
            withRefresh: true,
        }));
        this._card.connect('refresh-clicked', () => this.refresh());
        this._cfgBtn = this._card.addAction('emblem-system-symbolic', 'Configurações e conexão manual', () => this._toggleSettings());
        this.menu.box.add_style_class_name('meny-celular-menu');

        this._body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-list',
        });
        this.addWidget(this._body);

        // painel de configurações/conexão manual (oculto por padrão, abre pelo botão ⚙ no cabeçalho)
        this._settingsBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'meny-clip-controls',
            visible: false,
        });

        // conectar por IP (Wi-Fi / hotspot / Tailscale)
        const connRow = new St.BoxLayout({x_expand: true, style_class: 'meny-todo-add'});
        this._ipEntry = new St.Entry({
            style_class: 'meny-quick-entry',
            can_focus: true,
            x_expand: true,
            hint_text: 'IP:porta (Wi-Fi / hotspot / Tailscale)',
        });
        this._ipEntry.clutter_text.connect('activate', () => this._connectWifi());
        const connBtn = new St.Button({
            style_class: 'icon-button flat',
            can_focus: true,
            accessible_name: 'Conectar por IP',
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({icon_name: 'network-wireless-symbolic', icon_size: 16}),
        });
        connBtn.connect('clicked', () => this._connectWifi());
        connRow.add_child(this._ipEntry);
        connRow.add_child(connBtn);
        this._settingsBox.add_child(connRow);

        // parear Android 11+ sem cabo (Depuração sem fio -> Parear com código)
        this._pairExp = makeExpander('Parear sem cabo (Android 11+)', 'changes-prevent-symbolic');
        this._settingsBox.add_child(this._pairExp.actor);
        const pairBox = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'meny-clip-controls'});
        this._pairAddr = new St.Entry({style_class: 'meny-quick-entry', can_focus: true, x_expand: true, hint_text: 'IP:porta de pareamento'});
        const pairRow = new St.BoxLayout({x_expand: true, style_class: 'meny-todo-add'});
        this._pairCode = new St.Entry({style_class: 'meny-quick-entry', can_focus: true, x_expand: true, hint_text: 'Código (6 dígitos)'});
        this._pairCode.clutter_text.connect('activate', () => this._pairWifi());
        const pairBtn = new St.Button({label: 'Parear', style_class: 'button casa-pill', can_focus: true});
        pairBtn.connect('clicked', () => this._pairWifi());
        pairRow.add_child(this._pairCode);
        pairRow.add_child(pairBtn);
        pairBox.add_child(this._pairAddr);
        pairBox.add_child(pairRow);
        this._pairExp.content.add_child(pairBox);

        // opções do espelhamento (recolhidas)
        this._opts = makeExpander('Opções do espelhamento', 'emblem-system-symbolic');
        this._settingsBox.add_child(this._opts.actor);
        this._buildOptions();

        // restaurar dispositivos ocultos (só aparece se houver algum oculto)
        this._restoreBtn = new St.Button({
            label: 'Restaurar dispositivos ocultos',
            style_class: 'button casa-pill',
            can_focus: true,
            x_expand: true,
            visible: false,
        });
        this._restoreBtn.connect('clicked', () => {
            this._settings.set_strv('celular-hidden', []);
            this._render();
        });
        this._settingsBox.add_child(this._restoreBtn);

        this.addWidget(this._settingsBox);

        this._startId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 4, () => {
            this._startId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
        this._setupFileDrop();
    }

    // ---------------- arrastar e soltar arquivo no ícone do telefone ----------------
    _setupFileDrop() {
        const dnd = global.backend?.get_dnd?.();
        if (!dnd)
            return;
        this._dnd = dnd;
        this._dndOver = false;
        this._dndFiles = null;
        this._dndPendingDrop = false;

        dnd.connectObject(
            'dnd-enter', () => {
                this._dndOver = false;
                this._dndFiles = null;
                this._dndPendingDrop = false;
            },
            'dnd-position-change', (_d, x, y) => this._onDndMove(x, y),
            'dnd-leave', () => this._onDndLeave(),
            this);
    }

    _pointOverMe(x, y) {
        if (!this.mapped || !this.visible)
            return false;
        const [ax, ay] = this.get_transformed_position();
        const [aw, ah] = this.get_transformed_size();
        const pad = 10;
        return x >= ax - pad && x <= ax + aw + pad && y >= ay - pad && y <= ay + ah + pad;
    }

    _onDndMove(x, y) {
        const over = this._pointOverMe(x, y);
        if (over === this._dndOver)
            return;
        if (over) {
            const sel = global.display.get_selection();
            const mimes = sel?.get_mimetypes(Meta.SelectionType.SELECTION_DND) ?? [];
            const mime = ['text/uri-list', 'x-special/gnome-copied-files', 'text/plain;charset=utf-8', 'text/plain']
                .find(m => mimes.includes(m));
            if (!mime)
                return;
            this._dndOver = true;
            this.add_style_class_name('meny-drop-hover');
            this._icon.set_pivot_point(0.5, 0.5);
            this._icon.ease({scale_x: 1.25, scale_y: 1.25, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            this._showDropHint();
            this._readDndUris(sel, mime);
        } else {
            this._clearDndHover();
        }
    }

    _clearDndHover() {
        this._dndOver = false;
        this.remove_style_class_name('meny-drop-hover');
        this._icon.remove_all_transitions();
        this._icon.ease({scale_x: 1, scale_y: 1, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._hideDropHint();
    }

    _showDropHint() {
        if (this._dropHint || this._toast)
            return;
        const hint = new St.BoxLayout({
            style_class: 'popup-menu-content quick-settings painel-menu meny-drop-hint',
            reactive: false,
        });
        hint.add_child(new St.Icon({icon_name: 'document-send-symbolic', icon_size: 16, style: 'color: #64d2ff;'}));
        hint.add_child(new St.Label({text: 'Solte para enviar ao celular', style_class: 'agenda-title', y_align: Clutter.ActorAlign.CENTER}));
        Main.layoutManager.addTopChrome(hint, {affectsStruts: false, trackFullscreen: false});
        this._dropHint = hint;
        const [bx] = this.get_transformed_position();
        const [, py] = Main.panel.get_transformed_position();
        const mon = Main.layoutManager.primaryMonitor;
        const w = Math.max(210, hint.width);
        const x = Math.max(mon.x + 8, Math.min(bx + this.width / 2 - w / 2, mon.x + mon.width - w - 8));
        hint.set_position(Math.round(x), Math.round(py + Main.panel.height + 6));
        hint.set({opacity: 0, translation_y: -6});
        hint.ease({opacity: 255, translation_y: 0, duration: 140, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
    }

    _hideDropHint() {
        const h = this._dropHint;
        if (!h)
            return;
        this._dropHint = null;
        h.destroy();
    }

    _readDndUris(sel, mime) {
        if (this._dndFiles || this._dndFetching)
            return;
        this._dndFetching = true;
        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            // assinatura Mutter: transfer_async(selection_type, mimetype, size, output, cancellable, callback)
            sel.transfer_async(Meta.SelectionType.SELECTION_DND, mime, 65536, stream, null, (s, res) => {
                this._dndFetching = false;
                try {
                    s.transfer_finish(res);
                    stream.close(null);
                    const bytes = stream.steal_as_bytes();
                    const text = new TextDecoder().decode(bytes.toArray());
                    const paths = text.split(/\r?\n/)
                        .map(l => l.trim())
                        .filter(l => l && !l.startsWith('#') && l !== 'copy' && l !== 'cut')
                        .map(u => {
                            try {
                                return u.startsWith('file://') ? Gio.File.new_for_uri(u).get_path() : u;
                            } catch (_e) {
                                return null;
                            }
                        })
                        .filter(p => p && GLib.file_test(p, GLib.FileTest.EXISTS));
                    this._dndFiles = paths;
                    if (this._dndPendingDrop && !this._destroyed) {
                        this._dndPendingDrop = false;
                        if (paths.length)
                            this._sendFiles(paths);
                    }
                } catch (e) {
                    console.error(`[meny] celular dnd finish: ${e.message}`);
                    this._dndFiles = [];
                }
            });
        } catch (e) {
            this._dndFetching = false;
            console.error(`[meny] celular dnd transfer: ${e.message}`);
            this._dndFiles = [];
        }
    }

    /** Abre/fecha o mesmo menu do Celular ancorado a outro botão (ex.: ícone na Dock). */
    toggleAt(anchorActor, arrowSide = St.Side.BOTTOM) {
        if (!this.menu)
            return;
        if (this.menu.isOpen && this._dockMenuAnchor === anchorActor) {
            this.menu.close(true);
            return;
        }
        this._dockMenuAnchor = anchorActor;
        this.menu.sourceActor = anchorActor;
        if (this.menu._boxPointer)
            this.menu._boxPointer._userArrowSide = arrowSide;
        this.menu._arrowSide = arrowSide;
        this.menu.open(true);
    }

    /** Permite disparar envio com a animação HarmonyOS ancorada a outro ícone (ex.: Dock). */
    sendFilesFrom(paths, anchorActor = null) {
        this._toastAnchor = anchorActor;
        this._sendFiles(paths);
    }

    _onDndLeave() {
        if (!this._dndOver)
            return;
        this._clearDndHover();
        this._toastAnchor = null;
        if (this._dndFiles?.length) {
            const files = this._dndFiles;
            this._dndFiles = null;
            this._sendFiles(files);
        } else if (this._dndFetching) {
            this._dndPendingDrop = true;
        }
    }

    // ---------------- animação estilo Huawei HarmonyOS (aurora + ondas concêntricas + cartão flutuante) ----------------
    _showToast(title, detail, mode = 'sending') {
        this._hideDropHint();
        if (this._toastHideId) {
            GLib.source_remove(this._toastHideId);
            this._toastHideId = 0;
        }
        this._toastMode = mode;
        if (!this._toast) {
            const root = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                reactive: false,
                width: 340,
                height: 158,
            });
            this._fxPhase = 0;
            this._fxBurst = 0;
            this._fxCanvas = new St.DrawingArea({
                width: 340,
                height: 158,
                reactive: false,
            });
            this._fxCanvas.connect('repaint', area => this._drawAurora(area));
            root.add_child(this._fxCanvas);

            const card = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'popup-menu-content quick-settings painel-menu meny-transfer-toast',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                reactive: true,
            });
            const row = new St.BoxLayout({style_class: 'meny-clip-inner'});
            // anel circular de progresso em torno do ícone no cartão
            const iconStack = new St.Widget({
                layout_manager: new Clutter.BinLayout(),
                width: 38, height: 38,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._toastRing = new St.DrawingArea({width: 38, height: 38, reactive: false});
            this._toastRing.connect('repaint', area => this._drawRing(area, 3.0));
            this._toastTargetIcon = new St.Icon({
                icon_name: 'document-send-symbolic',
                icon_size: 18,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._toastTargetIcon.set_pivot_point(0.5, 0.5);
            iconStack.add_child(this._toastRing);
            iconStack.add_child(this._toastTargetIcon);

            const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-info'});
            this._toastTitle = new St.Label({text: '', style_class: 'agenda-title'});
            this._toastDetail = new St.Label({text: '', style_class: 'agenda-when'});
            col.add_child(this._toastTitle);
            col.add_child(this._toastDetail);
            row.add_child(iconStack);
            row.add_child(col);
            this._toastCancelBtn = new St.Button({
                style_class: 'icon-button flat painel-mail-action',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: 'Cancelar transferência',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
            });
            this._toastCancelBtn.connect('clicked', () => this._cancelTransfer());
            row.add_child(this._toastCancelBtn);
            card.add_child(row);

            // barra de progresso linear com gradiente (Cairo) na base do cartão
            this._toastProgressBar = new St.DrawingArea({
                x_expand: true,
                height: 5,
                style_class: 'meny-transfer-bar-canvas',
                reactive: false,
            });
            this._toastProgressBar.connect('repaint', area => this._drawProgressBar(area));
            card.add_child(this._toastProgressBar);
            card.set({margin_top: 18});
            root.add_child(card);
            this._toastCard = card;

            Main.layoutManager.addTopChrome(root, {affectsStruts: false, trackFullscreen: false});
            this._toast = root;
            root.set({opacity: 0, translation_y: -14, scale_x: 0.92, scale_y: 0.92});
            root.set_pivot_point(0.5, 0);
            this._positionToast();
            root.ease({
                opacity: 255, translation_y: 0, scale_x: 1, scale_y: 1,
                duration: 240, mode: Clutter.AnimationMode.EASE_OUT_BACK,
            });
        }

        this._toastTitle.text = title;
        this._toastDetail.text = detail;
        this._toastTargetIcon.remove_all_transitions();
        this._icon.remove_all_transitions();

        if (mode === 'sending') {
            this._toastCancelBtn.visible = true;
            this._icon.icon_name = 'phone-symbolic';
            this._icon.translation_y = 0;
            this._toastTargetIcon.icon_name = 'document-send-symbolic';
            this._toastTargetIcon.style = 'color: #38e8ff;';
            this._toastTargetIcon.ease({
                scale_x: 1.1, scale_y: 1.1, duration: 520,
                mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
                repeatCount: -1, autoReverse: true,
            });
            this._startFxLoop();
        } else if (mode === 'ok') {
            this._toastCancelBtn.visible = false;
            this._transferProgress = 1;
            this._icon.icon_name = 'phone-symbolic';
            this._icon.translation_y = 0;
            this._fxBurst = 1.0;
            this._toastTargetIcon.icon_name = 'emblem-ok-symbolic';
            this._toastTargetIcon.style = 'color: #30d158;';
            this._toastTargetIcon.set({scale_x: 0.4, scale_y: 0.4});
            this._toastTargetIcon.ease({
                scale_x: 1.2, scale_y: 1.2, duration: 220, mode: Clutter.AnimationMode.EASE_OUT_BACK,
                onComplete: () => this._toastTargetIcon?.ease({scale_x: 1, scale_y: 1, duration: 140}),
            });
            this._startFxLoop();
            this._scheduleHideToast(2600);
        } else {
            this._toastCancelBtn.visible = false;
            this._icon.icon_name = 'phone-symbolic';
            this._icon.translation_y = 0;
            this._fxBurst = 1.0;
            this._toastTargetIcon.icon_name = 'dialog-error-symbolic';
            this._toastTargetIcon.style = 'color: #ff453a;';
            this._toastTargetIcon.set({scale_x: 1, scale_y: 1});
            this._startFxLoop();
            this._scheduleHideToast(4000);
        }
        this._positionToast();
    }

    _setTransferProgress(frac, detailText = null) {
        this._transferProgress = Math.max(0, Math.min(1, frac));
        if (detailText && this._toastDetail)
            this._toastDetail.text = detailText;
        this._toastRing?.queue_repaint();
        this._toastProgressBar?.queue_repaint();
    }

    _drawRing(area, lineWidth) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const cx = w / 2;
        const cy = h / 2;
        const r = Math.min(cx, cy) - lineWidth - 0.5;
        const mode = this._toastMode;
        const p = this._transferProgress ?? -1;

        // trilha de fundo
        cr.setSourceRGBA(1, 1, 1, 0.14);
        cr.setLineWidth(lineWidth);
        cr.arc(cx, cy, r, 0, Math.PI * 2);
        cr.stroke();

        // arco de progresso
        if (mode === 'ok')
            cr.setSourceRGBA(0.19, 0.82, 0.35, 0.95);
        else if (mode === 'error')
            cr.setSourceRGBA(1.0, 0.27, 0.23, 0.95);
        else
            cr.setSourceRGBA(0.22, 0.91, 1.0, 0.95);

        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(lineWidth);
        if (p >= 0 && mode !== 'error') {
            const start = -Math.PI / 2;
            const end = start + Math.max(0.06, p) * Math.PI * 2;
            cr.arc(cx, cy, r, start, end);
            cr.stroke();
        } else if (mode === 'sending') {
            // arco girando suavemente enquanto conecta
            const start = (this._fxPhase * 5.2) % (Math.PI * 2);
            cr.arc(cx, cy, r, start, start + Math.PI * 0.85);
            cr.stroke();
        }
        cr.$dispose();
    }

    _drawProgressBar(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = h / 2;
        const mode = this._toastMode;
        const p = this._transferProgress ?? -1;

        const roundRect = (x, rw) => {
            if (rw <= 0)
                return;
            const rr = Math.min(r, rw / 2);
            cr.newSubPath();
            cr.arc(x + rw - rr, r, rr, -Math.PI / 2, Math.PI / 2);
            cr.arc(x + rr, r, rr, Math.PI / 2, (3 * Math.PI) / 2);
            cr.closePath();
        };

        // trilha
        cr.setSourceRGBA(1, 1, 1, 0.14);
        roundRect(0, w);
        cr.fill();

        const grad = new Cairo.LinearGradient(0, 0, w, 0);
        if (mode === 'ok') {
            grad.addColorStopRGBA(0, 0.19, 0.82, 0.35, 1);
            grad.addColorStopRGBA(1, 0.22, 0.91, 1.0, 1);
        } else if (mode === 'error') {
            grad.addColorStopRGBA(0, 1.0, 0.27, 0.23, 1);
            grad.addColorStopRGBA(1, 1.0, 0.45, 0.2, 1);
        } else {
            grad.addColorStopRGBA(0, 0.22, 0.91, 1.0, 1);
            grad.addColorStopRGBA(1, 0.58, 0.35, 1.0, 1);
        }
        cr.setSource(grad);

        if (p >= 0) {
            roundRect(0, Math.max(h, w * p));
            cr.fill();
        } else {
            const barW = Math.max(48, w * 0.32);
            const pos = (0.5 - 0.5 * Math.cos(this._fxPhase * 4.0)) * (w - barW);
            roundRect(pos, barW);
            cr.fill();
        }
        cr.$dispose();
    }

    _startFxLoop() {
        if (this._fxTimer)
            return;
        this._fxTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (!this._toast || this._destroyed) {
                this._fxTimer = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._fxPhase = (this._fxPhase + 0.022) % 1000;
            if (this._fxBurst > 0)
                this._fxBurst = Math.max(0, this._fxBurst - 0.028);
            this._fxCanvas?.queue_repaint();
            if ((this._transferProgress ?? -1) < 0) {
                this._toastRing?.queue_repaint();
                this._toastProgressBar?.queue_repaint();
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopFxLoop() {
        if (this._fxTimer) {
            GLib.source_remove(this._fxTimer);
            this._fxTimer = 0;
        }
    }

    _drawAurora(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const fromBottom = Boolean(this._toastAnchor);
        const cx = w / 2;
        const cy = fromBottom ? h - 6 : 6; // emana direto do ícone (barra superior ou dock)
        const arcA = fromBottom ? Math.PI : 0;
        const arcB = fromBottom ? Math.PI * 2 : Math.PI;
        const mode = this._toastMode;

        // cores estilo HarmonyOS: ciano elétrico → azul → violeta (ou verde no sucesso / vermelho no erro)
        let c1, c2;
        if (mode === 'ok') {
            c1 = [0.19, 0.82, 0.35];
            c2 = [0.22, 0.91, 1.0];
        } else if (mode === 'error') {
            c1 = [1.0, 0.27, 0.23];
            c2 = [1.0, 0.45, 0.2];
        } else {
            c1 = [0.22, 0.91, 1.0];
            c2 = [0.58, 0.35, 1.0];
        }

        // 1) halo de aurora radial saindo da borda superior
        const breath = 0.78 + 0.22 * Math.sin(this._fxPhase * 4.5);
        const haloR = Math.min(w * 0.48, h * 0.95) * (0.92 + 0.08 * breath);
        const grad = new Cairo.RadialGradient(cx, cy, 4, cx, cy, haloR);
        grad.addColorStopRGBA(0, c1[0], c1[1], c1[2], 0.55 * breath);
        grad.addColorStopRGBA(0.45, c2[0], c2[1], c2[2], 0.24 * breath);
        grad.addColorStopRGBA(1, c2[0], c2[1], c2[2], 0);
        cr.setSource(grad);
        cr.rectangle(0, 0, w, h);
        cr.fill();

        // 2) ondas concêntricas luminosas expandindo a partir do ícone
        const rings = mode === 'sending' ? 3 : 2;
        for (let i = 0; i < rings; i++) {
            const p = mode === 'sending'
                ? ((this._fxPhase * 0.9 + i / rings) % 1)
                : Math.min(1, (1 - this._fxBurst) + i * 0.28);
            const r = 14 + p * (w * 0.44);
            const alpha = Math.pow(1 - p, 1.6) * (mode === 'sending' ? 0.65 : 0.75 * this._fxBurst);
            if (alpha <= 0.01)
                continue;
            const mix = p;
            cr.setSourceRGBA(
                c1[0] * (1 - mix) + c2[0] * mix,
                c1[1] * (1 - mix) + c2[1] * mix,
                c1[2] * (1 - mix) + c2[2] * mix,
                alpha
            );
            cr.setLineWidth(2.4 - p * 1.4);
            cr.arc(cx, cy, r, arcA, arcB);
            cr.stroke();
        }

        // 3) brilho focal na borda do ícone (efeito "portal" do HarmonyOS)
        const beam = new Cairo.RadialGradient(cx, cy, 1, cx, cy, 46);
        beam.addColorStopRGBA(0, 1, 1, 1, 0.7 * breath);
        beam.addColorStopRGBA(0.4, c1[0], c1[1], c1[2], 0.45 * breath);
        beam.addColorStopRGBA(1, c1[0], c1[1], c1[2], 0);
        cr.setSource(beam);
        cr.arc(cx, cy, 46, arcA, arcB);
        cr.fill();

        cr.$dispose();
    }

    _positionToast() {
        if (!this._toast)
            return;
        const mon = Main.layoutManager.primaryMonitor;
        const w = this._toast.width || 340;
        const h = this._toast.height || 158;
        const anchor = this._toastAnchor?.get_stage?.() ? this._toastAnchor : null;
        if (anchor) {
            const [ax, ay] = anchor.get_transformed_position();
            const [aw] = anchor.get_transformed_size();
            const x = Math.max(mon.x + 8, Math.min(ax + aw / 2 - w / 2, mon.x + mon.width - w - 8));
            const y = Math.max(mon.y + Main.panel.height + 6, ay - h - 6);
            this._toast.set_position(Math.round(x), Math.round(y));
            return;
        }
        if (!this.mapped)
            return;
        const [bx] = this.get_transformed_position();
        const [, py] = Main.panel.get_transformed_position();
        const x = Math.max(mon.x + 8, Math.min(bx + this.width / 2 - w / 2, mon.x + mon.width - w - 8));
        const y = py + Main.panel.height;
        this._toast.set_position(Math.round(x), Math.round(y));
    }

    _scheduleHideToast(ms) {
        if (this._toastHideId)
            GLib.source_remove(this._toastHideId);
        this._toastHideId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._toastHideId = 0;
            this._destroyToast(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _destroyToast(animate = false) {
        this._stopFxLoop();
        this._transferProgress = -1;
        if (this._toastHideId) {
            GLib.source_remove(this._toastHideId);
            this._toastHideId = 0;
        }
        const t = this._toast;
        if (!t)
            return;
        this._toast = null;
        if (animate) {
            t.ease({
                opacity: 0, translation_y: -12, scale_x: 0.94, scale_y: 0.94, duration: 200,
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onComplete: () => t.destroy(),
            });
        } else {
            t.destroy();
        }
    }

    _cancelTransfer() {
        this._transferCancelled = true;
        if (this._transferProc) {
            try { this._transferProc.force_exit(); } catch (_e) { /* já saiu */ }
            this._transferProc = null;
        }
        this._icon.remove_all_transitions();
        this._icon.icon_name = 'phone-symbolic';
        this._icon.translation_y = 0;
        this._destroyToast(true);
    }

    // ---------------- envio inteligente: ADB (USB) → Taildrop (Tailscale) → GSConnect ----------------
    async _sendFiles(paths) {
        if (!paths.length || this._destroyed)
            return;
        this._cancelTransfer();
        this._transferCancelled = false;
        this._transferProgress = -1;

        let totalBytes = 0;
        const sizes = [];
        for (const p of paths) {
            let sz = 0;
            try {
                sz = Gio.File.new_for_path(p).query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
            } catch (_e) { /* ignora */ }
            sizes.push(sz);
            totalBytes += sz;
        }
        const sizeStr = totalBytes > 0 ? ` (${fmtSize(totalBytes)})` : '';
        const label = paths.length === 1
            ? `${GLib.path_get_basename(paths[0])}${sizeStr}`
            : `${paths.length} arquivos${sizeStr}`;

        this._showToast(`Enviando ${label}…`, 'Procurando dispositivo…', 'sending');

        // 1) ADB conectado (USB ou Wi-Fi)
        const adb = GLib.find_program_in_path('adb');
        if (adb) {
            try {
                const r = await run([adb, 'devices', '-l']);
                const ready = parseAdbDevices(r.out).filter(d => d.state === 'device');
                if (ready.length) {
                    const dev = ready[0];
                    const t0 = GLib.get_monotonic_time() / 1e6;
                    let donePrev = 0;
                    this._showToast(`Enviando ${label}…`, `${dev.model} · via ${dev.wifi ? 'Wi-Fi' : 'USB'}`, 'sending');
                    for (let i = 0; i < paths.length; i++) {
                        if (this._transferCancelled)
                            return;
                        const pr = await this._adbPushWithProgress(adb, dev.serial, paths[i], frac => {
                            const sent = donePrev + sizes[i] * frac;
                            const overall = totalBytes > 0 ? sent / totalBytes : (i + frac) / paths.length;
                            const dt = Math.max(0.2, GLib.get_monotonic_time() / 1e6 - t0);
                            const rate = sent / dt;
                            const eta = rate > 0 && totalBytes > sent ? fmtEta((totalBytes - sent) / rate) : '';
                            const pct = Math.round(overall * 100);
                            this._setTransferProgress(overall, `${pct}% · ${fmtSize(rate)}/s${eta ? ` · ${eta}` : ''}`);
                        });
                        donePrev += sizes[i];
                        if (!pr.ok)
                            throw new Error(pr.err.trim() || 'Falha no adb push');
                    }
                    if (!this._destroyed && !this._transferCancelled)
                        this._showToast('Transferência concluída', `${label} → ${dev.model} (Downloads)`, 'ok');
                    return;
                }
            } catch (e) {
                this._transferProc = null;
                if (!this._destroyed && !this._transferCancelled)
                    this._showToast('Falha ao enviar (ADB)', e.message, 'error');
                return;
            }
        }

        // 2) Tailscale Taildrop com streaming real (progresso byte a byte + velocidade + ETA!)
        const ts = GLib.find_program_in_path('tailscale');
        if (ts) {
            const hidden = new Set(this._settings.get_strv('celular-hidden'));
            const peers = (await this._fetchTailscaleAndroids()).filter(p => p.online && !hidden.has(p.ip));
            if (peers.length) {
                const target = peers[0];
                const t0 = GLib.get_monotonic_time() / 1e6;
                let donePrev = 0;
                this._showToast(`Enviando ${label}…`, `${target.name} · via Tailscale`, 'sending');
                try {
                    for (let i = 0; i < paths.length; i++) {
                        if (this._transferCancelled)
                            return;
                        const r = await this._taildropStreamFile(ts, paths[i], sizes[i], target.ip, sentFile => {
                            const sent = donePrev + sentFile;
                            const overall = totalBytes > 0 ? sent / totalBytes : 0;
                            const dt = Math.max(0.2, GLib.get_monotonic_time() / 1e6 - t0);
                            const rate = sent / dt;
                            const eta = rate > 0 && totalBytes > sent ? fmtEta((totalBytes - sent) / rate) : '';
                            const pct = Math.min(99, Math.round(overall * 100));
                            this._setTransferProgress(overall, `${pct}% · ${fmtSize(rate)}/s${eta ? ` · ${eta}` : ''}`);
                        });
                        donePrev += sizes[i];
                        if (this._transferCancelled)
                            return;
                        if (!r.ok) {
                            const err = (r.err || r.out).trim().split('\n')[0];
                            if (/Access denied/i.test(err)) {
                                if (!this._destroyed)
                                    this._showToast('Permissão do Taildrop necessária', 'Rode 1x: sudo tailscale set --operator=$USER', 'error');
                                return;
                            }
                            if (!this._destroyed)
                                this._showToast('Taildrop indisponível', err || 'Ative o Taildrop no painel do Tailscale', 'error');
                            return;
                        }
                    }
                    if (!this._destroyed)
                        this._showToast('Transferência concluída', `${label} → ${target.name} (Taildrop)`, 'ok');
                    return;
                } catch (e) {
                    this._transferProc = null;
                    if (!this._destroyed && !this._transferCancelled)
                        this._showToast('Erro no Tailscale', e.message, 'error');
                    return;
                }
            }
        }

        // 3) GSConnect / KDE Connect (LAN)
        try {
            const sent = await this._sendViaGsConnect(paths, label);
            if (sent)
                return;
        } catch (_e) { /* segue para erro */ }

        if (!this._destroyed)
            this._showToast('Nenhum celular encontrado', 'Conecte por USB, Tailscale ou KDE Connect', 'error');
    }

    // lê o byte offset real do arquivo aberto pelo processo via /proc/<pid>/fdinfo (progresso real mesmo sem TTY)
    _readProcFilePos(pid, targetPath) {
        if (!pid)
            return -1;
        try {
            const fdDir = Gio.File.new_for_path(`/proc/${pid}/fd`);
            const en = fdDir.enumerate_children('standard::name,standard::symlink-target', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            let fd = null;
            while ((info = en.next_file(null))) {
                if (info.get_symlink_target() === targetPath) {
                    fd = info.get_name();
                    break;
                }
            }
            en.close(null);
            if (!fd)
                return -1;
            const [ok, bytes] = GLib.file_get_contents(`/proc/${pid}/fdinfo/${fd}`);
            if (!ok)
                return -1;
            const m = new TextDecoder().decode(bytes).match(/^pos:\s*(\d+)/m);
            return m ? Number(m[1]) : -1;
        } catch (_e) {
            return -1;
        }
    }

    // envia arquivo via `tailscale file cp --verbose` medindo progresso real via /proc/<pid>/fdinfo
    _taildropStreamFile(tsBin, path, totalSize, targetIp, onBytes) {
        return new Promise((resolve, reject) => {
            let proc;
            try {
                proc = Gio.Subprocess.new(
                    [tsBin, 'file', 'cp', '--verbose', path, `${targetIp}:`],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            } catch (e) {
                reject(e);
                return;
            }
            this._transferProc = proc;
            const pid = proc.get_identifier();
            const dec = new TextDecoder();
            let errText = '';
            let notReplying = false;
            let lastPos = 0;

            const pump = stream => stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (s, r) => {
                try {
                    const b = s.read_bytes_finish(r);
                    if (!b || b.get_size() === 0)
                        return;
                    const txt = dec.decode(b.toArray());
                    errText += txt;
                    if (/is not replying/i.test(txt))
                        notReplying = true;
                    pump(stream);
                } catch (_e) { /* fim */ }
            });
            pump(proc.get_stdout_pipe());
            pump(proc.get_stderr_pipe());

            // acompanha o progresso real a cada 300 ms via /proc/<pid>/fdinfo
            let pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                if (this._transferCancelled || this._destroyed) {
                    pollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                const pos = this._readProcFilePos(pid, path);
                if (pos > lastPos) {
                    lastPos = pos;
                    onBytes(Math.min(totalSize || pos, pos));
                }
                return GLib.SOURCE_CONTINUE;
            });

            // só aborta se o Tailscale avisou explicitamente "is not replying" E não houve nenhum progresso
            let stallTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
                stallTimer = 0;
                if (notReplying && lastPos === 0 && !this._transferCancelled) {
                    try { proc.force_exit(); } catch (_e) { /* já saiu */ }
                    resolve({
                        ok: false,
                        out: '',
                        err: 'Celular não respondeu ao Taildrop (abra o app Tailscale no celular)',
                    });
                }
                return GLib.SOURCE_REMOVE;
            });

            proc.wait_check_async(null, (p, res) => {
                if (pollId) {
                    GLib.source_remove(pollId);
                    pollId = 0;
                }
                if (stallTimer) {
                    GLib.source_remove(stallTimer);
                    stallTimer = 0;
                }
                this._transferProc = null;
                try {
                    p.wait_check_finish(res);
                    onBytes(totalSize);
                    resolve({ok: true, out: '', err: errText});
                } catch (_e) {
                    resolve({ok: false, out: '', err: errText || 'Transferência interrompida'});
                }
            });
        });
    }

    _adbPushWithProgress(adbBin, serial, path, onFrac) {
        return new Promise((resolve, reject) => {
            let proc;
            try {
                proc = Gio.Subprocess.new(
                    [adbBin, '-s', serial, 'push', path, '/sdcard/Download/'],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            } catch (e) {
                reject(e);
                return;
            }
            this._transferProc = proc;
            const dec = new TextDecoder();
            let errText = '';
            const pump = (stream, isErr) => stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (s, r) => {
                try {
                    const b = s.read_bytes_finish(r);
                    if (!b || b.get_size() === 0)
                        return;
                    const txt = dec.decode(b.toArray());
                    if (isErr)
                        errText += txt;
                    const matches = [...txt.matchAll(/\[\s*(\d+)%\]/g)];
                    if (matches.length)
                        onFrac(Math.min(1, Number(matches.at(-1)[1]) / 100));
                    pump(stream, isErr);
                } catch (_e) { /* fim */ }
            });
            pump(proc.get_stdout_pipe(), false);
            pump(proc.get_stderr_pipe(), true);
            proc.wait_check_async(null, (p, res) => {
                this._transferProc = null;
                try {
                    p.wait_check_finish(res);
                    onFrac(1);
                    resolve({ok: true, err: errText});
                } catch (_e) {
                    resolve({ok: false, err: errText || 'Falha no adb push'});
                }
            });
        });
    }

    _sendViaGsConnect(paths, label) {
        return new Promise(resolve => {
            Gio.DBus.session.call(
                'org.gnome.Shell.Extensions.GSConnect',
                '/org/gnome/Shell/Extensions/GSConnect',
                'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects',
                null, new GLib.VariantType('(a{oa{sa{sv}}})'), Gio.DBusCallFlags.NONE, 2000, null,
                (conn, res) => {
                    try {
                        const [objs] = conn.call_finish(res).deepUnpack();
                        for (const [path, ifaces] of Object.entries(objs)) {
                            const dev = ifaces['org.gnome.Shell.Extensions.GSConnect.Device'];
                            if (!dev || !dev.Connected?.deepUnpack() || !dev.Paired?.deepUnpack())
                                continue;
                            const name = dev.Name?.deepUnpack() ?? 'Celular';
                            for (const p of paths) {
                                const uri = Gio.File.new_for_path(p).get_uri();
                                Gio.DBus.session.call(
                                    'org.gnome.Shell.Extensions.GSConnect', path, 'org.gtk.Actions', 'Activate',
                                    new GLib.Variant('(sava{sv})', ['shareFile', [new GLib.Variant('(sb)', [uri, false])], {}]),
                                    null, Gio.DBusCallFlags.NONE, 3000, null, null);
                            }
                            if (!this._destroyed)
                                this._showToast('Enviado pelo KDE Connect', `${label} → ${name}`, 'ok');
                            resolve(true);
                            return;
                        }
                    } catch (_e) { /* sem GSConnect */ }
                    resolve(false);
                });
        });
    }

    _buildOptions() {
        const s = this._settings;
        const defs = [
            ['celular-screen-off', 'Apagar tela do celular', 'Economiza bateria enquanto espelha'],
            ['celular-stay-awake', 'Manter acordado', 'Evita bloquear enquanto conectado'],
            ['celular-always-on-top', 'Sempre no topo', 'Mantém a janela do celular visível'],
            ['celular-audio', 'Transmitir áudio', 'Reproduz o som do celular no PC'],
        ];
        for (const [key, title, detail] of defs) {
            const row = switchRow(title, on => {
                s.set_boolean(key, on);
                row.set(on);
            }, detail);
            row.set(s.get_boolean(key));
            this._opts.content.add_child(row.actor);
        }
    }

    _toggleSettings() {
        const show = !this._settingsBox.visible;
        this._settingsBox.visible = show;
        if (show)
            this._cfgBtn.add_style_class_name('casa-pill-on');
        else
            this._cfgBtn.remove_style_class_name('casa-pill-on');
    }

    onOpen() {
        this._settingsBox.visible = false;
        this._cfgBtn.remove_style_class_name('casa-pill-on');
        this._opts.setOpen(false);
        this._pairExp.setOpen(false);
        if (this._busy)
            this._pendingRefresh = true;
        else
            this.refresh();
        if (!this._openPollId) {
            this._openPollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 2, () => {
                if (!this.menu.isOpen || this._destroyed) {
                    this._openPollId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this.refresh();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    _onOpenChanged(isOpen) {
        super._onOpenChanged(isOpen);
        if (!isOpen) {
            if (this._openPollId) {
                GLib.source_remove(this._openPollId);
                this._openPollId = 0;
            }
            if (this._dockMenuAnchor) {
                this._dockMenuAnchor = null;
                this.menu.sourceActor = this;
                if (this.menu._boxPointer)
                    this.menu._boxPointer._userArrowSide = St.Side.TOP;
                this.menu._arrowSide = St.Side.TOP;
            }
        }
    }

    async refresh() {
        if (this._busy || this._destroyed)
            return;
        this._busy = true;
        this._adb = GLib.find_program_in_path('adb');
        this._scrcpy = GLib.find_program_in_path('scrcpy');
        this._rustdesk = findRustDesk();

        try {
            // consulta ADB e Tailscale em paralelo (assim o daemon do ADB nunca atrasa o Tailscale)
            const adbPromise = this._adb
                ? run([this._adb, 'devices', '-l'], {timeoutMs: 6000}).then(r => parseAdbDevices(r.out)).catch(() => [])
                : Promise.resolve([]);
            const tsPromise = this._fetchTailscaleAndroids();

            const [devs, peers] = await Promise.all([adbPromise, tsPromise]);
            if (this._destroyed)
                return;

            // consulta bateria apenas quando o menu está aberto
            if (this.menu.isOpen && this._adb) {
                await Promise.all(devs.filter(d => d.state === 'device').map(async d => {
                    try {
                        const br = await run([this._adb, '-s', d.serial, 'shell', 'dumpsys', 'battery'], {timeoutMs: 3000});
                        const m = br.out.match(/level:\s*(\d+)/i);
                        if (m)
                            d.battery = Math.min(100, Math.max(0, Number(m[1])));
                    } catch (_e) { /* ignora */ }
                }));
            }
            if (this._destroyed)
                return;
            this._devices = devs;
            this._tailscalePeers = peers;
            this._render();
        } catch (e) {
            console.error(`[meny] celular: ${e.message}`);
        } finally {
            this._busy = false;
            if (this._pendingRefresh && !this._destroyed) {
                this._pendingRefresh = false;
                this.refresh();
            }
        }
    }

    async _fetchTailscaleAndroids() {
        const ts = GLib.find_program_in_path('tailscale');
        if (!ts)
            return [];
        try {
            const r = await run([ts, 'status', '--json']);
            if (!r.ok || !r.out.trim())
                return [];
            const data = JSON.parse(r.out);
            const peers = Object.values(data.Peer ?? {});
            return peers
                .filter(p => `${p.OS ?? ''}`.toLowerCase() === 'android')
                .map(p => ({
                    name: p.HostName || `${p.DNSName ?? ''}`.split('.')[0] || 'Android',
                    ip: (p.TailscaleIPs ?? []).find(x => /^\d+\.\d+\.\d+\.\d+$/.test(x)) ?? null,
                    online: !!p.Online,
                }))
                .filter(p => p.ip)
                .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
        } catch (_e) {
            return [];
        }
    }

    _render() {
        const ready = this._devices.filter(d => d.state === 'device');
        const hidden = new Set(this._settings.get_strv('celular-hidden'));
        const tsOnline = this._tailscalePeers.filter(p => p.online && !hidden.has(p.ip));
        const activeMirrors = this._mirrors.size;
        this._dot.visible = ready.length > 0 || activeMirrors > 0 || tsOnline.length > 0;

        if (!this._adb && !tsOnline.length) {
            this._card.setDetail('adb não instalado');
        } else if (activeMirrors) {
            this._card.setDetail(`Espelhando ${activeMirrors} dispositivo${activeMirrors > 1 ? 's' : ''}`);
        } else if (ready.length) {
            this._card.setDetail(`${ready.length} conectado${ready.length > 1 ? 's' : ''}`);
        } else if (tsOnline.length) {
            this._card.setDetail(`${tsOnline.length} online no Tailscale`);
        } else if (this._devices.length) {
            this._card.setDetail('Aguardando autorização no celular');
        } else {
            this._card.setDetail('Nenhum dispositivo');
        }

        this._body.destroy_all_children();

        if (!this._adb || !this._scrcpy) {
            const missing = [!this._adb && 'android-tools (adb)', !this._scrcpy && 'scrcpy'].filter(Boolean).join(' e ');
            const hint = new St.Label({
                text: `Para espelhar a tela, instale ${missing}:\nsudo dnf copr enable zeno/scrcpy\nsudo dnf install android-tools scrcpy`,
                style_class: 'agenda-row casa-empty',
            });
            hint.clutter_text.line_wrap = true;
            this._body.add_child(hint);
        }

        this._restoreBtn.visible = hidden.size > 0;
        if (hidden.size > 0)
            this._restoreBtn.label = `Restaurar dispositivos ocultos (${hidden.size})`;

        const connectedIps = new Set(this._devices.map(d => d.serial.split(':')[0]));
        const connectedNames = new Set(this._devices.map(d => normName(d.model)).filter(Boolean));
        const tsPeers = this._tailscalePeers.filter(p =>
            !connectedIps.has(p.ip) && !connectedNames.has(normName(p.name)) && !hidden.has(p.ip));

        if (!this._devices.length && !tsPeers.length) {
            const l = new St.Label({
                text: 'Conecte por USB ou toque em ⚙ para conectar por IP.',
                style_class: 'agenda-empty',
            });
            l.clutter_text.line_wrap = true;
            this._body.add_child(l);
            return;
        }

        for (const d of this._devices)
            this._body.add_child(this._deviceCard(d));

        if (tsPeers.length) {
            this._body.add_child(new St.Label({text: 'Tailscale', style_class: 'agenda-day'}));
            for (const p of tsPeers)
                this._body.add_child(this._tailscaleRow(p));
        }
    }

    _tailscaleRow(p) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'agenda-row'});
        row.add_child(new St.Icon({
            icon_name: 'phone-symbolic',
            icon_size: 18,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: p.online ? 255 : 130,
        }));
        const col = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-info'});
        col.add_child(new St.Label({text: p.name, style_class: 'agenda-title'}));
        col.add_child(new St.Label({
            text: `${p.online ? 'online' : 'offline'} · ${p.ip}`,
            style_class: p.online ? 'vpndns-ok' : 'agenda-when',
        }));
        row.add_child(col);
        if (this._rustdesk) {
            const rd = new St.Button({
                label: 'Espelhar',
                style_class: 'button casa-pill casa-pill-on',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            rd.connect('clicked', () => this._openRustDesk(p.ip));
            row.add_child(rd);
        } else {
            const btn = new St.Button({
                label: 'Conectar',
                style_class: 'button casa-pill',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            btn.connect('clicked', () => this._connectAddr(`${p.ip}:5555`));
            row.add_child(btn);
        }
        const rem = new St.Button({
            style_class: 'icon-button flat painel-mail-action',
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: `Remover ${p.name}`,
            child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
        });
        rem.connect('clicked', () => this._hidePeer(p.ip));
        row.add_child(rem);
        return row;
    }

    _openRustDesk(ip) {
        if (!this._rustdesk || !/^\d+\.\d+\.\d+\.\d+$/.test(ip))
            return;
        this.menu.close(false);
        this._watchRustDeskWindow(ip);
        try {
            Gio.Subprocess.new([...this._rustdesk, '--connect', ip], Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notify('Celular e tablet', `Não foi possível abrir o RustDesk: ${e.message}`);
        }
    }

    // redimensiona a janela do RustDesk para proporção vertical de celular (e aplica "Sempre no topo" se ligado)
    _watchRustDeskWindow(ip) {
        this._clearRdWatch();
        const owner = {};
        this._rdOwner = owner;
        const fit = win => {
            try {
                if (win.is_maximized?.() || win.maximized_horizontally || win.maximized_vertically || win.get_maximized?.()) {
                    if (win.unmaximize.length === 0)
                        win.unmaximize();
                    else
                        win.unmaximize(Meta.MaximizeFlags.BOTH);
                }
                const mon = Main.layoutManager.primaryIndex;
                const wa = Main.layoutManager.getWorkAreaForMonitor(mon);
                const h = Math.min(880, Math.round(wa.height * 0.88));
                const w = Math.max(360, Math.round(h * 0.48));
                const x = wa.x + wa.width - w - 32;
                const y = wa.y + Math.round((wa.height - h) / 2);
                win.move_resize_frame(true, x, y, w, h);
                if (this._settings.get_boolean('celular-always-on-top'))
                    win.make_above();
            } catch (_e) { /* janela fechou */ }
        };
        const isRd = w => /rustdesk/i.test(w.get_wm_class() ?? '') ||
            /rustdesk/i.test(w.get_gtk_application_id() ?? '') ||
            (w.get_title() ?? '').includes(ip);

        global.display.connectObject('window-created', (_d, win) => {
            if (!isRd(win))
                return;
            // espera a janela mapear e o Flutter/GTK aplicar o tamanho inicial
            const t1 = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
                this._rdTimers?.delete(t1);
                if (!this._destroyed)
                    fit(win);
                return GLib.SOURCE_REMOVE;
            });
            const t2 = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1400, () => {
                this._rdTimers?.delete(t2);
                if (!this._destroyed)
                    fit(win);
                return GLib.SOURCE_REMOVE;
            });
            (this._rdTimers ??= new Set()).add(t1);
            this._rdTimers.add(t2);
        }, owner);

        this._rdWatchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 12, () => {
            this._rdWatchId = 0;
            this._clearRdWatch();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearRdWatch() {
        if (this._rdOwner) {
            global.display.disconnectObject(this._rdOwner);
            this._rdOwner = null;
        }
        if (this._rdWatchId) {
            GLib.source_remove(this._rdWatchId);
            this._rdWatchId = 0;
        }
        for (const id of this._rdTimers ?? [])
            GLib.source_remove(id);
        this._rdTimers?.clear();
    }

    _hidePeer(ip) {
        const set = new Set(this._settings.get_strv('celular-hidden'));
        set.add(ip);
        this._settings.set_strv('celular-hidden', [...set]);
        this._render();
    }

    async _disconnectDevice(d) {
        this._stopMirror(d.serial);
        if (this._adb && d.wifi && VALID_SERIAL.test(d.serial)) {
            try {
                await run([this._adb, 'disconnect', d.serial]);
            } catch (_e) { /* ignora */ }
        }
        this.refresh();
    }

    _deviceCard(d) {
        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'agenda-row meny-bat-box',
        });

        // cabeçalho do dispositivo
        const head = new St.BoxLayout({x_expand: true, style_class: 'meny-clip-inner'});
        head.add_child(new St.Icon({
            icon_name: 'phone-symbolic',
            icon_size: 20,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const info = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'agenda-info'});
        info.add_child(new St.Label({text: d.model, style_class: 'agenda-title'}));
        const sub = d.state !== 'device'
            ? (d.state === 'unauthorized' ? 'Aceite a depuração USB na tela do aparelho' : d.state)
            : (d.wifi ? 'Wi-Fi' : 'USB');
        info.add_child(new St.Label({text: sub, style_class: 'agenda-when'}));
        head.add_child(info);

        if (d.battery !== null) {
            const bat = new St.BoxLayout({style_class: 'meny-battery', y_align: Clutter.ActorAlign.CENTER});
            bat.add_child(batteryPill(d.battery));
            const [r, g, b] = levelColor(d.battery);
            bat.add_child(new St.Label({
                text: `${d.battery}%`,
                style_class: 'casa-name',
                style: `color: rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)});`,
            }));
            head.add_child(bat);
        }
        if (d.wifi) {
            const disc = new St.Button({
                style_class: 'icon-button flat painel-mail-action',
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
                accessible_name: `Remover ${d.model}`,
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
            });
            disc.connect('clicked', () => this._disconnectDevice(d));
            head.add_child(disc);
        }
        card.add_child(head);

        if (d.state !== 'device')
            return card;

        // ações principais: Espelhar + Ativar Wi-Fi (se USB)
        const actions = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        const running = this._mirrors.has(d.serial);
        const mirrorBtn = new St.Button({
            label: running ? 'Parar espelhamento' : 'Espelhar tela',
            style_class: `button casa-pill${running ? ' meny-btn-danger' : ' casa-pill-on'}`,
            can_focus: true,
            x_expand: true,
        });
        mirrorBtn.connect('clicked', () => (running ? this._stopMirror(d.serial) : this._startMirror(d)));
        actions.add_child(mirrorBtn);

        if (!d.wifi) {
            const wifiBtn = new St.Button({
                label: 'Wi-Fi',
                style_class: 'button casa-pill',
                can_focus: true,
            });
            wifiBtn.connect('clicked', () => this._enableWifi(d));
            actions.add_child(wifiBtn);
        }
        card.add_child(actions);

        // controles rápidos (ADB keyevents)
        const keys = new St.BoxLayout({x_expand: true, style_class: 'meny-profiles'});
        const kbtn = (icon, name, keycode) => {
            const b = new St.Button({
                style_class: 'button casa-pill',
                can_focus: true,
                x_expand: true,
                accessible_name: name,
                child: new St.Icon({icon_name: icon, icon_size: 14}),
            });
            b.connect('clicked', () => this._sendKey(d.serial, keycode));
            return b;
        };
        keys.add_child(kbtn('go-previous-symbolic', 'Voltar', 'KEYCODE_BACK'));
        keys.add_child(kbtn('go-home-symbolic', 'Início', 'KEYCODE_HOME'));
        keys.add_child(kbtn('view-grid-symbolic', 'Recentes', 'KEYCODE_APP_SWITCH'));
        keys.add_child(kbtn('audio-volume-low-symbolic', 'Volume -', 'KEYCODE_VOLUME_DOWN'));
        keys.add_child(kbtn('audio-volume-high-symbolic', 'Volume +', 'KEYCODE_VOLUME_UP'));
        keys.add_child(kbtn('system-shutdown-symbolic', 'Ligar/desligar tela', 'KEYCODE_POWER'));
        card.add_child(keys);

        return card;
    }

    _startMirror(d) {
        if (!this._scrcpy) {
            Main.notify('Celular e tablet', 'Instale o scrcpy para espelhar a tela (sudo dnf copr enable zeno/scrcpy && sudo dnf install scrcpy).');
            return;
        }
        if (!VALID_SERIAL.test(d.serial))
            return;
        this.menu.close(false);
        const argv = [this._scrcpy, '-s', d.serial, '--window-title', d.model];
        if (this._settings.get_boolean('celular-screen-off'))
            argv.push('--turn-screen-off');
        if (this._settings.get_boolean('celular-stay-awake'))
            argv.push('--stay-awake');
        if (this._settings.get_boolean('celular-always-on-top'))
            argv.push('--always-on-top');
        if (!this._settings.get_boolean('celular-audio'))
            argv.push('--no-audio');
        try {
            // força X11/XWayland no SDL3 para o Mutter desenhar a barra de título escura nativa (evita barra branca do libdecor-cairo)
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDERR_PIPE});
            launcher.setenv('SDL_VIDEO_DRIVER', 'x11', true);
            launcher.setenv('SDL_VIDEODRIVER', 'x11', true);
            const proc = launcher.spawnv(argv);
            this._mirrors.set(d.serial, proc);
            this._render();
            proc.wait_check_async(null, (p, res) => {
                try {
                    p.wait_check_finish(res);
                } catch (_e) { /* fechado ou erro */ }
                if (this._mirrors.get(d.serial) === proc)
                    this._mirrors.delete(d.serial);
                if (!this._destroyed)
                    this._render();
            });
        } catch (e) {
            Main.notify('Celular e tablet', `Não foi possível abrir o scrcpy: ${e.message}`);
        }
    }

    _stopMirror(serial) {
        const proc = this._mirrors.get(serial);
        this._mirrors.delete(serial);
        if (proc) {
            try {
                proc.force_exit();
            } catch (_e) { /* já encerrado */ }
        }
        this._render();
    }

    async _sendKey(serial, keycode) {
        if (!this._adb || !VALID_SERIAL.test(serial) || !/^KEYCODE_[A-Z0-9_]+$/.test(keycode))
            return;
        try {
            await run([this._adb, '-s', serial, 'shell', 'input', 'keyevent', keycode]);
        } catch (e) {
            console.error(`[meny] adb key: ${e.message}`);
        }
    }

    async _enableWifi(d) {
        if (!this._adb || !VALID_SERIAL.test(d.serial))
            return;
        this._card.setDetail('Ativando Wi-Fi…');
        const wasMirroring = this._mirrors.has(d.serial);
        try {
            // coleta candidatos de IP: Tailscale online primeiro (não muda ao tirar o cabo!), depois Wi-Fi/hotspot
            const candidates = new Set();
            const tsOnline = await this._fetchTailscaleAndroids();
            const dNorm = normName(d.model);
            for (const p of tsOnline.filter(x => x.online && normName(x.name) === dNorm))
                candidates.add(p.ip);
            for (const p of tsOnline.filter(x => x.online))
                candidates.add(p.ip);
            try {
                const gw = await run(['ip', 'route', 'show', 'default']);
                const gm = gw.out.match(/default\s+via\s+(\d+\.\d+\.\d+\.\d+)/);
                if (gm)
                    candidates.add(gm[1]);
            } catch (_e) { /* sem ip local */ }
            try {
                const addrRes = await run([this._adb, '-s', d.serial, 'shell', 'ip', '-4', 'addr', 'show']);
                for (const m of addrRes.out.matchAll(/inet\s+(\d+\.\d+\.\d+\.\d+)\/\d+[^\n]*(wlan|ap|swlan|tailscale|tun)\S*/gi)) {
                    if (!m[1].startsWith('127.'))
                        candidates.add(m[1]);
                }
            } catch (_e) { /* ignora */ }
            try {
                const ipRes = await run([this._adb, '-s', d.serial, 'shell', 'ip', 'route']);
                const m = ipRes.out.match(/src\s+(\d+\.\d+\.\d+\.\d+)/);
                if (m && !m[1].startsWith('127.'))
                    candidates.add(m[1]);
            } catch (_e) { /* ignora */ }

            await run([this._adb, '-s', d.serial, 'tcpip', '5555']);
            // aguarda o adbd reiniciar na porta 5555 antes de conectar
            await new Promise(res => {
                this._wifiWaitId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1600, () => {
                    this._wifiWaitId = 0;
                    res();
                    return GLib.SOURCE_REMOVE;
                });
            });
            if (this._destroyed)
                return;

            let connectedAddr = null;
            for (const ip of candidates) {
                const addr = `${ip}:5555`;
                const cr = await run([this._adb, 'connect', addr]);
                if (/connected to/i.test(cr.out)) {
                    connectedAddr = addr;
                    break;
                }
            }
            if (connectedAddr) {
                Main.notify('Celular via Wi-Fi', `${d.model} conectado em ${connectedAddr}. Já pode desconectar o cabo USB.`);
                if (wasMirroring) {
                    this._stopMirror(d.serial);
                    this._startMirror({...d, serial: connectedAddr, wifi: true});
                }
            } else {
                Main.notify('Celular via Wi-Fi', 'Porta 5555 aberta no aparelho; digite IP:5555 abaixo para conectar.');
            }
        } catch (e) {
            Main.notify('Celular via Wi-Fi', `Falha ao ativar Wi-Fi: ${e.message}`);
        }
        this.refresh();
    }

    async _pairWifi() {
        const addr = this._pairAddr.text.trim();
        const code = this._pairCode.text.trim();
        if (!this._adb || !VALID_ADDR.test(addr) || !VALID_CODE.test(code)) {
            this._card.setDetail('Informe IP:porta e código de 6 dígitos');
            return;
        }
        this._card.setDetail(`Pareando com ${addr}…`);
        try {
            const r = await run([this._adb, 'pair', addr, code]);
            const msg = (r.out || r.err).trim().split('\n')[0] || 'Pareamento concluído';
            Main.notify('Celular e tablet', msg);
            if (r.ok) {
                this._pairAddr.text = '';
                this._pairCode.text = '';
                this._pairExp.setOpen(false);
            }
        } catch (e) {
            Main.notify('Celular e tablet', `Erro ao parear: ${e.message}`);
        }
        this.refresh();
    }

    async _connectWifi() {
        const addr = this._ipEntry.text.trim();
        if (!this._adb || !VALID_ADDR.test(addr)) {
            this._card.setDetail('Use o formato IP:PORTA (ex.: 192.168.1.50:5555)');
            return;
        }
        const ok = await this._connectAddr(addr);
        if (ok)
            this._ipEntry.text = '';
    }

    async _connectAddr(addr) {
        if (!this._adb || !VALID_ADDR.test(addr))
            return false;
        this._card.setDetail(`Conectando a ${addr}…`);
        try {
            const r = await run([this._adb, 'connect', addr]);
            const raw = (r.out || r.err).trim().split('\n')[0] || '';
            const ok = /connected to/i.test(r.out);
            if (ok) {
                Main.notify('Celular e tablet', `Conectado a ${addr}`);
            } else if (/Connection refused/i.test(raw)) {
                const hint = 'Porta 5555 fechada: plugue o cabo USB por 2 s e clique em Wi-Fi para liberar.';
                this._card.setDetail('Porta 5555 fechada no aparelho');
                Main.notify('Celular e tablet', hint);
            } else {
                Main.notify('Celular e tablet', raw || 'Não foi possível conectar');
            }
            if (ok)
                this.refresh();
            return ok;
        } catch (e) {
            Main.notify('Celular e tablet', `Erro: ${e.message}`);
            return false;
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._transferProc) {
            try { this._transferProc.force_exit(); } catch (_e) { /* já saiu */ }
            this._transferProc = null;
        }
        this._dnd?.disconnectObject(this);
        this._dnd = null;
        this._hideDropHint();
        this._destroyToast(false);
        this._clearRdWatch();
        if (this._startId)
            GLib.source_remove(this._startId);
        if (this._wifiWaitId)
            GLib.source_remove(this._wifiWaitId);
        if (this._openPollId)
            GLib.source_remove(this._openPollId);
        this._startId = this._wifiWaitId = this._openPollId = 0;
        for (const proc of this._mirrors.values()) {
            try { proc.force_exit(); } catch (_e) { /* já saiu */ }
        }
        this._mirrors.clear();
        super.destroy();
    }
});
