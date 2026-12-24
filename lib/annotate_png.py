#!/usr/bin/env python3
"""Composita anotações vetoriais, texto, numeração e censura (blur/pixelate) sobre PNG via stdin -> stdout."""
import io
import json
import math
import os
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

Image.MAX_IMAGE_PIXELS = 60_000_000

FONT_CANDIDATES = [
    "/usr/share/fonts/cantarell/Cantarell-Bold.otf",
    "/usr/share/fonts/abattis-cantarell-vf-fonts/Cantarell-VF.otf",
    "/usr/share/fonts/google-noto-vf/NotoSans[wght].ttf",
    "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/liberation-sans-fonts/LiberationSans-Bold.ttf",
]


def load_font(px_size: int):
    px = max(12, int(round(px_size)))
    for path in FONT_CANDIDATES:
        if os.path.isfile(path):
            try:
                return ImageFont.truetype(path, px)
            except Exception:
                pass
    return ImageFont.load_default()


def hex_to_rgba(hex_str: str, alpha: int = 255):
    s = (hex_str or "#ff453a").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return (255, 69, 58, alpha)
    try:
        return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16), alpha)
    except ValueError:
        return (255, 69, 58, alpha)


def draw_polyline(draw: ImageDraw.ImageDraw, pts, color, width: int):
    if len(pts) < 2:
        if len(pts) == 1:
            x, y = pts[0]
            r = max(1, width / 2)
            draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
        return
    draw.line(pts, fill=color, width=width, joint="curve")
    r = width / 2.0
    for x, y in (pts[0], pts[-1]):
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def draw_arrow(draw: ImageDraw.ImageDraw, x1, y1, x2, y2, color, width: int):
    dx = x2 - x1
    dy = y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 2:
        return
    ang = math.atan2(dy, dx)
    head_len = max(width * 3.8, min(dist * 0.42, width * 5.2 + 12))
    head_ang = math.radians(27)
    shaft_x2 = x2 - math.cos(ang) * (head_len * 0.68)
    shaft_y2 = y2 - math.sin(ang) * (head_len * 0.68)

    draw.line([(x1, y1), (shaft_x2, shaft_y2)], fill=color, width=width)
    r = width / 2.0
    draw.ellipse([x1 - r, y1 - r, x1 + r, y1 + r], fill=color)

    p1 = (x2, y2)
    p2 = (x2 - head_len * math.cos(ang - head_ang), y2 - head_len * math.sin(ang - head_ang))
    p3 = (x2 - head_len * math.cos(ang + head_ang), y2 - head_len * math.sin(ang + head_ang))
    draw.polygon([p1, p2, p3], fill=color)


