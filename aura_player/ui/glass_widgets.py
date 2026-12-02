"""Componentes ultraligeros de interfaz Liquid Glass sobre tk.Canvas."""

from __future__ import annotations

import tkinter as tk
from typing import Callable, Optional

from PIL import Image, ImageDraw, ImageFilter, ImageTk

from ..models import Track
from .glass import render_vector_icon
from .theme import COLORS, CoverArtCache, font


def _make_capsule_thumb_photo(width: int = 30, height: int = 16) -> ImageTk.PhotoImage:
    """Genera el boton deslizante en capsula de vidrio liquido estilo macOS/iOS."""
    pad = 4
    cw, ch = width + pad * 2, height + pad * 2
    shadow = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle(
        [pad + 1, pad + 2, pad + width + 1, pad + height + 2],
        radius=height // 2,
        fill=(8, 12, 22, 85),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(2))

    pill = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    pd = ImageDraw.Draw(pill)
    pd.rounded_rectangle(
        [pad, pad, pad + width, pad + height],
        radius=height // 2,
        fill=(220, 245, 255, 86),
        outline=(226, 246, 255, 230),
        width=1,
    )
    # Reflejo superior interno
    pd.rounded_rectangle(
        [pad + 2, pad + 1, pad + width - 2, pad + height // 2],
        radius=max(2, height // 4),
        fill=(255, 255, 255, 55),
    )
    comp = Image.alpha_composite(shadow, pill)
    return ImageTk.PhotoImage(comp)


class GlassSlider(tk.Canvas):
    """Slider Liquid Glass ligero con riel translucido y capsula deslizante."""

    def __init__(
        self,
        master,
        width: int = 300,
        height: int = 24,
        from_: float = 0.0,
        to: float = 100.0,
        value: float = 0.0,
        thumb_width: int = 28,
        on_change: Optional[Callable[[float], None]] = None,
        on_commit: Optional[Callable[[float], None]] = None,
    ) -> None:
        super().__init__(
            master,
            width=width,
            height=height,
            bg=COLORS["bg_fallback"],
            highlightthickness=0,
            bd=0,
            cursor="hand2",
        )
        self._from = float(from_)
        self._to = float(to)
        self._value = float(value)
        self._thumb_w = thumb_width
        self._on_change = on_change
        self._on_commit = on_commit
        self._dragging = False

        self._backdrop_photo: Optional[ImageTk.PhotoImage] = None
        self._thumb_photo = _make_capsule_thumb_photo(width=thumb_width, height=14)

        self._bg_item = self.create_image(0, 0, anchor="nw")
        self._rail_bg = self.create_line(0, 0, 0, 0, fill="#2F3544", width=4, capstyle="round")
        self._rail_fg = self.create_line(0, 0, 0, 0, fill=COLORS["accent"], width=4, capstyle="round")
        self._thumb_item = self.create_image(0, 0, anchor="center", image=self._thumb_photo)

        self.bind("<Configure>", lambda _e: self._redraw())
        self.bind("<ButtonPress-1>", self._on_press)
        self.bind("<B1-Motion>", self._on_motion)
        self.bind("<ButtonRelease-1>", self._on_release)

    def set_backdrop(self, cropped_img: Image.Image) -> None:
        self._backdrop_photo = ImageTk.PhotoImage(cropped_img)
        self.itemconfig(self._bg_item, image=self._backdrop_photo)
        self._redraw()

    def configure_range(self, from_: float, to: float) -> None:
        self._from = float(from_)
        self._to = max(self._from + 1e-6, float(to))
        self._redraw()

    def set(self, value: float) -> None:
        self._value = max(self._from, min(self._to, float(value)))
        self._redraw()

    def get(self) -> float:
        return self._value

    def _x_to_val(self, x: float) -> float:
        w = max(40, self.winfo_width())
        pad = self._thumb_w // 2 + 4
        span = max(1.0, w - pad * 2)
        frac = max(0.0, min(1.0, (x - pad) / span))
        return self._from + frac * (self._to - self._from)

    def _on_press(self, event) -> None:
        self._dragging = True
        val = self._x_to_val(event.x)
        self.set(val)
        if self._on_change:
            self._on_change(val)

    def _on_motion(self, event) -> None:
        if not self._dragging:
            return
        val = self._x_to_val(event.x)
        self.set(val)
        if self._on_change:
            self._on_change(val)

    def _on_release(self, event) -> None:
        if not self._dragging:
            return
        val = self._x_to_val(event.x)
        self._dragging = False
        self.set(val)
        if self._on_commit:
            self._on_commit(val)

    def _redraw(self) -> None:
        w = self.winfo_width()
        h = self.winfo_height()
        if w <= 10 or h <= 4:
            return
        cy = h // 2
        pad = self._thumb_w // 2 + 4
        x0 = pad
        x1 = max(x0 + 4, w - pad)
        frac = (self._value - self._from) / max(1e-6, self._to - self._from)
        frac = max(0.0, min(1.0, frac))
        cx = x0 + frac * (x1 - x0)

        self.coords(self._rail_bg, x0, cy, x1, cy)
        self.coords(self._rail_fg, x0, cy, max(x0, cx), cy)
        self.coords(self._thumb_item, cx, cy)


class GlassTrackList(tk.Canvas):
    """Lista virtualizada en un solo Canvas para 0 lag y estilo Liquid Glass real."""

    ROW_H = 66
    PAD_X = 8

    def __init__(
        self,
        master,
        cover_cache: CoverArtCache,
        on_play: Callable[[Track, list[Track]], None],
        on_toggle_favorite: Callable[[Track], None],
        on_download_offline: Optional[Callable[[Track], None]] = None,
        on_add_to_playlist: Optional[Callable[[Track], None]] = None,
        on_remove: Optional[Callable[[Track], None]] = None,
    ) -> None:
        super().__init__(
            master,
            bg=COLORS["bg_fallback"],
            highlightthickness=0,
            bd=0,
        )
        self.cover_cache = cover_cache
        self.on_play = on_play
        self.on_toggle_favorite = on_toggle_favorite
        self.on_download_offline = on_download_offline
        self.on_add_to_playlist = on_add_to_playlist
        self.on_remove = on_remove

        self._tracks: list[Track] = []
        self._current_track_id: Optional[str] = None
        self._is_playing: bool = False
        self._downloading_ids: set[str] = set()
        self._allow_network_covers: bool = False
        self._empty_title: str = "No hay canciones aqui"
        self._empty_subtitle: str = "Importa tus MP3 locales o explora online."

        self._scroll_y: float = 0.0
        self._hover_idx: int = -1
        self._hover_action: str = ""
        self._hit_boxes: list[tuple[int, tuple[int, int, int, int], dict[str, tuple[int, int, int, int]]]] = []
        self._dragging_scrollbar: bool = False
        self._sb_drag_start_y: float = 0.0
        self._sb_drag_start_scroll: float = 0.0

        self._backdrop_img: Optional[Image.Image] = None
        self._backdrop_photo: Optional[ImageTk.PhotoImage] = None
        self._row_hover_photo: Optional[ImageTk.PhotoImage] = None
        self._row_active_photo: Optional[ImageTk.PhotoImage] = None
        self._cached_row_w: int = 0

        self._bg_item = self.create_image(0, 0, anchor="nw", tags=("bg",))
        self._icons = self._build_icons()

        self.bind("<Configure>", self._on_configure)
        self.bind("<MouseWheel>", self._on_mousewheel)
        self.bind("<Motion>", self._on_motion)
        self.bind("<Leave>", self._on_leave)
        self.bind("<ButtonPress-1>", self._on_click)
        self.bind("<B1-Motion>", self._on_drag)
        self.bind("<ButtonRelease-1>", self._on_release)
        self.bind("<Double-Button-1>", self._on_double_click)

    @staticmethod
    def _build_icons() -> dict[str, ImageTk.PhotoImage]:
        specs = {
            "play": ("play", 15, (255, 255, 255, 245)),
            "pause": ("pause", 15, (255, 255, 255, 245)),
            "heart_on": ("heart", 17, (251, 113, 133, 255)),
            "heart_off": ("heart_outline", 17, (220, 227, 241, 210)),
            "download": ("download", 16, (255, 255, 255, 235)),
            "check": ("check", 16, (74, 222, 128, 255)),
            "plus": ("plus", 15, (220, 227, 241, 220)),
            "close": ("close", 14, (220, 227, 241, 195)),
            "music": ("music", 34, (255, 255, 255, 215)),
        }
        return {
            key: ImageTk.PhotoImage(render_vector_icon(icon_name, size=sz, color=col))
            for key, (icon_name, sz, col) in specs.items()
        }

    def set_backdrop(self, cropped_img: Image.Image) -> None:
        self._backdrop_img = cropped_img
        self._backdrop_photo = ImageTk.PhotoImage(cropped_img)
        self.itemconfig(self._bg_item, image=self._backdrop_photo)
        self._cached_row_w = 0
        self._redraw()

    def set_empty_message(self, title: str, subtitle: str) -> None:
        self._empty_title = title
        self._empty_subtitle = subtitle

    def set_tracks(
        self,
        tracks: list[Track],
        current_track_id: Optional[str] = None,
        is_playing: bool = False,
        downloading_ids: Optional[set[str]] = None,
        allow_network_covers: bool = False,
        preserve_scroll: bool = False,
    ) -> None:
        self._tracks = list(tracks)
        self._current_track_id = current_track_id
        self._is_playing = is_playing
        self._downloading_ids = set(downloading_ids or set())
        self._allow_network_covers = allow_network_covers
        if preserve_scroll:
            self._scroll_y = min(self._scroll_y, self._max_scroll())
        else:
            self._scroll_y = 0.0
            self._hover_idx = -1
            self._hover_action = ""
        self._redraw()

    def update_playback_highlight(
        self,
        current_track_id: Optional[str],
        is_playing: bool,
    ) -> None:
        if current_track_id == self._current_track_id and is_playing == self._is_playing:
            return
        self._current_track_id = current_track_id
        self._is_playing = is_playing
        self._redraw()

    def update_track_state(self, track: Track, is_downloading: bool = False) -> None:
        changed = False
        for i, existing in enumerate(self._tracks):
            if existing.id == track.id:
                self._tracks[i] = track
                changed = True
                break
        if is_downloading:
            self._downloading_ids.add(track.id)
        else:
            self._downloading_ids.discard(track.id)
        if changed:
            self._redraw()

    def _ensure_row_overlays(self, row_w: int) -> None:
        if row_w <= 20 or row_w == self._cached_row_w:
            return
        self._cached_row_w = row_w
        h = self.ROW_H - 6

        def make_tint(fill_alpha: int, rim_alpha: int, rim_rgb: tuple[int, int, int]) -> ImageTk.PhotoImage:
            img = Image.new("RGBA", (row_w, h), (0, 0, 0, 0))
            d = ImageDraw.Draw(img)
            d.rounded_rectangle([0, 0, row_w - 1, h - 1], radius=14, fill=(195, 232, 255, fill_alpha))
            d.rounded_rectangle([0, 0, row_w - 1, h - 1], radius=14, outline=(*rim_rgb, rim_alpha), width=1)
            return ImageTk.PhotoImage(img)

        self._row_hover_photo = make_tint(18, 105, (215, 232, 255))
        self._row_active_photo = make_tint(34, 175, (140, 224, 248))

    def _max_scroll(self) -> float:
        h = max(1, self.winfo_height())
        total = len(self._tracks) * self.ROW_H
        return max(0.0, float(total - h))

    def _on_configure(self, _event) -> None:
        self._scroll_y = min(self._scroll_y, self._max_scroll())
        self._redraw()

    def _on_mousewheel(self, event) -> None:
        if not self._tracks:
            return
        delta = -1 * (event.delta / 120.0) * 52.0
        self._scroll_y = max(0.0, min(self._max_scroll(), self._scroll_y + delta))
        self._redraw()

    def _hit_test(self, x: int, y: int) -> tuple[int, str]:
        for idx, row_box, actions in self._hit_boxes:
            for action, (x0, y0, x1, y1) in actions.items():
                if x0 <= x <= x1 and y0 <= y <= y1:
                    return idx, action
            rx0, ry0, rx1, ry1 = row_box
            if rx0 <= x <= rx1 and ry0 <= y <= ry1:
                return idx, "row"
        return -1, ""

    def _on_motion(self, event) -> None:
        if self._dragging_scrollbar:
            return
        idx, action = self._hit_test(event.x, event.y)
        self.configure(cursor="hand2" if idx >= 0 else "")
        if idx != self._hover_idx or action != self._hover_action:
            self._hover_idx = idx
            self._hover_action = action
            self._redraw()

    def _on_leave(self, _event) -> None:
        if self._hover_idx != -1:
            self._hover_idx = -1
            self._hover_action = ""
            self.configure(cursor="")
            self._redraw()

    def _on_click(self, event) -> None:
        # Verificar clic en barra de scroll
        w = self.winfo_width()
        h = self.winfo_height()
        max_s = self._max_scroll()
        if max_s > 0 and event.x >= w - 12:
            self._dragging_scrollbar = True
            self._sb_drag_start_y = float(event.y)
            self._sb_drag_start_scroll = self._scroll_y
            return

        idx, action = self._hit_test(event.x, event.y)
        if idx < 0 or idx >= len(self._tracks):
            return
        track = self._tracks[idx]
        if action in ("play", "play_left"):
            self.on_play(track, self._tracks)
        elif action == "fav":
            self.on_toggle_favorite(track)
        elif action == "dl" and self.on_download_offline:
            self.on_download_offline(track)
        elif action == "pl" and self.on_add_to_playlist and not track.is_live:
            self.on_add_to_playlist(track)
        elif action == "rm" and self.on_remove:
            self.on_remove(track)

    def _on_drag(self, event) -> None:
        if not self._dragging_scrollbar:
            return
        h = max(1, self.winfo_height())
        max_s = self._max_scroll()
        if max_s <= 0:
            return
        total_h = len(self._tracks) * self.ROW_H
        dy = float(event.y) - self._sb_drag_start_y
        ratio = total_h / max(1.0, float(h))
        self._scroll_y = max(0.0, min(max_s, self._sb_drag_start_scroll + dy * ratio))
        self._redraw()

    def _on_release(self, _event) -> None:
        self._dragging_scrollbar = False

    def _on_double_click(self, event) -> None:
        idx, action = self._hit_test(event.x, event.y)
        if idx < 0 or idx >= len(self._tracks):
            return
        if action == "row":
            self.on_play(self._tracks[idx], self._tracks)

    @staticmethod
    def _truncate(text: str, max_chars: int) -> str:
        if len(text) <= max_chars:
            return text
        return text[: max(1, max_chars - 1)] + "…"

    def _redraw(self) -> None:
        if not self.winfo_exists():
            return
        self.delete("fg")
        self._hit_boxes.clear()

        w = self.winfo_width()
        h = self.winfo_height()
        if w < 40 or h < 40:
            return

        if not self._tracks:
            cx, cy = w // 2, h // 2 - 12
            self.create_image(cx, cy - 38, image=self._icons["music"], tags=("fg",))
            self.create_text(
                cx,
                cy + 4,
                text=self._empty_title,
                font=font(15, "bold"),
                fill=COLORS["text_primary"],
                tags=("fg",),
            )
            self.create_text(
                cx,
                cy + 34,
                text=self._empty_subtitle,
                font=font(12),
                fill=COLORS["text_secondary"],
                width=min(520, w - 60),
                justify="center",
                tags=("fg",),
            )
            return

        row_w = max(200, w - self.PAD_X * 2 - 12)
        self._ensure_row_overlays(row_w)

        first = max(0, int(self._scroll_y // self.ROW_H))
        last = min(len(self._tracks), int((self._scroll_y + h) // self.ROW_H) + 2)

        for idx in range(first, last):
            track = self._tracks[idx]
            y_top = int(idx * self.ROW_H - self._scroll_y) + 2
            y_mid = y_top + (self.ROW_H - 6) // 2
            x0 = self.PAD_X
            x1 = x0 + row_w
            is_active = track.id == self._current_track_id
            is_hover = idx == self._hover_idx

            if is_active and self._row_active_photo:
                self.create_image(x0, y_top, anchor="nw", image=self._row_active_photo, tags=("fg",))
            elif is_hover and self._row_hover_photo:
                self.create_image(x0, y_top, anchor="nw", image=self._row_hover_photo, tags=("fg",))

            # Numero o estado reproduciendo
            if is_active:
                self.create_image(
                    x0 + 20,
                    y_mid,
                    image=self._icons["pause"] if self._is_playing else self._icons["play"],
                    tags=("fg",),
                )
            else:
                self.create_text(
                    x0 + 20,
                    y_mid,
                    text=str(idx + 1),
                    font=font(11, "bold"),
                    fill=COLORS["text_muted"],
                    tags=("fg",),
                )

            # Portada
            cover = self.cover_cache.get_image(
                track,
                size=42,
                allow_network=self._allow_network_covers,
                on_ready=self._redraw,
            )
            self.create_image(x0 + 58, y_mid, image=cover, tags=("fg",))

            # Acciones derechas (de derecha a izquierda)
            row_box = (x0, y_top, x1, y_top + self.ROW_H - 6)
            actions: dict[str, tuple[int, int, int, int]] = {}
            cur_x = x1 - 16

            def _draw_btn_hover(cx: int, act: str) -> None:
                if is_hover and self._hover_action == act:
                    self.create_oval(
                        cx - 14, y_mid - 14, cx + 14, y_mid + 14,
                        fill="#222938", outline=COLORS["accent"], width=1, tags=("fg",),
                    )

            if self.on_remove is not None:
                cx_btn = cur_x - 10
                _draw_btn_hover(cx_btn, "rm")
                self.create_image(cx_btn, y_mid, image=self._icons["close"], tags=("fg",))
                actions["rm"] = (cx_btn - 15, y_mid - 18, cx_btn + 15, y_mid + 18)
                cur_x -= 32

            if self.on_add_to_playlist is not None and not track.is_live:
                cx_btn = cur_x - 10
                _draw_btn_hover(cx_btn, "pl")
                self.create_image(cx_btn, y_mid, image=self._icons["plus"], tags=("fg",))
                actions["pl"] = (cx_btn - 15, y_mid - 18, cx_btn + 15, y_mid + 18)
                cur_x -= 32

            if self.on_download_offline is not None and not track.is_live:
                cx_btn = cur_x - 10
                is_dl = track.id in self._downloading_ids
                if is_dl:
                    self.create_text(
                        cx_btn - 2,
                        y_mid,
                        text="...",
                        font=font(12, "bold"),
                        fill=COLORS["online"],
                        tags=("fg",),
                    )
                else:
                    _draw_btn_hover(cx_btn, "dl")
                    icon_k = "check" if track.is_playable_offline() else "download"
                    self.create_image(cx_btn, y_mid, image=self._icons[icon_k], tags=("fg",))
                    actions["dl"] = (cx_btn - 15, y_mid - 18, cx_btn + 15, y_mid + 18)
                cur_x -= 34

            cx_fav = cur_x - 10
            _draw_btn_hover(cx_fav, "fav")
            fav_icon = "heart_on" if track.is_favorite else "heart_off"
            self.create_image(cx_fav, y_mid, image=self._icons[fav_icon], tags=("fg",))
            actions["fav"] = (cx_fav - 15, y_mid - 18, cx_fav + 15, y_mid + 18)
            cur_x -= 34

            cx_play = cur_x - 10
            _draw_btn_hover(cx_play, "play")
            play_icon = "pause" if (is_active and self._is_playing) else "play"
            self.create_image(cx_play, y_mid, image=self._icons[play_icon], tags=("fg",))
            actions["play"] = (cx_play - 16, y_mid - 18, cx_play + 16, y_mid + 18)
            # Permitir tambien reproducir con 1 clic sobre el indicador izquierdo / portada
            actions["play_left"] = (x0 + 6, y_top + 4, x0 + 82, y_top + self.ROW_H - 10)
            cur_x -= 38

            # Duracion
            self.create_text(
                cur_x,
                y_mid,
                text=track.display_duration(),
                anchor="e",
                font=font(11),
                fill=COLORS["text_secondary"],
                tags=("fg",),
            )
            cur_x -= 56

            # Badge de disponibilidad
            if track.is_live:
                b_txt, b_col = "En vivo", COLORS["live"]
            elif track.is_playable_offline():
                b_txt, b_col = "● Offline", COLORS["offline"]
            else:
                b_txt, b_col = "Online", COLORS["online"]

            self.create_text(
                cur_x,
                y_mid,
                text=b_txt,
                anchor="e",
                font=font(10, "bold"),
                fill=b_col,
                tags=("fg",),
            )
            cur_x -= 78

            # Titulo + Subtitulo
            text_x = x0 + 92
            max_px = max(80, cur_x - text_x)
            max_chars = max(10, int(max_px / 9.2))
            title_col = (
                COLORS["offline"]
                if (is_active and track.is_playable_offline())
                else (COLORS["accent"] if is_active else COLORS["text_primary"])
            )
            self.create_text(
                text_x,
                y_mid - 9,
                text=self._truncate(track.title, max_chars),
                anchor="w",
                font=font(12, "bold"),
                fill=title_col,
                tags=("fg",),
            )
            sub_parts = [track.artist]
            if track.album:
                sub_parts.append(track.album)
            elif track.genre:
                sub_parts.append(track.genre)
            self.create_text(
                text_x,
                y_mid + 10,
                text=self._truncate(" · ".join(sub_parts), max_chars + 6),
                anchor="w",
                font=font(10),
                fill=COLORS["text_secondary"],
                tags=("fg",),
            )

            self._hit_boxes.append((idx, row_box, actions))

        # Scrollbar minimalista de vidrio
        max_s = self._max_scroll()
        if max_s > 0:
            total_h = len(self._tracks) * self.ROW_H
            bar_h = max(28, int(h * (h / total_h)))
            bar_y = int((self._scroll_y / max_s) * max(1, h - bar_h))
            self.create_rectangle(
                w - 7,
                bar_y + 4,
                w - 3,
                bar_y + bar_h - 4,
                fill="#5A6070",
                outline="",
                tags=("fg",),
            )
