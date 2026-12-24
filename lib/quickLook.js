// Quick Look / Preview Instantâneo de Arquivos (Downloads, Projetos e Prateleira):
// Passe o mouse (550ms) ou aperte Espaço sobre qualquer arquivo para abrir uma prévia
// flutuante em vidro (Imagem, PDF sob demanda com prlimit, Código 8KB assíncrono, Áudio ou Pasta).
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {RoundedBlur} from './blur.js';
import {thumbContentAsync} from './imageUtil.js';

const IMG_EXT = /\.(png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i;
const PDF_EXT = /\.pdf$/i;
const AUDIO_EXT = /\.(mp3|ogg|oga|opus|flac|wav|m4a|aac)$/i;
const CODE_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|py|json|md|sh|bash|zsh|css|scss|html?|xml|ya?ml|toml|rs|go|c|h|cpp|hpp|java|kt|sql|txt|log|conf|ini|csv|env|gitignore|dockerfile)$/i;

const MAX_CODE_BYTES = 8192;

function fmtSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function highlightCodeMarkup(raw) {
    const clean = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g, '');
    const lines = clean.replace(/\r\n?/g, '\n').split('\n').slice(0, 28);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        // Fatia por codepoints para não quebrar pares substitutos UTF-16
        const chars = [...lines[i]];
        const line = chars.length > 110 ? chars.slice(0, 110).join('') : lines[i];
        const num = `<span foreground="#6c7486">${String(i + 1).padStart(2, ' ')}</span>  `;
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('--')) {
            out.push(`${num}<span foreground="#7c879c">${GLib.markup_escape_text(line, -1)}</span>`);
            continue;
        }
        let esc = GLib.markup_escape_text(line, -1);
        // Strings entre aspas duplas ou simples (já escapadas por markup_escape_text)
        esc = esc.replace(/(&quot;[^&]*?&quot;|&#x27;[^&]*?&#x27;|&apos;[^&]*?&apos;)/g,
            '<span foreground="#98e6a3">$1</span>');
        // Palavras-chave (somente fora de tags Pango já abertas)
        esc = esc.replace(/(<[^>]+>)|(\b(?:import|export|from|const|let|var|function|return|async|await|class|extends|new|if|else|for|while|switch|case|try|catch|finally|throw|def|elif|with|as|True|False|None|null|true|false|SELECT|FROM|WHERE|CREATE|TABLE)\b)/g,
            (_m, tag, kw) => (tag ? tag : `<span foreground="#64d2ff" weight="bold">${kw}</span>`));
        out.push(num + esc);
    }
    return out.join('\n');
}

function readHeadBytesAsync(file, maxBytes, cancellable) {
    return new Promise((resolve, reject) => {
        file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
            } catch (e) {
                reject(e);
                return;
            }
            stream.read_bytes_async(maxBytes, GLib.PRIORITY_DEFAULT, cancellable, (st, r2) => {
                try {
                    const gbytes = st.read_bytes_finish(r2);
                    try { st.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    resolve(gbytes ? gbytes.toArray() : new Uint8Array(0));
                } catch (e) {
                    try { st.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                    reject(e);
                }
            });
        });
    });
}

class QuickLookManager {
    constructor() {
        this._card = null;
        this._blur = null;
        this._curPath = null;
        this._curAnchor = null;
        this._hoverActor = null;
        this._hoverPath = null;
        this._hoverTimer = 0;
        this._closeTimer = 0;
        this._cardHovered = false;
        this._gen = 0;
        this._cancellable = null;
        this._audioProc = null;
        this._pdfProc = null;
        this._pdfOutPng = null;
        this._pdfTimerId = 0;
        this._pdfCleanIds = new Set();
        this._pendingPdfRender = null;
        this._stageCapId = 0;
    }

