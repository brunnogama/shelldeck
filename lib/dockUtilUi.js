// Helpers visuais da Ilha de Utilitários / Stacks da Dock (ShellDeck):
// - Efeito Pilha / Cartas em leque (Cairo) para Pastas e Downloads
// - Grade de miniaturas assíncronas com arrastar e soltar (Grid Popover)
// - Scanner leve de Git local para o micro-indicador de alterações em Projetos
import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {attachFileDrag} from './fileDrag.js';
import {attachQuickLook, closeQuickLook} from './quickLook.js';
import {thumbContentAsync} from './imageUtil.js';

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const PDF_EXT = /\.pdf$/i;
const ARCHIVE_EXT = /\.(zip|tar|gz|xz|bz2|7z|rar|zst)$/i;
const VIDEO_EXT = /\.(mp4|mkv|webm|mov|avi)$/i;
const AUDIO_EXT = /\.(mp3|flac|ogg|wav|m4a|opus)$/i;
const CODE_EXT = /\.(js|mjs|ts|tsx|py|rs|go|c|cpp|h|css|html|json|md|sh|sql|yaml|yml)$/i;

function fmtBytes(b) {
    if (!Number.isFinite(b) || b < 0) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${Math.round(b / 1024)} KB`;
    if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
    return `${(b / 1073741824).toFixed(2)} GB`;
}

function roundedRect(cr, x, y, w, h, r) {
    const rad = Math.min(r, w / 2, h / 2);
    cr.newSubPath();
    cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
    cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
    cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
    cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

/**
 * Cria um St.DrawingArea com 2 lâminas translúcidas estilo "Pilha / Cartas"
 * atrás do squircle, que abrem suavemente em leque no hover (sem vazar fora da Dock).
 */
export function createStackFanCanvas(size) {
    const pad = 8;
    const area = new St.DrawingArea({
        width: size + pad * 2,
        height: size + pad * 2,
        reactive: false,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        translation_y: -3,
    });
    area._fan = 0; // 0 = repouso, 1 = leque aberto no hover
    area._fanTarget = 0;
    area._fanTimerId = 0;
    area._fanAccent = [0.45, 0.84, 1.0];

    area.connect('repaint', a => {
        const cr = a.get_context();
        const f = a._fan;
        // Em repouso (f == 0) não desenha cartas atrás do squircle translúcido (evita aspecto de ícone duplo)
        if (f <= 0.01) {
            cr.$dispose();
            return;
        }
        const [w, h] = a.get_surface_size();
        const cx = w / 2;
        const cy = h / 2 + 3;
        const s = Math.max(24, w - pad * 2 - 4);
        const r = Math.max(7, s * 0.25);
        const [ar, ag, ab] = a._fanAccent;

        // Carta traseira (esquerda)
        cr.save();
        cr.translate(cx - f * 5.0, cy - 3.2 - f * 4.2);
        cr.rotate(-0.12 * f);
        roundedRect(cr, -s * 0.44, -s * 0.44, s * 0.88, s * 0.88, r);
        cr.setSourceRGBA(ar, ag, ab, f * 0.16);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, f * 0.24);
        cr.setLineWidth(0.95);
        cr.stroke();
        cr.restore();

        // Carta intermediária (direita)
        cr.save();
        cr.translate(cx + f * 5.0, cy - 1.8 - f * 3.0);
        cr.rotate(0.10 * f);
        roundedRect(cr, -s * 0.46, -s * 0.46, s * 0.92, s * 0.92, r);
        cr.setSourceRGBA(1, 1, 1, f * 0.12);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, f * 0.24);
        cr.setLineWidth(0.95);
        cr.stroke();
        cr.restore();

        cr.$dispose();
    });

    area.setFanHover = hovered => {
        area._fanTarget = hovered ? 1 : 0;
        if (area._fanTimerId) return;
        area._fanTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
            if (!area.get_stage()) {
                area._fanTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const diff = area._fanTarget - area._fan;
            if (Math.abs(diff) < 0.04) {
                area._fan = area._fanTarget;
                area.queue_repaint();
                area._fanTimerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            area._fan += diff * 0.34;
            area.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    };

    area.connect('destroy', () => {
        if (area._fanTimerId) {
            GLib.source_remove(area._fanTimerId);
            area._fanTimerId = 0;
        }
    });

    return area;
}

/**
 * Desenha 2 cartas translúcidas empilhadas atrás do ícone da Pilha de Utilitários
 * (efeito baralho sutil que se ergue no hover antes de desempilhar).
 */
export function createUtilPileCanvas(size) {
    const pad = 8;
    const area = new St.DrawingArea({
        width: size + pad * 2,
        height: size + pad * 2,
        reactive: false,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    area._lift = 0;
    area._target = 0;
    area._timerId = 0;

    area.connect('repaint', a => {
        const cr = a.get_context();
        try {
            const [w, h] = a.get_surface_size();
            const cx = w / 2;
            const cy = h / 2;
            const f = a._lift;
            const s = Math.max(24, w - pad * 2 - 4);
            const r = Math.max(8, s * 0.27);

            // Carta do fundo (deslocada para cima-direita)
            cr.save();
            cr.translate(cx + 3.2 + f * 3.5, cy - 3.6 - f * 2.2);
            cr.rotate(0.06 + f * 0.04);
            roundedRect(cr, -s * 0.45, -s * 0.45, s * 0.90, s * 0.90, r);
            cr.setSourceRGBA(0.45, 0.84, 1.0, 0.07 + f * 0.10);
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.14 + f * 0.14);
            cr.setLineWidth(1.0);
            cr.stroke();
            cr.restore();

            // Carta intermediária (deslocada para cima-esquerda)
            cr.save();
            cr.translate(cx - 2.6 - f * 2.5, cy - 2.2 - f * 1.4);
            cr.rotate(-0.05 - f * 0.03);
            roundedRect(cr, -s * 0.47, -s * 0.47, s * 0.94, s * 0.94, r);
            cr.setSourceRGBA(1, 1, 1, 0.07 + f * 0.08);
            cr.fillPreserve();
            cr.setSourceRGBA(1, 1, 1, 0.16 + f * 0.14);
            cr.setLineWidth(1.0);
            cr.stroke();
            cr.restore();
        } finally {
            cr.$dispose();
        }
    });

    area.setPileHover = hovered => {
        area._target = hovered ? 1 : 0;
        if (area._timerId) return;
        area._timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
            if (!area.get_stage()) {
                area._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            const diff = area._target - area._lift;
            if (Math.abs(diff) < 0.04) {
                area._lift = area._target;
                area.queue_repaint();
                area._timerId = 0;
                return GLib.SOURCE_REMOVE;
            }
            area._lift += diff * 0.34;
            area.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    };

    area.connect('destroy', () => {
        if (area._timerId) {
            GLib.source_remove(area._timerId);
            area._timerId = 0;
        }
    });

    return area;
}

function badgeSpecForFile(name, isDir) {
    if (isDir)
        return {tag: 'PASTA', bg: 'rgba(110, 145, 205, 0.22)', fg: '#c8ddff', icon: 'folder-symbolic'};
    if (PDF_EXT.test(name))
        return {tag: 'PDF', bg: 'rgba(225, 65, 72, 0.34)', fg: '#ffd4d6', icon: null};
    if (ARCHIVE_EXT.test(name))
        return {tag: 'ZIP', bg: 'rgba(220, 162, 52, 0.30)', fg: '#ffe7b3', icon: null};
    if (VIDEO_EXT.test(name))
        return {tag: 'VÍDEO', bg: 'rgba(165, 92, 238, 0.30)', fg: '#e9d4ff', icon: null};
    if (AUDIO_EXT.test(name))
        return {tag: 'ÁUDIO', bg: 'rgba(48, 209, 88, 0.26)', fg: '#c6f7d2', icon: null};
    if (CODE_EXT.test(name)) {
        const ext = name.split('.').pop().toUpperCase().slice(0, 4);
        return {tag: ext, bg: 'rgba(100, 210, 255, 0.24)', fg: '#d4f3ff', icon: null};
    }
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 5) : 'ARQ';
    return {tag: ext, bg: 'rgba(255, 255, 255, 0.10)', fg: 'rgba(255, 255, 255, 0.85)', icon: null};
}

/**
 * Constrói a prévia visual em grade (3 colunas com miniaturas reais de imagens e cartões por tipo),
 * com suporte completo a arrastar e soltar (attachFileDrag), clique para abrir e botão direito para revelar na pasta.
 */
export function buildStackGridView(dir, items, {limit = 6, onOpen, onReveal, onDragStart}) {
    const grid = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'sd-stack-grid',
        x_expand: true,
    });

    const COLS = 3;
    const shown = items.slice(0, limit);
    for (let i = 0; i < shown.length; i += COLS) {
        const row = new St.BoxLayout({
            style_class: 'sd-stack-grid-row',
            x_expand: true,
        });
        row.layout_manager.homogeneous = true;

        const slice = shown.slice(i, i + COLS);
        for (const info of slice) {
            const name = info.get_name();
            const child = dir.get_child(name);
            const fullPath = child.get_path();
            const isDir = info.get_file_type?.() === Gio.FileType.DIRECTORY;
            const mtime = info.get_modification_date_time?.()?.to_unix?.() ?? 0;
            const sizeTxt = isDir ? 'Pasta' : fmtBytes(info.get_size());
            const isGitDir = isDir && fullPath && GLib.file_test(GLib.build_filenamev([fullPath, '.git']), GLib.FileTest.EXISTS);

            const tileInner = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'sd-stack-tile-inner',
                x_expand: true,
            });

            // Caixa de prévia (miniatura real para imagens ou cartão tipográfico limpo)
            const preview = new St.Bin({
                style_class: 'sd-stack-thumb',
                x_expand: true,
                height: 62,
                x_align: Clutter.ActorAlign.FILL,
                y_align: Clutter.ActorAlign.FILL,
            });

            if (!isDir && fullPath && IMAGE_EXT.test(name)) {
                preview.style = 'background-color: rgba(255, 255, 255, 0.06);';
                preview.set_child(new St.Icon({
                    gicon: info.get_icon(),
                    icon_size: 24,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                thumbContentAsync(fullPath, 180, 110, mtime).then(content => {
                    if (!content || !preview.get_stage()) return;
                    const img = new St.Widget({
                        x_expand: true,
                        y_expand: true,
                        content,
                        content_gravity: Clutter.ContentGravity.RESIZE_ASPECT,
                        style_class: 'sd-stack-thumb-img',
                    });
                    preview.set_child(img);
                }).catch(() => {});
            } else {
                const spec = badgeSpecForFile(name, isDir);
                preview.style = `background-color: ${spec.bg};`;
                if (isDir) {
                    preview.set_child(new St.Icon({
                        icon_name: 'folder-symbolic',
                        icon_size: 24,
                        style: `color: ${spec.fg};`,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                } else {
                    const tagLbl = new St.Label({
                        text: spec.tag,
                        style: `color: ${spec.fg}; font-size: 0.86em; font-weight: 800; letter-spacing: 0.7px;`,
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    });
                    tagLbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
                    preview.set_child(tagLbl);
                }
            }
            tileInner.add_child(preview);

            const nameLbl = new St.Label({
                text: name,
                style_class: 'sd-stack-tile-name',
                x_expand: true,
            });
            nameLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            tileInner.add_child(nameLbl);

            const subLbl = new St.Label({
                text: isGitDir ? 'Repo Git' : sizeTxt,
                style_class: 'sd-stack-tile-sub',
                x_expand: true,
            });
            subLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            tileInner.add_child(subLbl);

            const btn = new St.Button({
                style_class: 'button sd-stack-tile',
                can_focus: true,
                x_expand: true,
                button_mask: St.ButtonMask.PRIMARY | St.ButtonMask.SECONDARY,
                child: tileInner,
            });
            btn.connect('clicked', (_b, button) => {
                if (btn._sdDragged) {
                    btn._sdDragged = false;
                    return;
                }
                if (button === 3)
                    onReveal?.(child.get_uri());
                else
                    onOpen?.(child.get_uri());
            });
            if (fullPath)
                attachQuickLook(btn, fullPath);
            if (!isDir && fullPath) {
                attachFileDrag(btn, {
                    path: fullPath,
                    name,
                    gicon: info.get_icon(),
                    onDragStart: () => { closeQuickLook(); onDragStart?.(); },
                });
            }
            row.add_child(btn);
        }

        // Preenche colunas vazias na última linha para manter o grid alinhado
        for (let k = slice.length; k < COLS; k++)
            row.add_child(new St.Widget({x_expand: true}));

        grid.add_child(row);
    }

    return grid;
}

/**
 * Verifica assincronamente (sem travar o Shell) quantos itens há em uma pasta Stack
 * e se algum repositório Git dentro dela tem alterações pendentes.
 */
export function scanStackMetaAsync(dirPath) {
    return new Promise(resolve => {
        const fallback = {totalCount: 0, repoCount: 0, dirtyCount: 0};
        if (!dirPath || !GLib.file_test(dirPath, GLib.FileTest.IS_DIR)) {
            resolve(fallback);
            return;
        }
        const dir = Gio.File.new_for_path(dirPath);
        dir.enumerate_children_async(
            'standard::name,standard::type,standard::is-hidden',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, null, (d, res) => {
                let en;
                try {
                    en = d.enumerate_children_finish(res);
                } catch (_e) {
                    resolve(fallback);
                    return;
                }
                en.next_files_async(80, GLib.PRIORITY_LOW, null, (e, r2) => {
                    let infos = [];
                    try {
                        infos = e.next_files_finish(r2) ?? [];
                        e.close(null);
                    } catch (_e2) {
                        resolve(fallback);
                        return;
                    }
                    const visible = infos.filter(i => !i.get_is_hidden());
                    const gitRepos = [];
                    for (const info of visible) {
                        if (info.get_file_type() !== Gio.FileType.DIRECTORY)
                            continue;
                        const sub = GLib.build_filenamev([dirPath, info.get_name()]);
                        if (GLib.file_test(GLib.build_filenamev([sub, '.git']), GLib.FileTest.EXISTS))
                            gitRepos.push(sub);
                    }
                    if (!gitRepos.length) {
                        resolve({totalCount: visible.length, repoCount: 0, dirtyCount: 0});
                        return;
                    }

                    const checkOne = repoPath => new Promise(resOne => {
                        let tid = 0;
                        try {
                            const p = Gio.Subprocess.new(
                                ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', repoPath,
                                    'status', '--porcelain', '--untracked-files=no'],
                                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
                            );
                            tid = GLib.timeout_add(GLib.PRIORITY_LOW, 2500, () => {
                                tid = 0;
                                try { p.force_exit(); } catch (_e) {}
                                resOne(false);
                                return GLib.SOURCE_REMOVE;
                            });
                            p.communicate_utf8_async(null, null, (proc, r3) => {
                                if (tid) { GLib.source_remove(tid); tid = 0; }
                                try {
                                    const [, out] = proc.communicate_utf8_finish(r3);
                                    resOne(proc.get_successful() && Boolean((out || '').trim()));
                                } catch (_e) {
                                    resOne(false);
                                }
                            });
                        } catch (_e) {
                            if (tid) GLib.source_remove(tid);
                            resOne(false);
                        }
                    });

                    // Limita concorrência a no máximo 2 processos git simultâneos
                    const queue = gitRepos.slice(0, 14);
                    let cursor = 0;
                    let dirtyCount = 0;
                    const worker = async () => {
                        while (cursor < queue.length) {
                            const repo = queue[cursor++];
                            if (await checkOne(repo))
                                dirtyCount++;
                        }
                    };
                    Promise.all([worker(), worker()]).then(() => {
                        resolve({totalCount: visible.length, repoCount: gitRepos.length, dirtyCount});
                    }).catch(() => resolve({totalCount: visible.length, repoCount: gitRepos.length, dirtyCount: 0}));
                });
            }
        );
    });
}
