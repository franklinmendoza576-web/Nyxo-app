"""Motor ligero de texturas Liquid Glass negro obsidiana e iconos vectoriales."""

from __future__ import annotations

from functools import lru_cache
from typing import Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageTk


def nyxo_gradient_palette(count: int) -> list[str]:
    """Devuelve tonos hexagonales del gradiente Nyxo (cian hielo -> lavanda suave)."""
    n = max(1, int(count))
    c0 = (116, 232, 245)
    c1 = (181, 164, 248)
    colors: list[str] = []
    for i in range(n):
        t = i / max(1, n - 1)
        r = int(round(c0[0] * (1.0 - t) + c1[0] * t))
        g = int(round(c0[1] * (1.0 - t) + c1[1] * t))
        b = int(round(c0[2] * (1.0 - t) + c1[2] * t))
        colors.append(f"#{r:02x}{g:02x}{b:02x}")
    return colors


def make_backdrop_gradient(width: int, height: int) -> Image.Image:
    """Genera rapidamente un fondo negro obsidiana puro con sutil aura cian-lavanda de Nyxo."""
    w = max(64, int(width))
    h = max(64, int(height))
    grid = 64
    y = np.linspace(0.0, 1.0, grid, dtype=np.float32)[:, None]
    x = np.linspace(0.0, 1.0, grid, dtype=np.float32)[None, :]

    # Base negra profunda (#07080C -> #040507) con susurro cian y lavanda imperceptiblemente suave
    diag = np.clip(0.55 * y + 0.45 * x, 0.0, 1.0)
    glow_cyan = np.exp(-(((x - 0.14) ** 2) / 0.14 + ((y - 0.10) ** 2) / 0.14))
    glow_lav = np.exp(-(((x - 0.86) ** 2) / 0.16 + ((y - 0.14) ** 2) / 0.16))

    r = np.clip(8 * (1.0 - diag) + 4 * diag + glow_cyan * 4.5 + glow_lav * 6.5, 0, 255).astype(np.uint8)
    g = np.clip(9 * (1.0 - diag) + 5 * diag + glow_cyan * 8.5 + glow_lav * 5.0, 0, 255).astype(np.uint8)
    b = np.clip(13 * (1.0 - diag) + 7 * diag + glow_cyan * 10.0 + glow_lav * 10.5, 0, 255).astype(np.uint8)
    a = np.full((grid, grid), 255, dtype=np.uint8)

    arr = np.stack([r, g, b, a], axis=-1)
    return Image.fromarray(arr, "RGBA").resize((w, h), Image.Resampling.BILINEAR)


