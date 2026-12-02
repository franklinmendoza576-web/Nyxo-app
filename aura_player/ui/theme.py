"""Paleta Liquid Glass y cache ligero de portadas (PhotoImage)."""

from __future__ import annotations

import hashlib
import threading
from pathlib import Path
from typing import Callable, Optional

from PIL import Image, ImageDraw, ImageTk

from ..models import Track

COLORS = {
    "bg_fallback": "#050609",
    "glass_entry": "#181B22",
    "dialog_bg": "#08090D",
    "dialog_surface": "#11131A",
    "dialog_border": "#363D4E",
    "text_primary": "#FFFFFF",
    "text_secondary": "#B6C0D2",
    "text_muted": "#7A8498",
    "accent": "#7CE8F7",
    "accent_alt": "#B5A4F8",
    "offline": "#4ADE80",
    "online": "#7CE8F7",
    "live": "#FBBF24",
    "favorite": "#FB7185",
    "danger": "#F87171",
}

FONT_FAMILY = "Segoe UI"


def font(size: int = 12, weight: str = "normal") -> tuple[str, int, str] | tuple[str, int]:
    if weight == "bold":
        return (FONT_FAMILY, size, "bold")
    return (FONT_FAMILY, size)


def _rounded_image(img: Image.Image, size: int, radius: int) -> Image.Image:
    resized = img.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size, size), radius=radius, fill=255)
    resized.putalpha(mask)
    return resized


def _placeholder_image(seed_text: str, size: int = 48, is_live: bool = False) -> Image.Image:
    digest = hashlib.md5(seed_text.encode("utf-8", errors="ignore")).digest()
    palettes = [
        ((38, 92, 118), (94, 178, 208)),
        ((58, 72, 126), (138, 126, 212)),
        ((42, 108, 112), (112, 206, 218)),
        ((78, 64, 124), (168, 146, 232)),
        ((48, 86, 128), (126, 174, 224)),
        ((52, 98, 96), (104, 176, 168)),
    ]
    c1, c2 = palettes[digest[0] % len(palettes)]
    img = Image.new("RGBA", (size, size), (*c1, 255))
    draw = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(1, size - 1)
        r = int(c1[0] * (1 - t) + c2[0] * t)
        g = int(c1[1] * (1 - t) + c2[1] * t)
        b = int(c1[2] * (1 - t) + c2[2] * t)
        draw.line([(0, y), (size, y)], fill=(r, g, b, 255))

    cx, cy = size // 2, size // 2
    white = (255, 255, 255, 230)
    if is_live:
        for rad in (int(size * 0.14), int(size * 0.26), int(size * 0.37)):
            draw.arc([cx - rad, cy - rad, cx + rad, cy + rad], 210, 330, fill=white, width=max(2, size // 24))
            draw.arc([cx - rad, cy - rad, cx + rad, cy + rad], 30, 150, fill=white, width=max(2, size // 24))
        r_dot = max(3, size // 12)
        draw.ellipse([cx - r_dot, cy - r_dot, cx + r_dot, cy + r_dot], fill=white)
    else:
        stem_w = max(2, size // 16)
        head_r = max(4, size // 9)
        hx = int(size * 0.40)
        hy = int(size * 0.64)
        draw.ellipse([hx - head_r, hy - head_r, hx + head_r, hy + head_r], fill=white)
        draw.rectangle([hx + head_r - stem_w, int(size * 0.25), hx + head_r, hy], fill=white)
        draw.polygon(
            [
                (hx + head_r - stem_w, int(size * 0.25)),
                (int(size * 0.68), int(size * 0.32)),
                (int(size * 0.68), int(size * 0.42)),
                (hx + head_r - stem_w, int(size * 0.35)),
            ],
            fill=white,
        )

    return _rounded_image(img, size, radius=max(6, size // 6))


class CoverArtCache:
    """Cache en memoria de ImageTk.PhotoImage para portadas locales y remotas."""

    def __init__(self, offline_manager, ui_dispatch: Callable[[Callable[[], None]], None]) -> None:
        self._offline_manager = offline_manager
        self._ui_dispatch = ui_dispatch
        self._cache: dict[tuple[str, int], ImageTk.PhotoImage] = {}
        self._placeholders: dict[tuple[str, int], ImageTk.PhotoImage] = {}
        self._pending: set[str] = set()
        self._lock = threading.Lock()

    def get_image(
        self,
        track: Track,
        size: int = 44,
        allow_network: bool = False,
        on_ready: Optional[Callable[[], None]] = None,
    ) -> ImageTk.PhotoImage:
        key = (track.id, size)
        with self._lock:
            cached = self._cache.get(key)
            if cached is not None:
                return cached

        if track.cover_path and Path(track.cover_path).is_file():
            try:
                with Image.open(track.cover_path) as img:
                    rounded = _rounded_image(img, size, radius=max(6, size // 6))
                photo = ImageTk.PhotoImage(rounded)
                with self._lock:
                    self._cache[key] = photo
                return photo
            except Exception:
                pass

        with self._lock:
            ph_photo = self._placeholders.get(key)
        if ph_photo is None:
            ph = _placeholder_image(f"{track.artist}-{track.title}", size=size, is_live=track.is_live)
            ph_photo = ImageTk.PhotoImage(ph)
            with self._lock:
                self._placeholders[key] = ph_photo

        if allow_network and track.cover_url and on_ready is not None:
            with self._lock:
                already = track.id in self._pending
                if not already:
                    self._pending.add(track.id)
            if not already:
                threading.Thread(
                    target=self._fetch_remote_cover,
                    args=(track, size, on_ready),
                    daemon=True,
                    name=f"cover-{track.id[:12]}",
                ).start()

        return ph_photo

    def invalidate(self, track_id: str) -> None:
        with self._lock:
            for k in [k for k in self._cache if k[0] == track_id]:
                del self._cache[k]

    def _fetch_remote_cover(
        self,
        track: Track,
        size: int,
        on_ready: Callable[[], None],
    ) -> None:
        try:
            saved_path = self._offline_manager.cache_cover_from_url(track)
            if saved_path and Path(saved_path).is_file():
                # IMPORTANTE: PhotoImage debe crearse SOLO en el hilo principal de Tkinter
                self._ui_dispatch(
                    lambda p=saved_path: self._apply_cover_on_main_thread(track, size, p, on_ready)
                )
        except Exception:
            with self._lock:
                self._pending.discard(track.id)

    def _apply_cover_on_main_thread(
        self,
        track: Track,
        size: int,
        saved_path: str,
        on_ready: Callable[[], None],
    ) -> None:
        try:
            track.cover_path = saved_path
            with Image.open(saved_path) as img:
                rounded = _rounded_image(img, size, radius=max(6, size // 6))
            photo = ImageTk.PhotoImage(rounded)
            with self._lock:
                self._cache[(track.id, size)] = photo
            on_ready()
        except Exception:
            pass
        finally:
            with self._lock:
                self._pending.discard(track.id)
