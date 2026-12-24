#!/usr/bin/env python3
"""
ShellDeck Depth Mask Engine (estilo iOS / Xiaomi Depth Effect).
Recorta automaticamente o sujeito em primeiro plano (árvore, pico de montanha,
pessoa, prédio, estátua) do papel de parede atual, alinhado pixel-a-pixel com o
modo 'zoom' (cover) do GNOME Shell, para ficar NA FRENTE do relógio gigante.

Motores suportados:
  1. rembg (se instalado localmente — U2-Net/BiRefNet neural offline)
  2. gemini (segmentação nativa do Gemini 2.5 Flash usando a chave no GNOME Keyring)
  3. local (algoritmo rápido 100% offline de separação céu/fundo + detecção de bordas)
"""
import argparse
import base64
import collections
import io
import json
import math
import os
import subprocess
import sys
import urllib.error
import urllib.request

from PIL import Image, ImageChops, ImageFilter, ImageOps, ImageStat

Image.MAX_IMAGE_PIXELS = 60_000_000


def load_wallpaper(path: str) -> Image.Image:
    try:
        im = Image.open(path)
        im.load()
    except Exception:
        # Fallback para formatos como JXL/AVIF/HEIC usando ImageMagick com limites seguros
        proc = subprocess.run(
            ['magick', '-limit', 'memory', '512MiB', '-limit', 'map', '1GiB',
             '-limit', 'time', '15', f'{path}[0]', 'PNG32:-'],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=20,
            check=True,
        )
        im = Image.open(io.BytesIO(proc.stdout))
        im.load()
    im = ImageOps.exif_transpose(im)
    return im.convert('RGB')