@lru_cache(maxsize=64)
def _build_glass_box_rgba(
    width: int,
    height: int,
    radius: int,
    fill_alpha: int,
    rim_alpha: int,
    shadow_alpha: int,
    tint_rgb: Tuple[int, int, int] = (245, 248, 255),
    pad: int = 12,
    uniform_center: bool = False,
) -> Image.Image:
    """Construye una lamina Liquid Glass con sombra suave, brillo interno y borde especular."""
    w = max(8, int(width))
    h = max(8, int(height))
    r = max(2, min(int(radius), w // 2, h // 2))
    cw, ch = w + pad * 2, h + pad * 2

    if shadow_alpha > 0:
        shadow = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shadow)
        sd.rounded_rectangle(
            [pad + 2, pad + 5, pad + w + 2, pad + h + 5],
            radius=r,
            fill=(0, 0, 0, shadow_alpha),
        )
        shadow = shadow.filter(ImageFilter.GaussianBlur(5))
    else:
        shadow = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))

    fill_layer = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    mask = Image.new("L", (cw, ch), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle([pad, pad, pad + w, pad + h], radius=r, fill=255)

    if uniform_center:
        solid = Image.new("RGBA", (cw, ch), (tint_rgb[0], tint_rgb[1], tint_rgb[2], fill_alpha))
        fill_layer.paste(solid, (0, 0), mask)
    else:
        g_arr = np.zeros((32, 32, 4), dtype=np.uint8)
        gy = np.linspace(0.0, 1.0, 32, dtype=np.float32)[:, None]
        gx = np.linspace(0.0, 1.0, 32, dtype=np.float32)[None, :]
        sheen = 1.0 - (0.55 * gy + 0.45 * gx)
        alpha_map = np.clip(fill_alpha + sheen * max(6, fill_alpha * 0.55), 0, 255).astype(np.uint8)
        g_arr[..., 0] = tint_rgb[0]
        g_arr[..., 1] = tint_rgb[1]
        g_arr[..., 2] = tint_rgb[2]
        g_arr[..., 3] = alpha_map
        sheen_img = Image.fromarray(g_arr, "RGBA").resize((cw, ch), Image.Resampling.BILINEAR)
        fill_layer.paste(sheen_img, (0, 0), mask)

    # Borde especular direccional (luz arriba-izquierda, suave abajo-derecha)
    rim_layer = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rim_layer)
    rd.rounded_rectangle([pad, pad, pad + w, pad + h], radius=r, outline=(255, 255, 255, 255), width=1)
    if w > 24 and h > 24:
        rd.rounded_rectangle(
            [pad + 1, pad + 1, pad + w - 1, pad + h - 1],
            radius=max(1, r - 1),
            outline=(255, 255, 255, 70),
            width=1,
        )

    rim_arr = np.array(rim_layer)
    ry = np.linspace(1.0, 0.25, ch, dtype=np.float32)[:, None]
    rx = np.linspace(1.0, 0.30, cw, dtype=np.float32)[None, :]
    edge_weight = np.clip(0.55 * ry + 0.45 * rx, 0.22, 1.0)
    rim_arr[..., 3] = np.clip(
        rim_arr[..., 3].astype(np.float32) * (rim_alpha / 255.0) * edge_weight, 0, 255
    ).astype(np.uint8)
    rim_layer = Image.fromarray(rim_arr, "RGBA")

    out = Image.alpha_composite(shadow, fill_layer)
    return Image.alpha_composite(out, rim_layer)


def composite_glass_panel(
    backdrop: Image.Image,
    x: int,
    y: int,
    width: int,
    height: int,
    radius: int = 22,
    fill_alpha: int = 20,
    rim_alpha: int = 125,
    shadow_alpha: int = 110,
    tint_rgb: Tuple[int, int, int] = (245, 248, 255),
    pad: int = 12,
    uniform_center: bool = False,
) -> Image.Image:
    """Compone una lamina Liquid Glass directamente sobre el fondo base para cero artefactos."""
    overlay = _build_glass_box_rgba(
        width=width,
        height=height,
        radius=radius,
        fill_alpha=fill_alpha,
        rim_alpha=rim_alpha,
        shadow_alpha=shadow_alpha,
        tint_rgb=tint_rgb,
        pad=pad,
        uniform_center=uniform_center,
    )
    bx0 = max(0, x - pad)
    by0 = max(0, y - pad)
    bx1 = min(backdrop.width, x + width + pad)
    by1 = min(backdrop.height, y + height + pad)
    crop = backdrop.crop((bx0, by0, bx1, by1)).convert("RGBA")

    ox = bx0 - (x - pad)
    oy = by0 - (y - pad)
    sub_overlay = overlay.crop((ox, oy, ox + crop.width, oy + crop.height))
    return Image.alpha_composite(crop, sub_overlay)


def draw_glass_pill_on_image(
    base_img: Image.Image,
    x: int,
    y: int,
    width: int,
    height: int,
    radius: int = 18,
    fill_alpha: int = 24,
    rim_alpha: int = 145,
    shadow_alpha: int = 85,
    tint_rgb: Tuple[int, int, int] = (245, 248, 255),
    pad: int = 10,
    uniform_center: bool = False,
) -> Image.Image:
    """Superpone una pildora o boton de vidrio liquido en una imagen existente."""
    overlay = _build_glass_box_rgba(
        width=width,
        height=height,
        radius=radius,
        fill_alpha=fill_alpha,
        rim_alpha=rim_alpha,
        shadow_alpha=shadow_alpha,
        tint_rgb=tint_rgb,
        pad=pad,
        uniform_center=uniform_center,
    )
    out = base_img.copy()
    out.alpha_composite(overlay, dest=(x - pad, y - pad))
    return out