    _ensureStageListener() {
        if (this._stageCapId) return;
        this._stageCapId = global.stage.connect('captured-event', (_s, ev) => {
            if (Main.sessionMode.isLocked)
                return Clutter.EVENT_PROPAGATE;
            const t = ev.type();
            if (t === Clutter.EventType.KEY_PRESS) {
                const sym = ev.get_key_symbol();
                if (sym === Clutter.KEY_Escape && this._card) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
                if (sym === Clutter.KEY_space && this._hoverPath &&
                    this._hoverActor?.get_stage?.() && this._hoverActor.hover) {
                    if (this._card && this._curPath === this._hoverPath) {
                        // Se já está aberto em um PDF em modo passivo, Espaço renderiza o PDF em vez de fechar
                        if (this._pendingPdfRender) {
                            const fn = this._pendingPdfRender;
                            this._pendingPdfRender = null;
                            fn();
                        } else {
                            this.close();
                        }
                    } else {
                        this.open(this._hoverPath, this._hoverActor, true);
                    }
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _clearTimers() {
        if (this._hoverTimer) { GLib.source_remove(this._hoverTimer); this._hoverTimer = 0; }
        if (this._closeTimer) { GLib.source_remove(this._closeTimer); this._closeTimer = 0; }
        if (this._pdfTimerId) { GLib.source_remove(this._pdfTimerId); this._pdfTimerId = 0; }
    }

    _stopAudio() {
        if (this._audioProc) {
            try { this._audioProc.force_exit(); } catch (_e) {}
            this._audioProc = null;
        }
    }

    _stopPdf() {
        if (this._pdfTimerId) {
            GLib.source_remove(this._pdfTimerId);
            this._pdfTimerId = 0;
        }
        const proc = this._pdfProc;
        const outPng = this._pdfOutPng;
        this._pdfProc = null;
        this._pdfOutPng = null;
        if (proc) {
            try { proc.force_exit(); } catch (_e) {}
        }
        if (outPng) {
            try { Gio.File.new_for_path(outPng).delete(null); } catch (_e) {}
            // Limpeza extra após 200ms caso o processo encerrado tenha escrito no disco ao morrer
            const cid = GLib.timeout_add(GLib.PRIORITY_LOW, 200, () => {
                this._pdfCleanIds.delete(cid);
                try { Gio.File.new_for_path(outPng).delete(null); } catch (_e) {}
                return GLib.SOURCE_REMOVE;
            });
            this._pdfCleanIds.add(cid);
        }
    }

    _renderPdfPageAsync(pdfPath, cancellable) {
        return new Promise((resolve, reject) => {
            if (!GLib.find_program_in_path('pdftoppm')) {
                reject(new Error('pdftoppm indisponível'));
                return;
            }
            this._stopPdf();
            const rtDir = GLib.get_user_runtime_dir() || GLib.get_tmp_dir();
            const prefix = GLib.build_filenamev([rtDir, `shelldeck-ql-${Date.now()}-${Math.floor(Math.random() * 1e5)}`]);
            const outPng = `${prefix}.png`;
            const baseCmd = ['pdftoppm', '-png', '-singlefile', '-f', '1', '-l', '1', '-scale-to', '440', pdfPath, prefix];
            const argv = GLib.find_program_in_path('prlimit')
                ? ['prlimit', '--as=536870912', '--cpu=5', '--', ...baseCmd]
                : baseCmd;
            try {
                const p = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE);
                this._pdfProc = p;
                this._pdfOutPng = outPng;
                this._pdfTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 6000, () => {
                    this._pdfTimerId = 0;
                    if (this._pdfProc === p)
                        this._stopPdf();
                    reject(new Error('timeout'));
                    return GLib.SOURCE_REMOVE;
                });
                p.wait_check_async(cancellable, (proc, res) => {
                    if (this._pdfTimerId) {
                        GLib.source_remove(this._pdfTimerId);
                        this._pdfTimerId = 0;
                    }
                    const isCurrent = this._pdfProc === proc;
                    if (isCurrent) {
                        this._pdfProc = null;
                        this._pdfOutPng = null;
                    }
                    try {
                        proc.wait_check_finish(res);
                        if (!cancellable?.is_cancelled() && GLib.file_test(outPng, GLib.FileTest.IS_REGULAR)) {
                            resolve(outPng);
                            return;
                        }
                        try { Gio.File.new_for_path(outPng).delete(null); } catch (_e) {}
                        reject(new Error('PDF cancelado ou vazio'));
                    } catch (e) {
                        try { proc.force_exit(); } catch (_e2) {}
                        try { Gio.File.new_for_path(outPng).delete(null); } catch (_e2) {}
                        reject(e);
                    }
                });
            } catch (e) {
                this._stopPdf();
                reject(e);
            }
        });
    }

    attach(actor, filePath) {
        if (!actor || !filePath) return;
        this._ensureStageListener();
        actor.connect('enter-event', () => {
            if (Main.sessionMode.isLocked) return Clutter.EVENT_PROPAGATE;
            this._hoverActor = actor;
            this._hoverPath = filePath;
            if (this._closeTimer) { GLib.source_remove(this._closeTimer); this._closeTimer = 0; }
            if (this._hoverTimer) { GLib.source_remove(this._hoverTimer); this._hoverTimer = 0; }
            const delay = this._card ? 160 : 550;
            this._hoverTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._hoverTimer = 0;
                if (this._hoverActor === actor && actor.get_stage?.() && actor.hover && !Main.sessionMode.isLocked)
                    this.open(filePath, actor, false);
                return GLib.SOURCE_REMOVE;
            });
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('leave-event', () => {
            if (this._hoverActor === actor) {
                this._hoverActor = null;
                this._hoverPath = null;
            }
            if (this._hoverTimer) { GLib.source_remove(this._hoverTimer); this._hoverTimer = 0; }
            this._scheduleClose();
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('destroy', () => {
            if (this._hoverActor === actor) {
                this._hoverActor = null;
                this._hoverPath = null;
            }
            if (this._curAnchor === actor)
                this.close();
        });
    }

    _scheduleClose() {
        if (!this._card) return;
        if (this._closeTimer) GLib.source_remove(this._closeTimer);
        this._closeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 320, () => {
            this._closeTimer = 0;
            if (!this._cardHovered && !this._hoverPath)
                this.close();
            return GLib.SOURCE_REMOVE;
        });
    }

    open(filePath, anchor, explicit = false) {
        if (!filePath || Main.sessionMode.isLocked)
            return;
        if (this._card && this._curPath === filePath && !explicit)
            return;

        this.close(false);

        const gen = ++this._gen;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._curPath = filePath;
        this._curAnchor = anchor;
        this._pendingPdfRender = null;

        const file = Gio.File.new_for_path(filePath);
        file.query_info_async(
            'standard::name,standard::size,standard::type,standard::content-type,standard::icon,time::modified',
            Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT,
            cancellable,
            (f, res) => {
                if (this._gen !== gen || Main.sessionMode.isLocked)
                    return;
                let info;
                try {
                    info = f.query_info_finish(res);
                } catch (_e) {
                    return;
                }
                this._buildCard(file, filePath, info, anchor, gen, cancellable, explicit);
            }
        );
    }

    _buildCard(file, filePath, info, anchor, gen, cancellable, explicit) {
        if (this._gen !== gen || Main.sessionMode.isLocked)
            return;
        const name = info.get_name() || GLib.path_get_basename(filePath);
        const ftype = info.get_file_type();
        const isDir = ftype === Gio.FileType.DIRECTORY;
        const isRegular = ftype === Gio.FileType.REGULAR;
        const size = info.get_size();
        const mtime = info.get_modification_date_time?.()?.to_unix?.() ?? 0;

        const card = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-ql-card',
            reactive: true,
        });
        card.connect('enter-event', () => {
            this._cardHovered = true;
            if (this._closeTimer) { GLib.source_remove(this._closeTimer); this._closeTimer = 0; }
            return Clutter.EVENT_PROPAGATE;
        });
        card.connect('leave-event', () => {
            this._cardHovered = false;
            this._scheduleClose();
            return Clutter.EVENT_PROPAGATE;
        });

        // Cabeçalho
        const hdr = new St.BoxLayout({style_class: 'sd-ql-hdr', x_expand: true});
        hdr.add_child(new St.Icon({
            gicon: info.get_icon() ?? Gio.ThemedIcon.new('text-x-generic-symbolic'),
            icon_size: 16,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const titleLbl = new St.Label({
            text: name,
            style_class: 'sd-ql-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.MIDDLE;
        hdr.add_child(titleLbl);
        const metaLbl = new St.Label({
            text: isDir ? 'Pasta' : fmtSize(size),
            style_class: 'sd-ql-meta',
            y_align: Clutter.ActorAlign.CENTER,
        });
        hdr.add_child(metaLbl);
        card.add_child(hdr);

        // Corpo da prévia
        const body = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'sd-ql-body',
            x_expand: true,
        });
        card.add_child(body);

        // Rodapé com ações rápidas
        const foot = new St.BoxLayout({style_class: 'sd-ql-foot', x_expand: true});
        const mkAct = (icon, label, cb) => {
            const inner = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner'});
            inner.add_child(new St.Icon({icon_name: icon, icon_size: 13}));
            if (label) inner.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
            const b = new St.Button({style_class: 'button sd-ql-btn', can_focus: true, child: inner});
            b.connect('clicked', cb);
            return b;
        };
        foot.add_child(mkAct('document-open-symbolic', 'Abrir', () => {
            this.close();
            try { Gio.AppInfo.launch_default_for_uri(file.get_uri(), null); } catch (_e) {}
        }));
        foot.add_child(mkAct('edit-copy-symbolic', 'Caminho', () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, filePath);
            Main.notify('Quick Look', 'Caminho copiado!');
        }));
        foot.add_child(new St.Widget({x_expand: true}));
        foot.add_child(mkAct('window-close-symbolic', '', () => this.close()));
        card.add_child(foot);

        Main.layoutManager.addTopChrome(card, {affectsStruts: false, trackFullscreen: false});
        this._card = card;

        const reposition = () => {
            if (this._gen !== gen || !this._card?.get_stage()) return;
            this._positionCard(card, anchor);
        };

        if (isRegular && IMG_EXT.test(name)) {
            body.add_child(new St.Label({text: 'Carregando imagem…', style_class: 'sd-ql-hint'}));
            reposition();
            thumbContentAsync(filePath, 390, 270, mtime).then(content => {
                if (this._gen !== gen || !body.get_stage() || !content) return;
                body.destroy_all_children();
                const cw = Math.max(80, Math.min(382, Math.round(content.preferred_width || 360)));
                const ch = Math.max(60, Math.min(265, Math.round(content.preferred_height || 220)));
                const pic = new St.Widget({
                    width: cw,
                    height: ch,
                    x_align: Clutter.ActorAlign.CENTER,
                    content,
                    content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
                    style_class: 'sd-ql-img',
                });
                body.add_child(pic);
                reposition();
            }).catch(() => {
                if (this._gen !== gen || !body.get_stage()) return;
                body.destroy_all_children();
                body.add_child(new St.Label({text: 'Não foi possível carregar a imagem.', style_class: 'sd-ql-hint'}));
                reposition();
            });
        } else if (isRegular && PDF_EXT.test(name)) {
            // Segurança: não executa pdftoppm automaticamente em PDFs apenas passando o mouse;
            // renderiza com Espaço ou clique (sob prlimit de memória e CPU)
            const doRenderPdf = () => {
                if (this._gen !== gen || !body.get_stage()) return;
                this._pendingPdfRender = null;
                body.destroy_all_children();
                body.add_child(new St.Label({text: 'Renderizando página 1 do PDF…', style_class: 'sd-ql-hint'}));
                reposition();
                this._renderPdfPageAsync(filePath, cancellable).then(async pngPath => {
                    try {
                        if (this._gen !== gen || !body.get_stage()) return;
                        const content = await thumbContentAsync(pngPath, 380, 280, Date.now());
                        if (this._gen !== gen || !body.get_stage() || !content) return;
                        body.destroy_all_children();
                        const cw = Math.max(100, Math.min(380, Math.round(content.preferred_width || 240)));
                        const ch = Math.max(100, Math.min(280, Math.round(content.preferred_height || 260)));
                        const pic = new St.Widget({
                            width: cw,
                            height: ch,
                            x_align: Clutter.ActorAlign.CENTER,
                            content,
                            content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
                            style_class: 'sd-ql-img',
                        });
                        body.add_child(pic);
                        reposition();
                    } finally {
                        try { Gio.File.new_for_path(pngPath).delete(null); } catch (_e) {}
                    }
                }).catch(() => {
                    if (this._gen !== gen || !body.get_stage()) return;
                    body.destroy_all_children();
                    body.add_child(new St.Label({text: 'Prévia do PDF indisponível (clique em Abrir).', style_class: 'sd-ql-hint'}));
                    reposition();
                });
            };

            if (explicit) {
                doRenderPdf();
            } else {
                this._pendingPdfRender = doRenderPdf;
                const pdfBtn = new St.Button({
                    label: 'Pré-visualizar página 1 (ou aperte Espaço)',
                    style_class: 'button sd-print-btn sd-print-btn-primary',
                    can_focus: true,
                    x_expand: true,
                });
                pdfBtn.connect('clicked', doRenderPdf);
                body.add_child(pdfBtn);
                reposition();
            }
        } else if (isRegular && AUDIO_EXT.test(name)) {
            const box = new St.BoxLayout({style_class: 'sd-ql-audio-box', x_expand: true});
            const playIcon = new St.Icon({icon_name: 'media-playback-start-symbolic', icon_size: 20});
            const playLbl = new St.Label({text: 'Reproduzir prévia', y_align: Clutter.ActorAlign.CENTER});
            const btnIn = new St.BoxLayout({style_class: 'sd-galaxy-mini-inner'});
            btnIn.add_child(playIcon);
            btnIn.add_child(playLbl);
            const playBtn = new St.Button({
                style_class: 'button sd-print-btn sd-print-btn-primary',
                can_focus: true,
                x_expand: true,
                child: btnIn,
            });
            playBtn.connect('clicked', () => {
                if (this._audioProc) {
                    this._stopAudio();
                    playIcon.icon_name = 'media-playback-start-symbolic';
                    playLbl.text = 'Reproduzir prévia';
                    return;
                }
                const player = GLib.find_program_in_path('ffplay')
                    ? ['ffplay', '-nodisp', '-autoexit', '-loglevel', 'quiet', filePath]
                    : (GLib.find_program_in_path('paplay') ? ['paplay', filePath] : null);
                if (!player) {
                    Main.notify('Quick Look', 'Instale ffplay ou paplay para prévia de áudio.');
                    return;
                }
                try {
                    const p = Gio.Subprocess.new(player, Gio.SubprocessFlags.STDERR_SILENCE | Gio.SubprocessFlags.STDOUT_SILENCE);
                    this._audioProc = p;
                    playIcon.icon_name = 'media-playback-stop-symbolic';
                    playLbl.text = 'Parar áudio';
                    p.wait_async(null, proc => {
                        if (this._audioProc === proc) {
                            this._audioProc = null;
                            if (playIcon.get_stage()) {
                                playIcon.icon_name = 'media-playback-start-symbolic';
                                playLbl.text = 'Reproduzir prévia';
                            }
                        }
                    });
                } catch (_e) {}
            });
            box.add_child(playBtn);
            body.add_child(box);
            reposition();
        } else if (isRegular && (CODE_EXT.test(name) || (info.get_content_type() || '').startsWith('text/'))) {
            body.add_child(new St.Label({text: 'Lendo prévia…', style_class: 'sd-ql-hint'}));
            reposition();
            // Lê estritamente no máximo 8 KB (nunca carrega arquivos gigantes de GB em memória)
            readHeadBytesAsync(file, MAX_CODE_BYTES, cancellable).then(bytes => {
                if (this._gen !== gen || !body.get_stage()) return;
                const text = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
                body.destroy_all_children();
                const scroll = new St.ScrollView({
                    style_class: 'sd-ql-code-scroll',
                    x_expand: true,
                    hscrollbar_policy: St.PolicyType.NEVER,
                    vscrollbar_policy: St.PolicyType.AUTOMATIC,
                });
                const inner = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
                const codeLbl = new St.Label({style_class: 'sd-ql-code', x_expand: true});
                codeLbl.clutter_text.use_markup = true;
                codeLbl.clutter_text.set_markup(highlightCodeMarkup(text));
                codeLbl.clutter_text.line_wrap = false;
                inner.add_child(codeLbl);
                scroll.set_child(inner);
                body.add_child(scroll);
                reposition();
            }).catch(() => {
                if (this._gen !== gen || !body.get_stage()) return;
                body.destroy_all_children();
                body.add_child(new St.Label({text: 'Não foi possível ler o arquivo.', style_class: 'sd-ql-hint'}));
                reposition();
            });
        } else if (isDir) {
            body.add_child(new St.Label({text: 'Listando pasta…', style_class: 'sd-ql-hint'}));
            reposition();
            // Enumeração 100% assíncrona limitada a 32 entradas (nunca trava o compositor em pastas enormes/FUSE)
            file.enumerate_children_async(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                cancellable,
                (f, res) => {
                    if (this._gen !== gen || !body.get_stage()) return;
                    let en;
                    try {
                        en = f.enumerate_children_finish(res);
                    } catch (_e) {
                        body.destroy_all_children();
                        body.add_child(new St.Label({text: 'Pasta indisponível.', style_class: 'sd-ql-hint'}));
                        reposition();
                        return;
                    }
                    en.next_files_async(32, GLib.PRIORITY_DEFAULT, cancellable, (eObj, r2) => {
                        try {
                            const files = eObj.next_files_finish(r2);
                            try { eObj.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e) {}
                            if (this._gen !== gen || !body.get_stage()) return;
                            const entries = [];
                            for (const ci of files) {
                                const cn = ci.get_name();
                                if (cn.startsWith('.')) continue;
                                entries.push(`${ci.get_file_type() === Gio.FileType.DIRECTORY ? '📁' : '📄'} ${cn}`);
                                if (entries.length >= 10) break;
                            }
                            body.destroy_all_children();
                            body.add_child(new St.Label({
                                text: entries.length ? entries.join('\n') : 'Pasta vazia',
                                style_class: 'sd-ql-code',
                            }));
                            reposition();
                        } catch (_e) {
                            try { eObj.close_async(GLib.PRIORITY_LOW, null, null); } catch (_e2) {}
                        }
                    });
                }
            );
        } else {
            const ctype = info.get_content_type() || 'Arquivo';
            body.add_child(new St.Label({
                text: `Tipo: ${ctype}\nTamanho: ${fmtSize(size)}`,
                style_class: 'sd-ql-hint',
            }));
            reposition();
        }
    }

    _positionCard(card, anchor) {
        const mon = Main.layoutManager.primaryMonitor ?? {x: 0, y: 0, width: global.stage.width, height: global.stage.height};
        const w = 410;
        card.width = w;
        const [, natH] = card.get_preferred_height(w);
        const h = Math.max(110, Math.min(390, Math.round(natH)));

        let x = Math.round(mon.x + (mon.width - w) / 2);
        let y = Math.round(mon.y + (mon.height - h) / 2);

        if (anchor?.get_stage?.()) {
            let host = anchor;
            while (host.get_parent?.() && host.get_parent() !== Main.layoutManager.uiGroup && host.get_parent() !== global.stage)
                host = host.get_parent();
            const [hx, hy] = host.get_transformed_position();
            const [hw, hh] = host.get_transformed_size();
            if (hx - w - 14 >= mon.x + 10)
                x = Math.round(hx - w - 14);
            else if (hx + hw + 14 + w <= mon.x + mon.width - 10)
                x = Math.round(hx + hw + 14);
            else
                x = Math.max(mon.x + 12, Math.min(Math.round(hx + hw / 2 - w / 2), mon.x + mon.width - w - 12));
            y = Math.max(mon.y + (Main.panel?.height ?? 32) + 10,
                Math.min(Math.round(hy + hh - h), mon.y + mon.height - h - 18));
        }

        card.set_position(x, y);
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        try {
            this._blur = new RoundedBlur(card, 18, {blurRadius: 24, brightness: 0.90});
            this._blur.layout(x, y, w, h);
        } catch (_e) {}
    }

    isPointInside(mx, my) {
        if (!this._card?.visible) return false;
        const [cx, cy] = this._card.get_transformed_position();
        const [cw, ch] = this._card.get_transformed_size();
        return mx >= cx && mx <= cx + cw && my >= cy && my <= cy + ch;
    }

    close(clearHover = false) {
        this._gen++;
        this._clearTimers();
        this._stopAudio();
        this._stopPdf();
        this._pendingPdfRender = null;
        try { this._cancellable?.cancel(); } catch (_e) {}
        this._cancellable = null;
        this._curPath = null;
        this._curAnchor = null;
        if (clearHover) {
            this._hoverActor = null;
            this._hoverPath = null;
        }
        this._cardHovered = false;
        if (this._blur) {
            try { this._blur.destroy(); } catch (_e) {}
            this._blur = null;
        }
        if (this._card) {
            try { Main.layoutManager.removeChrome(this._card); } catch (_e) {}
            try { this._card.destroy(); } catch (_e) {}
            this._card = null;
        }
    }

    destroy() {
        this.close(true);
        for (const id of this._pdfCleanIds)
            GLib.source_remove(id);
        this._pdfCleanIds.clear();
        if (this._stageCapId) {
            try { global.stage.disconnect(this._stageCapId); } catch (_e) {}
            this._stageCapId = 0;
        }
    }
}

const _mgr = new QuickLookManager();

export function attachQuickLook(actor, filePath) {
    _mgr.attach(actor, filePath);
}

export function closeQuickLook(clearHover = false) {
    _mgr.close(clearHover);
}

export function isPointInQuickLook(mx, my) {
    return _mgr.isPointInside(mx, my);
}

export function destroyQuickLook() {
    _mgr.destroy();
}