def get_gemini_key() -> str:
    try:
        proc = subprocess.run(
            ['secret-tool', 'lookup', 'service', 'shelldeck-gemini', 'account', 'api-key'],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
        return (proc.stdout or '').strip()
    except Exception:
        return ''


def mask_via_rembg(fitted: Image.Image) -> Image.Image | None:
    try:
        from rembg import remove  # type: ignore
    except Exception:
        return None
    try:
        m = remove(fitted, only_mask=True)
        return m.convert('L').resize(fitted.size, Image.Resampling.LANCZOS)
    except Exception:
        return None


def mask_via_gemini(fitted: Image.Image) -> Image.Image | None:
    key = get_gemini_key()
    if not key:
        return None

    w, h = fitted.size
    # Envia cópia compacta (<= 1024px) para resposta rápida (< 2s)
    scale = min(1.0, 1024.0 / max(w, h))
    small = fitted.resize((max(64, int(w * scale)), max(64, int(h * scale))), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    small.save(buf, format='JPEG', quality=86)
    b64_img = base64.b64encode(buf.getvalue()).decode('ascii')

    prompt = (
        'You are creating an iOS / Xiaomi lock-screen Depth Effect foreground cutout. '
        'Find ONLY solid foreground subjects rising from the lower/middle area into the upper half '
        'against a sky or cleaner backdrop (e.g. mountain peaks, trees, people, animals, towers, buildings, statues, flowers) '
        'that should overlap in front of a giant clock. Do NOT include sky, clouds, sun, moon, or flat background. '
        'If the image is an abstract blur, plain gradient, or has no clear foreground subject rising into the upper half, '
        'return []. Output ONLY a JSON list where each item has "box_2d" ([ymin, xmin, ymax, xmax] scaled 0..1000), '
        '"label", and optionally "mask" (base64 PNG segmentation mask).'
    )

    body = json.dumps({
        'contents': [{
            'parts': [
                {'inline_data': {'mime_type': 'image/jpeg', 'data': b64_img}},
                {'text': prompt},
            ]
        }],
        'generationConfig': {
            'temperature': 0.1,
            'thinkingConfig': {'thinkingBudget': 0},
        },
    }).encode('utf-8')

    url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'
    req = urllib.request.Request(url, data=body, headers={
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
    })
    try:
        with urllib.request.urlopen(req, timeout=22) as resp:
            payload = json.loads(resp.read().decode('utf-8'))
    except Exception:
        return None

    text = ''
    for cand in payload.get('candidates', []):
        for part in cand.get('content', {}).get('parts', []):
            if 'text' in part:
                text += part['text']
    text = text.strip()
    if text.startswith('```'):
        text = text.split('\n', 1)[-1].rsplit('```', 1)[0].strip()

    try:
        items = json.loads(text)
    except Exception:
        return None
    if not isinstance(items, list):
        return None
    if len(items) == 0:
        # Gemini confirmou explicitamente que não há sujeito (ex.: papel de parede abstrato/blur)
        return Image.new('L', (w, h), 0)

    canvas = Image.new('L', (w, h), 0)
    got_mask = False
    boxes = []
    for it in items:
        if not isinstance(it, dict):
            continue
        box = it.get('box_2d')
        if not isinstance(box, list) or len(box) != 4:
            continue
        try:
            y0, x0, y1, x1 = [int(round(float(v))) for v in box]
        except Exception:
            continue
        px0 = max(0, min(w - 1, int(round(x0 * w / 1000.0))))
        py0 = max(0, min(h - 1, int(round(y0 * h / 1000.0))))
        px1 = max(px0 + 1, min(w, int(round(x1 * w / 1000.0))))
        py1 = max(py0 + 1, min(h, int(round(y1 * h / 1000.0))))
        bw, bh = px1 - px0, py1 - py0
        if bw < 8 or bh < 8:
            continue
        boxes.append((px0, py0, px1, py1))
        raw_m = it.get('mask', '')
        if isinstance(raw_m, str) and raw_m:
            try:
                if ',' in raw_m:
                    raw_m = raw_m.split(',', 1)[1]
                m_im = Image.open(io.BytesIO(base64.b64decode(raw_m))).convert('L')
                m_im = m_im.resize((bw, bh), Image.Resampling.BICUBIC)
                m_im = m_im.filter(ImageFilter.GaussianBlur(radius=1.0))
                m_im = m_im.point(lambda v: 0 if v < 96 else (255 if v > 170 else int((v - 96) * 255 / 74)))
                layer = Image.new('L', (w, h), 0)
                layer.paste(m_im, (px0, py0))
                canvas = ImageChops.lighter(canvas, layer)
                got_mask = True
            except Exception:
                continue

    if got_mask:
        return canvas

    # Modo híbrido (Gemini box_2d semântico + recorte local pixel-a-pixel restrito às caixas detectadas)
    if not boxes:
        return Image.new('L', (w, h), 0)
    local_fg = mask_via_local_sky(fitted, force=False)
    roi = Image.new('L', (w, h), 0)
    for px0, py0, px1, py1 in boxes:
        # Margem de segurança de 2% em volta da caixa semântica do Gemini
        pad_x = max(6, int((px1 - px0) * 0.02))
        pad_y = max(6, int((py1 - py0) * 0.02))
        rx0, ry0 = max(0, px0 - pad_x), max(0, py0 - pad_y)
        rx1, ry1 = min(w, px1 + pad_x), min(h, py1 + pad_y)
        roi.paste(255, (rx0, ry0, rx1, ry1))
    roi = roi.filter(ImageFilter.GaussianBlur(radius=2.0))
    return ImageChops.multiply(local_fg, roi)


def mask_via_local_sky(fitted: Image.Image, force: bool = False) -> Image.Image:
    """
    Fallback 100% offline (somente Pillow): separa elementos sólidos (montanhas,
    árvores, prédios, silhuetas) que sobem contra um céu ou fundo superior mais suave.
    """
    full_w, full_h = fitted.size
    work_w = 480
    work_h = max(120, int(round(full_h * work_w / full_w)))
    small = fitted.resize((work_w, work_h), Image.Resampling.LANCZOS)

    # Verifica se há bordas reais na região superior/central (rejeita wallpapers puramente borrados)
    edges = small.convert('L').filter(ImageFilter.FIND_EDGES)
    # Zera as bordas externas de 2px que o FIND_EDGES pinta de branco (evita listras laterais!)
    epx = edges.load()
    for x in range(work_w):
        epx[x, 0] = epx[x, 1] = epx[x, work_h - 1] = epx[x, work_h - 2] = 0
    for y in range(work_h):
        epx[0, y] = epx[1, y] = epx[work_w - 1, y] = epx[work_w - 2, y] = 0
    if not force:
        clock_band_edges = edges.crop((int(work_w * 0.15), int(work_h * 0.08), int(work_w * 0.85), int(work_h * 0.55)))
        edge_stat = ImageStat.Stat(clock_band_edges)
        if edge_stat.mean[0] < 4.5 and edge_stat.stddev[0] < 8.0:
            return Image.new('L', (full_w, full_h), 0)

    smooth = small.filter(ImageFilter.GaussianBlur(radius=1.0))
    px = smooth.load()

    # Perfil de cor do céu na borda superior (média por coluna suavizada)
    top_rows = max(3, int(work_h * 0.04))
    col_sky = []
    for x in range(work_w):
        sr = sg = sb = 0
        for y in range(top_rows):
            r, g, b = px[x, y]
            sr += r; sg += g; sb += b
        col_sky.append((sr / top_rows, sg / top_rows, sb / top_rows))

    # BFS a partir da borda superior marcando o céu / fundo
    sky = bytearray(work_w * work_h)
    q = collections.deque()
    for x in range(work_w):
        sky[x] = 1
        q.append((x, 0))

    max_sky_y = int(work_h * 0.72)
    while q:
        x, y = q.popleft()
        r0, g0, b0 = px[x, y]
        sr, sg, sb = col_sky[x]
        for dx, dy in ((-1, 0), (1, 0), (0, 1), (0, -1)):
            nx, ny = x + dx, y + dy
            if nx < 0 or nx >= work_w or ny < 0 or ny >= max_sky_y:
                continue
            idx = ny * work_w + nx
            if sky[idx]:
                continue
            r1, g1, b1 = px[nx, ny]
            # Diferença local (vizinho) e em relação ao gradiente superior
            step_d = abs(r1 - r0) + abs(g1 - g0) + abs(b1 - b0)
            sky_d = abs(r1 - sr) + abs(g1 - sg) + abs(b1 - sb)
            edge_v = epx[nx, ny]
            # Tolerância progressiva para gradientes de céu, parando em bordas reais
            if edge_v < 26 and step_d < 34 and sky_d < 135:
                sky[idx] = 1
                q.append((nx, ny))

    # Mantém apenas primeiro plano conectado à metade inferior (evita nuvens isoladas!)
    fg = bytearray(work_w * work_h)
    q2 = collections.deque()
    start_y = int(work_h * 0.68)
    for x in range(work_w):
        idx = start_y * work_w + x
        if not sky[idx]:
            fg[idx] = 255
            q2.append((x, start_y))
    while q2:
        x, y = q2.popleft()
        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            nx, ny = x + dx, y + dy
            if nx < 0 or nx >= work_w or ny < 0 or ny >= work_h:
                continue
            idx = ny * work_w + nx
            if fg[idx] or sky[idx]:
                continue
            fg[idx] = 255
            q2.append((nx, ny))

    mask_small = Image.frombytes('L', (work_w, work_h), bytes(fg))
    # Limpeza suave e anti-aliasing
    mask_small = mask_small.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
    mask_small = mask_small.filter(ImageFilter.GaussianBlur(radius=1.0))
    return mask_small.resize((full_w, full_h), Image.Resampling.BICUBIC)


def evaluate_clock_overlap(mask: Image.Image) -> float:
    w, h = mask.size
    band = mask.crop((int(w * 0.15), int(h * 0.06), int(w * 0.85), int(h * 0.62)))
    hist = band.histogram()
    total = sum(hist)
    if total <= 0:
        return 0.0
    opaque = sum(hist[128:])
    return opaque / total


def compute_smart_placement(fitted: Image.Image, mask: Image.Image, stretch_pct: int = 175) -> dict:
    """
    Calcula (cx, topY, scale) com geometria EXATA igual ao drawDepthClock em PangoCairo:
    - Mantém o relógio ancorado no centro / sobre o pico (nunca foge para as bordas).
    - Garante a data e os 55% superiores dos dígitos 100% legíveis.
    - Encaixa os 45% inferiores dos dígitos REALMENTE atrás do pico/elemento (ideal: 25%..42%),
      exatamente no estilo iOS / Xiaomi Depth Effect.
    """
    full_w, full_h = fitted.size
    gw, gh = 240, 135
    m_small = mask.resize((gw, gh), Image.Resampling.BILINEAR)
    l_small = fitted.convert('L').resize((gw, gh), Image.Resampling.BILINEAR)
    mpx = m_small.load()
    lpx = l_small.load()

    fg_int = [[0] * (gw + 1) for _ in range(gh + 1)]
    hi_int = [[0] * (gw + 1) for _ in range(gh + 1)]
    for y in range(gh):
        rf = rh = 0
        row_f = fg_int[y + 1]
        prev_f = fg_int[y]
        row_h = hi_int[y + 1]
        prev_h = hi_int[y]
        for x in range(gw):
            is_fg = 1 if mpx[x, y] >= 128 else 0
            is_hi = 1 if (not is_fg and lpx[x, y] >= 225) else 0
            rf += is_fg
            rh += is_hi
            row_f[x + 1] = prev_f[x + 1] + rf
            row_h[x + 1] = prev_h[x + 1] + rh

    def rect_frac(tbl, x0, y0, x1, y1):
        ix0 = max(0, min(gw, int(round(x0 * gw))))
        iy0 = max(0, min(gh, int(round(y0 * gh))))
        ix1 = max(ix0 + 1, min(gw, int(round(x1 * gw))))
        iy1 = max(iy0 + 1, min(gh, int(round(y1 * gh))))
        area = (ix1 - ix0) * (iy1 - iy0)
        if area <= 0:
            return 0.0
        s = tbl[iy1][ix1] - tbl[iy0][ix1] - tbl[iy1][ix0] + tbl[iy0][ix0]
        return s / area

    stretch_y = max(1.0, min(2.4, stretch_pct / 100.0))
    aspect = full_w / max(1.0, float(full_h))

    best = None
    best_score = -1e9

    # Fica sempre próximo ao centro/pico (nunca foge para os cantos vazios!)
    cx_candidates = [0.50, 0.46, 0.54, 0.42, 0.58]
    scale_candidates = [1.05, 0.96, 0.86]

    for scale in scale_candidates:
        # Mesma fórmula exata de drawDepthClock() em depthClockCore.js:
        # baseSize = clamp(88..260, h * 0.215 * scale)
        base_px = max(88.0, min(260.0, full_h * 0.215 * scale))
        # Aptos Narrow Bold: ink.height ≈ 0.67 * baseSize, width("09:40") ≈ 2.25 * baseSize
        date_h = (base_px * 0.21) / full_h
        digits_h = (base_px * 0.67 * stretch_y) / full_h
        w_frac = (base_px * 2.25) / full_w
        total_h = date_h + digits_h

        for cx in cx_candidates:
            x0 = cx - w_frac / 2.0
            x1 = cx + w_frac / 2.0
            if x0 < 0.12 or x1 > 0.88:
                continue

            # Varre verticalmente de y=0.06 até y=0.52 para achar o encaixe perfeito no pico!
            for si in range(36):
                top_y = 0.06 + si * 0.013
                bot_y = top_y + total_h
                if bot_y > 0.78:
                    break

                dig_top = top_y + date_h
                dig_mid = dig_top + digits_h * 0.56

                date_occ = rect_frac(fg_int, x0 + w_frac * 0.12, top_y, x1 - w_frac * 0.12, dig_top)
                date_hi_occ = rect_frac(hi_int, x0 + w_frac * 0.12, top_y, x1 - w_frac * 0.12, dig_top)
                top_occ = rect_frac(fg_int, x0, dig_top, x1, dig_mid)
                bot_occ = rect_frac(fg_int, x0, dig_mid, x1, bot_y)
                # Verifica também se o pico entra de verdade na parte inferior central dos números
                bot_mid_occ = rect_frac(fg_int, x0 + w_frac * 0.15, dig_mid, x1 - w_frac * 0.15, bot_y)
                hi_occ = rect_frac(hi_int, x0, dig_top, x1, bot_y)

                # A data e os 56% superiores dos números têm que ficar legíveis!
                if date_occ > 0.03 or top_occ > 0.14:
                    continue
                # Nunca enterra quase tudo
                if bot_occ > 0.68:
                    continue

                score = 0.0
                # 1) Alvo principal iOS/Xiaomi: 24%..46% da metade inferior REALMENTE atrás do objeto!
                if 0.20 <= bot_occ <= 0.50:
                    score += 75.0 - abs(bot_occ - 0.34) * 110.0
                elif 0.08 <= bot_occ < 0.20:
                    score += 20.0 + bot_occ * 180.0
                elif bot_occ > 0.50:
                    score += 30.0 - (bot_occ - 0.50) * 120.0
                else:
                    score -= 20.0  # penaliza fugir do elemento!

                # Bônus se o elemento cruza o miolo inferior dos dígitos (efeito profundidade marcante)
                if bot_mid_occ >= 0.18:
                    score += 22.0

                # 2) Protege legibilidade da metade superior e da data
                score -= top_occ * 210.0
                score -= date_occ * 260.0
                score -= date_hi_occ * 48.0

                # 3) Penalidade leve para lua/sol brilhante nos números (desempata sem expulsar do centro)
                score -= hi_occ * 12.0

                # 4) Preferência forte por ficar centralizado e grande
                score -= abs(cx - 0.50) * 55.0
                score += scale * 12.0
                score -= max(0.0, top_y - 0.30) * 18.0

                if score > best_score:
                    best_score = score
                    best = {
                        'cx': round(cx, 3),
                        'topY': round(top_y, 3),
                        'scale': round(scale, 2),
                        'topOcc': round(top_occ, 3),
                        'botOcc': round(bot_occ, 3),
                    }

    if best is None:
        return {'cx': 0.5, 'topY': 0.08, 'scale': 1.0, 'topOcc': 0.0, 'botOcc': 0.0}
    return best


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--width', type=int, required=True)
    ap.add_argument('--height', type=int, required=True)
    ap.add_argument('--engine', default='auto', choices=['auto', 'gemini', 'local'])
    ap.add_argument('--stretch', type=int, default=175)
    args = ap.parse_args()

    out_dir = os.path.dirname(os.path.abspath(args.output))
    os.makedirs(out_dir, exist_ok=True)
    meta_path = args.output + '.json'

    try:
        src = load_wallpaper(args.input)
        fitted = ImageOps.fit(src, (args.width, args.height), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))

        mask = None
        used = 'none'

        if args.engine == 'auto':
            mask = mask_via_rembg(fitted)
            if mask is not None:
                used = 'rembg'
            if mask is None:
                mask = mask_via_gemini(fitted)
                if mask is not None:
                    used = 'gemini'
            if mask is None:
                mask = mask_via_local_sky(fitted)
                used = 'local'
        elif args.engine == 'gemini':
            mask = mask_via_gemini(fitted)
            used = 'gemini'
            if mask is None:
                mask = mask_via_local_sky(fitted)
                used = 'local'
        else:
            mask = mask_via_local_sky(fitted)
            used = 'local'

        coverage = evaluate_clock_overlap(mask)
        # Só ativa o efeito de profundidade se houver elemento real (nem vazio nem tela inteira sólida)
        has_subject = 0.012 <= coverage <= 0.85
        placement = {'cx': 0.5, 'topY': 0.075, 'scale': 1.0, 'topOcc': 0.0, 'botOcc': 0.0}

        if has_subject:
            placement = compute_smart_placement(fitted, mask, args.stretch)
            # Se mesmo na melhor posição o elemento não encostar na base (ou cobrir demais), não atrapalha
            if placement['botOcc'] < 0.02 and placement['topOcc'] > 0.14:
                has_subject = False

        if has_subject:
            # Zera transparência suavemente logo abaixo da base do relógio (zero overlap na Dock/rodapé!)
            w, h = fitted.size
            clock_bot = min(0.84, placement['topY'] + 0.38 * placement['scale'] + 0.06)
            cutoff_y = int(h * max(0.68, clock_bot))
            fade_h = max(1, int(h * 0.05))
            grad = Image.new('L', (1, h), 255)
            gpx = grad.load()
            for y in range(cutoff_y, h):
                if y < cutoff_y + fade_h:
                    gpx[0, y] = int(255 * (1.0 - (y - cutoff_y) / fade_h))
                else:
                    gpx[0, y] = 0
            grad = grad.resize((w, h))
            final_alpha = ImageChops.multiply(mask, grad)

            rgba = fitted.convert('RGBA')
            rgba.putalpha(final_alpha)
            tmp_out = f'{args.output}.{os.getpid()}.tmp.png'
            rgba.save(tmp_out, format='PNG', optimize=False, compress_level=3)
            os.replace(tmp_out, args.output)
        else:
            if os.path.exists(args.output):
                try:
                    os.remove(args.output)
                except OSError:
                    pass

        meta = {
            'ok': True,
            'hasSubject': has_subject,
            'engine': used,
            'coverage': round(coverage, 4),
            'placement': placement,
            'width': args.width,
            'height': args.height,
            'output': args.output if has_subject else '',
        }
        tmp_meta = f'{meta_path}.{os.getpid()}.tmp'
        with open(tmp_meta, 'w', encoding='utf-8') as f:
            json.dump(meta, f)
        os.replace(tmp_meta, meta_path)
        print(json.dumps(meta))
    except Exception as e:
        meta = {'ok': False, 'hasSubject': False, 'error': str(e)}
        print(json.dumps(meta))
        sys.exit(1)


if __name__ == '__main__':
    main()