@lru_cache(maxsize=256)
def render_vector_icon(
    name: str,
    size: int = 20,
    color: Tuple[int, int, int, int] = (255, 255, 255, 245),
) -> Image.Image:
    """Renderiza iconos minimalistas nítidos (2x supersampling) estilo Liquid Glass."""
    s = size * 2
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    stroke = max(2, round(s * 0.085))
    c = color

    if name == "play":
        pts = [(s * 0.34, s * 0.22), (s * 0.34, s * 0.78), (s * 0.78, s * 0.50)]
        d.polygon(pts, fill=c)
    elif name == "pause":
        w = max(3, int(s * 0.14))
        d.rounded_rectangle([s * 0.28, s * 0.22, s * 0.28 + w, s * 0.78], radius=w // 2, fill=c)
        d.rounded_rectangle([s * 0.72 - w, s * 0.22, s * 0.72, s * 0.78], radius=w // 2, fill=c)
    elif name == "prev":
        d.rounded_rectangle([s * 0.22, s * 0.26, s * 0.30, s * 0.74], radius=2, fill=c)
        d.polygon([(s * 0.74, s * 0.24), (s * 0.74, s * 0.76), (s * 0.34, s * 0.50)], fill=c)
    elif name == "next":
        d.rounded_rectangle([s * 0.70, s * 0.26, s * 0.78, s * 0.74], radius=2, fill=c)
        d.polygon([(s * 0.26, s * 0.24), (s * 0.26, s * 0.76), (s * 0.66, s * 0.50)], fill=c)
    elif name == "search":
        d.ellipse([s * 0.18, s * 0.18, s * 0.66, s * 0.66], outline=c, width=stroke)
        d.line([(s * 0.59, s * 0.59), (s * 0.82, s * 0.82)], fill=c, width=stroke)
    elif name in ("heart", "heart_outline"):
        r = s * 0.18
        lx, ly = s * 0.34, s * 0.36
        rx, ry = s * 0.66, s * 0.36
        if name == "heart":
            d.ellipse([lx - r, ly - r, lx + r, ly + r], fill=c)
            d.ellipse([rx - r, ry - r, rx + r, ry + r], fill=c)
            d.polygon(
                [
                    (lx - r * 0.96, ly + r * 0.25),
                    (rx + r * 0.96, ry + r * 0.25),
                    (s * 0.50, s * 0.80),
                ],
                fill=c,
            )
        else:
            d.arc([lx - r, ly - r, lx + r, ly + r], 150, 355, fill=c, width=stroke)
            d.arc([rx - r, ry - r, rx + r, ry + r], 185, 30, fill=c, width=stroke)
            d.line([(lx - r * 0.86, ly + r * 0.45), (s * 0.50, s * 0.80)], fill=c, width=stroke)
            d.line([(rx + r * 0.86, ry + r * 0.45), (s * 0.50, s * 0.80)], fill=c, width=stroke)
    elif name == "wifi":
        cx, cy = s * 0.50, s * 0.74
        for rad in (s * 0.20, s * 0.36, s * 0.52):
            d.arc([cx - rad, cy - rad, cx + rad, cy + rad], 222, 318, fill=c, width=stroke)
        dr = max(2, s * 0.06)
        d.ellipse([cx - dr, cy - dr, cx + dr, cy + dr], fill=c)
    elif name == "lock":
        d.arc([s * 0.32, s * 0.16, s * 0.68, s * 0.54], 180, 360, fill=c, width=stroke)
        d.line([(s * 0.32, s * 0.34), (s * 0.32, s * 0.46)], fill=c, width=stroke)
        d.line([(s * 0.68, s * 0.34), (s * 0.68, s * 0.46)], fill=c, width=stroke)
        d.rounded_rectangle([s * 0.24, s * 0.44, s * 0.76, s * 0.82], radius=int(s * 0.08), outline=c, width=stroke)
    elif name == "volume":
        d.polygon(
            [(s * 0.18, s * 0.40), (s * 0.34, s * 0.40), (s * 0.52, s * 0.24), (s * 0.52, s * 0.76), (s * 0.34, s * 0.60), (s * 0.18, s * 0.60)],
            fill=c,
        )
        d.arc([s * 0.46, s * 0.34, s * 0.68, s * 0.66], -52, 52, fill=c, width=stroke)
        d.arc([s * 0.52, s * 0.22, s * 0.84, s * 0.78], -55, 55, fill=c, width=stroke)
    elif name == "mute":
        d.polygon(
            [(s * 0.18, s * 0.40), (s * 0.34, s * 0.40), (s * 0.52, s * 0.24), (s * 0.52, s * 0.76), (s * 0.34, s * 0.60), (s * 0.18, s * 0.60)],
            fill=c,
        )
        d.line([(s * 0.62, s * 0.36), (s * 0.84, s * 0.64)], fill=c, width=stroke)
        d.line([(s * 0.84, s * 0.36), (s * 0.62, s * 0.64)], fill=c, width=stroke)
    elif name == "waveform":
        heights = (0.28, 0.52, 0.78, 0.44, 0.70, 0.36)
        xs = np.linspace(0.20, 0.80, len(heights))
        bw = max(2, int(s * 0.065))
        for x_pos, h_frac in zip(xs, heights):
            half = (s * h_frac) / 2.0
            d.rounded_rectangle(
                [s * x_pos - bw / 2, s * 0.50 - half, s * x_pos + bw / 2, s * 0.50 + half],
                radius=bw // 2,
                fill=c,
            )
    elif name == "download":
        d.line([(s * 0.50, s * 0.20), (s * 0.50, s * 0.64)], fill=c, width=stroke)
        d.line([(s * 0.32, s * 0.48), (s * 0.50, s * 0.66), (s * 0.68, s * 0.48)], fill=c, width=stroke)
        d.line([(s * 0.22, s * 0.78), (s * 0.78, s * 0.78)], fill=c, width=stroke)
    elif name == "check":
        d.line([(s * 0.22, s * 0.52), (s * 0.42, s * 0.72), (s * 0.78, s * 0.30)], fill=c, width=stroke)
    elif name == "shuffle":
        d.line([(s * 0.18, s * 0.32), (s * 0.42, s * 0.32), (s * 0.58, s * 0.68), (s * 0.80, s * 0.68)], fill=c, width=stroke)
        d.line([(s * 0.18, s * 0.68), (s * 0.42, s * 0.68), (s * 0.58, s * 0.32), (s * 0.80, s * 0.32)], fill=c, width=stroke)
        d.polygon([(s * 0.74, s * 0.22), (s * 0.86, s * 0.32), (s * 0.74, s * 0.42)], fill=c)
        d.polygon([(s * 0.74, s * 0.58), (s * 0.86, s * 0.68), (s * 0.74, s * 0.78)], fill=c)
    elif name == "repeat":
        d.rounded_rectangle([s * 0.20, s * 0.28, s * 0.80, s * 0.72], radius=int(s * 0.14), outline=c, width=stroke)
        d.polygon([(s * 0.66, s * 0.18), (s * 0.80, s * 0.28), (s * 0.66, s * 0.38)], fill=c)
    elif name == "music":
        d.ellipse([s * 0.22, s * 0.58, s * 0.46, s * 0.80], fill=c)
        d.ellipse([s * 0.56, s * 0.50, s * 0.80, s * 0.72], fill=c)
        d.rectangle([s * 0.40, s * 0.24, s * 0.46, s * 0.68], fill=c)
        d.rectangle([s * 0.74, s * 0.18, s * 0.80, s * 0.60], fill=c)
        d.polygon([(s * 0.40, s * 0.24), (s * 0.80, s * 0.16), (s * 0.80, s * 0.26), (s * 0.40, s * 0.34)], fill=c)
    elif name == "clock":
        d.ellipse([s * 0.18, s * 0.18, s * 0.82, s * 0.82], outline=c, width=stroke)
        d.line([(s * 0.50, s * 0.50), (s * 0.50, s * 0.30)], fill=c, width=stroke)
        d.line([(s * 0.50, s * 0.50), (s * 0.66, s * 0.58)], fill=c, width=stroke)
    elif name == "queue":
        for yy in (0.28, 0.50, 0.72):
            d.line([(s * 0.20, s * yy), (s * 0.80, s * yy)], fill=c, width=stroke)
    elif name == "plus":
        d.line([(s * 0.50, s * 0.22), (s * 0.50, s * 0.78)], fill=c, width=stroke)
        d.line([(s * 0.22, s * 0.50), (s * 0.78, s * 0.50)], fill=c, width=stroke)
    elif name == "folder":
        d.rounded_rectangle([s * 0.16, s * 0.28, s * 0.84, s * 0.78], radius=int(s * 0.08), outline=c, width=stroke)
        d.line([(s * 0.18, s * 0.38), (s * 0.82, s * 0.38)], fill=c, width=stroke)
    elif name == "refresh":
        d.arc([s * 0.20, s * 0.20, s * 0.80, s * 0.80], 35, 320, fill=c, width=stroke)
        d.polygon([(s * 0.72, s * 0.18), (s * 0.84, s * 0.34), (s * 0.64, s * 0.34)], fill=c)
    elif name == "close":
        d.line([(s * 0.26, s * 0.26), (s * 0.74, s * 0.74)], fill=c, width=stroke)
        d.line([(s * 0.74, s * 0.26), (s * 0.26, s * 0.74)], fill=c, width=stroke)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def make_glass_circle_photo(
    backdrop_slice: Image.Image,
    diameter: int,
    icon_name: str,
    icon_size: int = 18,
    fill_alpha: int = 28,
    rim_alpha: int = 165,
    tint_rgb: Tuple[int, int, int] = (245, 248, 255),
    icon_color: Tuple[int, int, int, int] = (255, 255, 255, 245),
    pad: int = 6,
) -> ImageTk.PhotoImage:
    """Crea un boton circular Liquid Glass ya compuesto con su fondo exacto."""
    comp = composite_glass_panel(
        backdrop_slice,
        x=pad,
        y=pad,
        width=diameter,
        height=diameter,
        radius=diameter // 2,
        fill_alpha=fill_alpha,
        rim_alpha=rim_alpha,
        shadow_alpha=85,
        tint_rgb=tint_rgb,
        pad=pad,
    )
    if icon_name:
        icon = render_vector_icon(icon_name, size=icon_size, color=icon_color)
        ix = (comp.width - icon_size) // 2
        iy = (comp.height - icon_size) // 2
        comp.alpha_composite(icon, dest=(ix, iy))
    return ImageTk.PhotoImage(comp)


def make_glass_pill_photo(
    backdrop_slice: Image.Image,
    width: int,
    height: int,
    radius: int = 14,
    fill_alpha: int = 24,
    rim_alpha: int = 145,
    tint_rgb: Tuple[int, int, int] = (245, 248, 255),
    pad: int = 6,
) -> ImageTk.PhotoImage:
    """Crea un boton/chip en forma de pildora Liquid Glass ya compuesto con su fondo."""
    comp = composite_glass_panel(
        backdrop_slice,
        x=pad,
        y=pad,
        width=width,
        height=height,
        radius=radius,
        fill_alpha=fill_alpha,
        rim_alpha=rim_alpha,
        shadow_alpha=60,
        tint_rgb=tint_rgb,
        pad=pad,
    )
    return ImageTk.PhotoImage(comp)