def main():
    if len(sys.argv) < 2:
        sys.exit(2)
    arg = sys.argv[1]
    if arg.startswith("@"):
        with open(arg[1:], "r", encoding="utf-8") as fh:
            payload = json.load(fh)
    else:
        payload = json.loads(arg)
    raw = sys.stdin.buffer.read()
    if not raw:
        sys.exit(1)

    img = Image.open(io.BytesIO(raw)).convert("RGBA")
    img_w, img_h = img.size
    rect = payload.get("rect") or {}
    rw = max(1.0, float(rect.get("w") or img_w))
    rh = max(1.0, float(rect.get("h") or img_h))
    sx = img_w / rw
    sy = img_h / rh
    s = (sx + sy) * 0.5
    annots = payload.get("annotations") or []

    # 1) Primeiro aplica censura/desfoque (redact) diretamente nos pixels da imagem base
    for a in annots:
        if a.get("type") != "redact":
            continue
        x1 = max(0, min(img_w, int(round(float(a.get("x", 0)) * sx))))
        y1 = max(0, min(img_h, int(round(float(a.get("y", 0)) * sy))))
        x2 = max(0, min(img_w, int(round((float(a.get("x", 0)) + float(a.get("w", 0))) * sx))))
        y2 = max(0, min(img_h, int(round((float(a.get("y", 0)) + float(a.get("h", 0))) * sy))))
        if x2 - x1 < 4 or y2 - y1 < 4:
            continue
        region = img.crop((x1, y1, x2, y2))
        block = max(10, int(round(14 * s)))
        small_w = max(1, (x2 - x1) // block)
        small_h = max(1, (y2 - y1) // block)
        mosaic = region.resize((small_w, small_h), Image.Resampling.BILINEAR)
        mosaic = mosaic.resize((x2 - x1, y2 - y1), Image.Resampling.NEAREST)
        mosaic = mosaic.filter(ImageFilter.GaussianBlur(radius=max(1.2, 1.4 * s)))
        img.paste(mosaic, (x1, y1))

    # 2) Marca-texto em camada translúcida separada para não acumular opacidade nos cruzamentos
    hi_annots = [a for a in annots if a.get("type") == "highlight"]
    if hi_annots:
        for a in hi_annots:
            layer = Image.new("RGBA", (img_w, img_h), (0, 0, 0, 0))
            ld = ImageDraw.Draw(layer)
            pts = [(float(px) * sx, float(py) * sy) for px, py in (a.get("points") or [])]
            w = max(8, int(round(float(a.get("width", 4)) * 4.5 * s)))
            col = hex_to_rgba(a.get("color", "#ffd60a"), 104)
            draw_polyline(ld, pts, col, w)
            img = Image.alpha_composite(img, layer)

    # 3) Formas vetoriais, texto e números com supersampling 2x (bordas suaves anti-aliased)
    ss = 2 if (img_w * img_h <= 12_000_000) else 1
    ov = Image.new("RGBA", (img_w * ss, img_h * ss), (0, 0, 0, 0))
    od = ImageDraw.Draw(ov)

    for a in annots:
        t = a.get("type")
        if t in ("redact", "highlight"):
            continue
        col = hex_to_rgba(a.get("color", "#ff453a"), 255)
        w = max(2, int(round(float(a.get("width", 4)) * s * ss)))

        if t == "freehand":
            pts = [(float(px) * sx * ss, float(py) * sy * ss) for px, py in (a.get("points") or [])]
            draw_polyline(od, pts, col, w)

        elif t == "line":
            x1 = float(a.get("x1", 0)) * sx * ss
            y1 = float(a.get("y1", 0)) * sy * ss
            x2 = float(a.get("x2", 0)) * sx * ss
            y2 = float(a.get("y2", 0)) * sy * ss
            draw_polyline(od, [(x1, y1), (x2, y2)], col, w)

        elif t == "arrow":
            x1 = float(a.get("x1", 0)) * sx * ss
            y1 = float(a.get("y1", 0)) * sy * ss
            x2 = float(a.get("x2", 0)) * sx * ss
            y2 = float(a.get("y2", 0)) * sy * ss
            draw_arrow(od, x1, y1, x2, y2, col, w)

        elif t == "rect":
            x1 = float(a.get("x", 0)) * sx * ss
            y1 = float(a.get("y", 0)) * sy * ss
            x2 = (float(a.get("x", 0)) + float(a.get("w", 0))) * sx * ss
            y2 = (float(a.get("y", 0)) + float(a.get("h", 0))) * sy * ss
            if x2 > x1 + 1 and y2 > y1 + 1:
                rad = min(10 * s * ss, (x2 - x1) * 0.25, (y2 - y1) * 0.25)
                od.rounded_rectangle([x1, y1, x2, y2], radius=rad, outline=col, width=w)

        elif t == "ellipse":
            x1 = float(a.get("x", 0)) * sx * ss
            y1 = float(a.get("y", 0)) * sy * ss
            x2 = (float(a.get("x", 0)) + float(a.get("w", 0))) * sx * ss
            y2 = (float(a.get("y", 0)) + float(a.get("h", 0))) * sy * ss
            if x2 > x1 + 1 and y2 > y1 + 1:
                od.ellipse([x1, y1, x2, y2], outline=col, width=w)

        elif t == "step":
            cx = float(a.get("x", 0)) * sx * ss
            cy = float(a.get("y", 0)) * sy * ss
            num_txt = str(a.get("num", 1))
            rad = 15 * s * ss
            # Sombra sutil
            od.ellipse([cx - rad, cy - rad + 2 * ss, cx + rad, cy + rad + 2 * ss], fill=(0, 0, 0, 95))
            od.ellipse([cx - rad, cy - rad, cx + rad, cy + rad], fill=col, outline=(255, 255, 255, 245), width=max(2, int(2 * s * ss)))
            fnt = load_font(15 * s * ss)
            lum = 0.299 * col[0] + 0.587 * col[1] + 0.114 * col[2]
            fg = (18, 20, 24, 255) if lum > 175 else (255, 255, 255, 255)
            od.text((cx, cy), num_txt, font=fnt, fill=fg, anchor="mm")

        elif t == "text":
            txt = (a.get("text") or "").strip()
            if not txt:
                continue
            tx = float(a.get("x", 0)) * sx * ss
            ty = float(a.get("y", 0)) * sy * ss
            fsize = float(a.get("size", 20)) * s * ss
            fnt = load_font(fsize)
            bbox = od.textbbox((tx, ty), txt, font=fnt, anchor="lt")
            pad_x = 8 * s * ss
            pad_y = 4 * s * ss
            lum = 0.299 * col[0] + 0.587 * col[1] + 0.114 * col[2]
            pill_bg = (14, 16, 22, 178) if lum > 90 else (255, 255, 255, 210)
            od.rounded_rectangle(
                [bbox[0] - pad_x, bbox[1] - pad_y, bbox[2] + pad_x, bbox[3] + pad_y],
                radius=7 * s * ss,
                fill=pill_bg,
            )
            od.text((tx, ty), txt, font=fnt, fill=col, anchor="lt")

    if ss > 1:
        ov = ov.resize((img_w, img_h), Image.Resampling.LANCZOS)
    img = Image.alpha_composite(img, ov)

    out = io.BytesIO()
    img.save(out, format="PNG")
    sys.stdout.buffer.write(out.getvalue())


if __name__ == "__main__":
    main()
