// Quick Action Drop — Ações Inteligentes Contextuais para o Drop Shelf (ShellDeck)
// - Imagens: Converter/Comprimir para WebP (Pillow com exif_transpose + ICC), OCR offline
//   (Tesseract com fallback eng) e Perguntar ao Gemini (exif_transpose + thumbnail 2048px).
// - PDFs: Resumir PDF no Gemini e Extrair Texto (pdftotext / poppler-utils).
// - Geral: Copiar caminhos formatados para a área de transferência.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {exportCleanNoExif, openInFotos} from './fotosBridge.js';

const IMG_EXT_RE = /\.(png|jpe?g|webp|bmp|tiff?)$/i;
const CONVERTIBLE_IMG_RE = /\.(png|jpe?g|bmp|tiff?)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const SUBPROC_TIMEOUT_SEC = 60;

function safeAbsFile(path) {
    if (!path || typeof path !== 'string')
        return null;
    if (!GLib.path_is_absolute(path))
        return null;
    if (!GLib.file_test(path, GLib.FileTest.IS_REGULAR))
        return null;
    return path;
}

export function classifyShelfItems(items) {
    const images = [];
    const convertibleImages = [];
    const pdfs = [];
    const regular = [];
    for (const it of items ?? []) {
        const p = it?.path;
        if (!p || typeof p !== 'string')
            continue;
        regular.push(p);
        if (IMG_EXT_RE.test(p)) {
            images.push(p);
            if (CONVERTIBLE_IMG_RE.test(p))
                convertibleImages.push(p);
        } else if (PDF_EXT_RE.test(p)) {
            pdfs.push(p);
        }
    }
    return {images, convertibleImages, pdfs, regular};
}

export function buildContextualActions(items) {
    const {images, convertibleImages, pdfs, regular} = classifyShelfItems(items);
    const actions = [];

    if (images.length > 0) {
        if (convertibleImages.length > 0) {
            actions.push({
                id: 'webp',
                icon: 'image-x-generic-symbolic',
                label: convertibleImages.length > 1 ? `WebP (${convertibleImages.length})` : 'WebP',
                paths: convertibleImages,
            });
        }
        actions.push({
            id: 'ocr',
            icon: 'edit-find-symbolic',
            label: 'OCR',
            paths: [images[0]],
        });
        if (images.length === 1) {
            actions.push({
                id: 'fotos-no-exif',
                icon: 'security-high-symbolic',
                label: 'Sem EXIF',
                paths: [images[0]],
            });
            actions.push({
                id: 'fotos-open',
                icon: 'image-x-generic-symbolic',
                label: 'Fotos',
                paths: [images[0]],
            });
            actions.push({
                id: 'gemini-img',
                icon: 'starred-symbolic',
                label: 'Gemini',
                paths: [images[0]],
            });
        }
        return actions.slice(0, 5);
    }

    if (pdfs.length > 0) {
        actions.push({
            id: 'pdf-gemini',
            icon: 'starred-symbolic',
            label: 'Resumir PDF',
            paths: [pdfs[0]],
        });
        actions.push({
            id: 'pdf-text',
            icon: 'edit-copy-symbolic',
            label: 'Extrair texto',
            paths: [pdfs[0]],
        });
        return actions.slice(0, 3);
    }

    if (regular.length > 0) {
        actions.push({
            id: 'copy-paths',
            icon: 'edit-copy-symbolic',
            label: regular.length > 1 ? `Copiar ${regular.length} caminhos` : 'Copiar caminho',
            paths: regular,
        });
    }
    return actions;
}

export class DropQuickActionRunner {
    constructor(onAddPaths) {
        this._onAddPaths = onAddPaths;
        this._destroyed = false;
        this._active = new Set(); // {proc, canc, timerId}
    }

    _trackJob(proc, canc) {
        const job = {proc, canc, timerId: 0};
        job.timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SUBPROC_TIMEOUT_SEC, () => {
            job.timerId = 0;
            this._active.delete(job);
            try { canc.cancel(); } catch (_e) {}
            try { proc.force_exit(); } catch (_e) {}
            return GLib.SOURCE_REMOVE;
        });
        this._active.add(job);
        return job;
    }

    _finishJob(job) {
        if (!job)
            return;
        this._active.delete(job);
        if (job.timerId) {
            GLib.source_remove(job.timerId);
            job.timerId = 0;
        }
    }

    _spawnText(argv, onDone) {
        const canc = new Gio.Cancellable();
        let proc;
        try {
            proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
        } catch (e) {
            onDone(false, '', e.message);
            return;
        }
        const job = this._trackJob(proc, canc);
        proc.communicate_utf8_async(null, canc, (p, res) => {
            this._finishJob(job);
            if (this._destroyed)
                return;
            try {
                const [, out, err] = p.communicate_utf8_finish(res);
                onDone(p.get_successful(), out ?? '', err ?? '');
            } catch (e) {
                onDone(false, '', e.message);
            }
        });
    }

    run(action) {
        if (this._destroyed || !action)
            return;
        switch (action.id) {
        case 'webp':
            this._convertWebp(action.paths);
            break;
        case 'ocr':
            this._ocrImage(action.paths[0]);
            break;
        case 'gemini-img':
            this._sendImageToGemini(action.paths[0]);
            break;
        case 'fotos-open':
            openInFotos(action.paths[0]);
            break;
        case 'fotos-no-exif':
            this._exportNoExifViaFotos(action.paths[0]);
            break;
        case 'pdf-gemini':
            this._extractPdfText(action.paths[0], text => {
                if (global._shelldeck?.gemini?.askDirect) {
                    global._shelldeck.gemini.askDirect(
                        `Resuma os pontos principais deste documento PDF em português:\n\n${text.slice(0, 6000)}`
                    );
                } else {
                    Main.notify('Quick Action Drop', 'Overlay do Gemini indisponível.');
                }
            });
            break;
        case 'pdf-text':
            this._extractPdfText(action.paths[0], text => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
                Main.notify('Texto extraído do PDF', `${text.length} caracteres copiados para a área de transferência.`);
            });
            break;
        case 'copy-paths':
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, action.paths.join('\n'));
            Main.notify('Prateleira', action.paths.length > 1
                ? `${action.paths.length} caminhos copiados.`
                : 'Caminho copiado.');
            break;
        }
    }

    _exportNoExifViaFotos(path) {
        const safe = safeAbsFile(path);
        if (!safe)
            return;
        exportCleanNoExif(safe).then(outPath => {
            if (this._destroyed)
                return;
            if (outPath) {
                Main.notify('Fotos · Sem EXIF/GPS', `Cópia limpa salva em ${GLib.path_get_basename(outPath)}`);
                this._onAddPaths?.([outPath]);
            } else {
                Main.notify('Fotos · Sem EXIF/GPS', 'Abra o app Fotos e use uma imagem visível da sua biblioteca.');
            }
        });
    }

    _convertWebp(paths) {
        const dlDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) || GLib.get_home_dir();
        const py = [
            'import json, os, sys',
            'from PIL import Image, ImageOps',
            'out_dir, inputs = sys.argv[1], sys.argv[2:]',
            'os.makedirs(out_dir, exist_ok=True)',
            'created, failed, saved_bytes = [], 0, 0',
            'for p in inputs:',
            '    if not os.path.isfile(p): continue',
            '    try:',
            '        stem = os.path.splitext(os.path.basename(p))[0]',
            '        dest = os.path.join(out_dir, f"{stem}.webp")',
            '        i = 2',
            '        while os.path.exists(dest):',
            '            dest = os.path.join(out_dir, f"{stem}-{i}.webp")',
            '            i += 1',
            '        with Image.open(p) as raw:',
            '            icc = raw.info.get("icc_profile")',
            '            im = ImageOps.exif_transpose(raw)',
            '            if im.mode not in ("RGB", "RGBA"):',
            '                has_alpha = "A" in im.getbands() or "transparency" in im.info',
            '                im = im.convert("RGBA" if has_alpha else "RGB")',
            '            kw = {"quality": 84, "method": 4}',
            '            if icc:',
            '                kw["icc_profile"] = icc',
            '            im.save(dest, "WEBP", **kw)',
            '        created.append(dest)',
            '        saved_bytes += max(0, os.path.getsize(p) - os.path.getsize(dest))',
            '    except Exception:',
            '        failed += 1',
            'print(json.dumps({"created": created, "failed": failed, "saved": saved_bytes}))',
        ].join('\n');

        this._spawnText(['python3', '-c', py, dlDir, ...paths], (ok, out, err) => {
            if (!ok) {
                Main.notify('Converter WebP', `Falha (verifique python3-pillow): ${(err || '').trim().slice(0, 120)}`);
                return;
            }
            try {
                const data = JSON.parse(out.trim());
                const created = Array.isArray(data.created) ? data.created : [];
                const failed = Number(data.failed || 0);
                if (!created.length) {
                    Main.notify('Converter WebP', failed > 0
                        ? `Não foi possível converter (${failed} erro(s)).`
                        : 'Nenhuma imagem válida encontrada.');
                    return;
                }
                const savedKb = Math.round((data.saved || 0) / 1024);
                const parts = [`${created.length} WebP salvo(s) em Downloads`];
                if (savedKb > 0)
                    parts.push(`−${savedKb} KB`);
                if (failed > 0)
                    parts.push(`${failed} falha(s)`);
                Main.notify('Quick Action Drop', parts.join(' · '));
                this._onAddPaths?.(created);
            } catch (e) {
                Main.notify('Converter WebP', `Erro ao ler resultado: ${e.message}`);
            }
        });
    }

    _ocrImage(path) {
        const abs = safeAbsFile(path);
        if (!abs)
            return;
        const finishOcr = (ok, out, err) => {
            if (!ok) {
                Main.notify('OCR', `Tesseract indisponível ou falhou: ${(err || '').trim().slice(0, 120)}`);
                return;
            }
            const clean = out.trim();
            if (!clean) {
                Main.notify('OCR', 'Nenhum texto legível encontrado na imagem.');
                return;
            }
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, clean);
            Main.notify('OCR concluído', `${clean.length} caracteres copiados para a área de transferência.`);
        };
        this._spawnText(['tesseract', abs, 'stdout', '-l', 'por+eng'], (ok, out, err) => {
            if (!ok && /failed loading language/i.test(err || '')) {
                // Fallback para inglês caso tesseract-langpack-por não esteja instalado
                this._spawnText(['tesseract', abs, 'stdout', '-l', 'eng'], finishOcr);
                return;
            }
            finishOcr(ok, out, err);
        });
    }

    _sendImageToGemini(path) {
        const abs = safeAbsFile(path);
        if (!abs)
            return;
        if (!global._shelldeck?.gemini?.openWithImage) {
            Main.notify('Gemini', 'Overlay do Gemini indisponível.');
            return;
        }
        // Normaliza orientação EXIF, converte modo (CMYK/L/P -> RGB/RGBA) e reduz para máx. 2048px
        // para caber confortavelmente no limite de 6 MiB do GeminiOverlay mesmo em fotos de 12–50 MP.
        const py = [
            'import io, sys',
            'from PIL import Image, ImageOps',
            'with Image.open(sys.argv[1]) as raw:',
            '    im = ImageOps.exif_transpose(raw)',
            '    if im.mode not in ("RGB", "RGBA"):',
            '        has_alpha = "A" in im.getbands() or "transparency" in im.info',
            '        im = im.convert("RGBA" if has_alpha else "RGB")',
            '    im.thumbnail((2048, 2048))',
            '    buf = io.BytesIO()',
            '    im.save(buf, "PNG", optimize=True)',
            '    sys.stdout.buffer.write(buf.getvalue())',
        ].join('\n');

        const canc = new Gio.Cancellable();
        let proc;
        try {
            proc = Gio.Subprocess.new(
                ['python3', '-c', py, abs],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
        } catch (e) {
            Main.notify('Gemini', `Erro ao preparar imagem: ${e.message}`);
            return;
        }
        const job = this._trackJob(proc, canc);
        proc.communicate_async(null, canc, (p, res) => {
            this._finishJob(job);
            if (this._destroyed) return;
            try {
                const [, stdoutBytes] = p.communicate_finish(res);
                const arr = stdoutBytes?.toArray?.();
                if (p.get_successful() && arr?.length)
                    global._shelldeck?.gemini?.openWithImage?.(arr, '');
                else
                    Main.notify('Gemini', 'Não foi possível preparar a imagem para envio.');
            } catch (e) {
                Main.notify('Gemini', `Erro ao preparar imagem: ${e.message}`);
            }
        });
    }

    _extractPdfText(path, onText) {
        const abs = safeAbsFile(path);
        if (!abs)
            return;
        // Extrai até as 12 primeiras páginas para resposta instantânea
        this._spawnText(['pdftotext', '-f', '1', '-l', '12', abs, '-'], (ok, out, err) => {
            if (!ok) {
                Main.notify('PDF', `pdftotext indisponível ou falhou: ${(err || '').trim().slice(0, 120)}`);
                return;
            }
            const clean = out.trim();
            if (!clean) {
                Main.notify('PDF', 'Nenhum texto selecionável encontrado nas primeiras páginas.');
                return;
            }
            onText(clean);
        });
    }

    destroy() {
        this._destroyed = true;
        for (const job of [...this._active]) {
            if (job.timerId) {
                try { GLib.source_remove(job.timerId); } catch (_e) {}
                job.timerId = 0;
            }
            try { job.canc.cancel(); } catch (_e) {}
            try { job.proc.force_exit(); } catch (_e) {}
        }
        this._active.clear();
    }
}
