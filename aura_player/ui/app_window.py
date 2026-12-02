"""Ventana principal Liquid Glass ultraligera de Nyxo."""

from __future__ import annotations

import queue
import random
import threading
import tkinter as tk
from tkinter import filedialog, messagebox
from typing import Callable, Optional

from PIL import Image, ImageTk

from ..audio_engine import AudioEngine
from ..config import APP_ICON_ICO, APP_ICON_PNG, APP_MARK_PNG, APP_NAME
from ..database import MusicDatabase
from ..models import DownloadProgress, Playlist, Track
from ..offline_manager import OfflineManager
from ..online_sources import OnlineCatalogService, OnlineSourceError, check_internet_available
from .dialogs import AddToPlaylistDialog, CreatePlaylistDialog
from .glass import (
    composite_glass_panel,
    draw_glass_pill_on_image,
    make_backdrop_gradient,
    make_glass_circle_photo,
    make_glass_pill_photo,
    nyxo_gradient_palette,
    render_vector_icon,
)
from .glass_widgets import GlassSlider, GlassTrackList
from .theme import COLORS, CoverArtCache, font


def _format_time(seconds: float) -> str:
    if seconds <= 0:
        return "00:00"
    total = int(seconds)
    mins, secs = divmod(total, 60)
    hours, mins = divmod(mins, 60)
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _format_bytes(num_bytes: int) -> str:
    if num_bytes < 1024 * 1024:
        return f"{max(0, num_bytes) // 1024} KB"
    return f"{num_bytes / (1024 * 1024):.1f} MB"


class AuraMusicApp(tk.Tk):
    """Reproductor de musica con interfaz Liquid Glass ultraligera y 0 lag."""

    AUDIUS_GENRES = (
        "Todos",
        "Electronic",
        "Hip-Hop/Rap",
        "Pop",
        "Rock",
        "Ambient",
        "Jazz",
        "Classical",
        "Latin",
    )
    RADIO_TAGS = (
        "Todas",
        "Lo-Fi",
        "Pop",
        "Rock",
        "Jazz",
        "Latin",
        "Electronic",
        "Chillout",
    )

    SEARCH_PLACEHOLDER = "Buscar canciones, artistas o generos..."

    def __init__(self, start_ui_loop: bool = True) -> None:
        super().__init__()
        self.title(f"{APP_NAME} · Reproductor Offline & Online")
        self.geometry("1180x760")
        self.minsize(960, 640)
        self.configure(bg=COLORS["bg_fallback"])

        # Servicios nucleo
        self.db = MusicDatabase()
        self.online_catalog = OnlineCatalogService(self.db)
        self.offline_manager = OfflineManager(
            self.db,
            stream_resolver=self.online_catalog.resolve_playable_stream,
        )
        self.engine = AudioEngine(
            on_track_end=self._on_engine_track_end,
            on_error=self._on_engine_error,
            stream_resolver=self.online_catalog.resolve_playable_stream,
            cache_lookup=self._lookup_cached_stream,
        )
        self.cover_cache = CoverArtCache(self.offline_manager, self._dispatch_ui)

        # Estado de vista y red
        self._current_view: str = "favorites"
        self._previous_view: str = "favorites"
        self._library_filter: str = "all"
        self._explore_source: str = "mix"
        self._explore_genre: str = "Todos"
        self._online_results: list[Track] = []
        self._search_history_tracks: list[Track] = []
        self._online_loading: bool = False
        self._online_error: str = ""
        self._autoplay: bool = self.db.get_setting("autoplay", "1") == "1"
        self._autoplay_fetching: bool = False
        self._autoplay_pending_play: bool = False

        self._offline_mode: bool = self.db.get_setting("offline_mode", "0") == "1"
        self._is_connected: Optional[bool] = False if self._offline_mode else None
        self._copy_local_imports: bool = self.db.get_setting("copy_local_imports", "0") == "1"

        # Estado de reproduccion
        self._shuffle: bool = self.db.get_setting("shuffle", "0") == "1"
        self._repeat_mode: str = self.db.get_setting("repeat_mode", "off")
        try:
            vol = float(self.db.get_setting("volume", "0.85"))
        except ValueError:
            vol = 0.85
        self._muted: bool = False
        self.engine.set_volume(vol)

        self._queue: list[Track] = []
        self._queue_index: int = -1
        self._downloading_ids: set[str] = set()
        self._is_seeking: bool = False
        self._playlist_scroll: int = 0
        self._search_after_id: Optional[str] = None
        self._suggest_after_id: Optional[str] = None
        self._blur_hide_after_id: Optional[str] = None
        self._suggest_seq: int = 0
        self._suggestions: list[dict] = []
        self._suggest_idx: int = -1
        self._suggest_hover_idx: int = -1
        self._suggest_visible: bool = False
        self._suggest_photo: Optional[ImageTk.PhotoImage] = None
        self._toast_after_id: Optional[str] = None
        self._tick_after_id: Optional[str] = None
        self._pump_after_id: Optional[str] = None
        self._resize_after_id: Optional[str] = None
        self._ui_queue: queue.SimpleQueue[Callable[[], None]] = queue.SimpleQueue()
        self._closing: bool = False

        # Estado visual y cache de sprites
        self._win_w: int = 1180
        self._win_h: int = 760
        self._composited_bg: Optional[Image.Image] = None
        self._bg_photo: Optional[ImageTk.PhotoImage] = None
        self._photo_refs: list[ImageTk.PhotoImage] = []
        self._static_icons: dict[str, ImageTk.PhotoImage] = {}
        self._canvas_buttons: dict[str, dict[str, object]] = {}
        self._hover_btn_key: Optional[str] = None
        self._toast_msg: str = ""
        self._toast_color: str = COLORS["text_primary"]
        self._dl_fraction: Optional[float] = None
        self._last_ui_state: str = "stopped"
        self._last_ui_track_id: Optional[str] = None
        self._had_search_text: bool = False

        self._build_canvas_and_widgets()
        self._bind_events()
        self._compose_scene(1180, 760)
        self._switch_view("favorites")

        self.protocol("WM_DELETE_WINDOW", self.on_closing)
        self._pump_after_id = self.after(30, self._pump_ui_queue)
        if start_ui_loop:
            self._tick_after_id = self.after(120, self._tick_ui)
            if not self._offline_mode:
                threading.Thread(
                    target=self.online_catalog.prewarm_connections,
                    daemon=True,
                    name="aura-net-warm",
                ).start()

    def _pump_ui_queue(self) -> None:
        self._pump_after_id = None
        if self._closing:
            return
        while not self._ui_queue.empty():
            try:
                fn = self._ui_queue.get_nowait()
                fn()
            except Exception:
                pass
        if not self._closing:
            self._pump_after_id = self.after(30, self._pump_ui_queue)

    def _dispatch_ui(self, fn: Callable[[], None]) -> None:
        if self._closing:
            return
        try:
            self._ui_queue.put_nowait(fn)
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Construccion minima de widgets (solo 5 widgets nativos!)
    # ------------------------------------------------------------------

    def _build_canvas_and_widgets(self) -> None:
        self.canvas = tk.Canvas(
            self,
            bg=COLORS["bg_fallback"],
            highlightthickness=0,
            bd=0,
        )
        self.canvas.pack(fill="both", expand=True)

        self._static_icons = {
            "search": ImageTk.PhotoImage(render_vector_icon("search", 18, (255, 255, 255, 235))),
            "close": ImageTk.PhotoImage(render_vector_icon("close", 14, (220, 227, 241, 210))),
            "heart": ImageTk.PhotoImage(render_vector_icon("heart", 16, (251, 113, 133, 255))),
            "heart_off": ImageTk.PhotoImage(render_vector_icon("heart_outline", 16, (220, 227, 241, 215))),
            "music": ImageTk.PhotoImage(render_vector_icon("music", 16, (255, 255, 255, 235))),
            "wifi": ImageTk.PhotoImage(render_vector_icon("wifi", 16, (255, 255, 255, 235))),
            "clock": ImageTk.PhotoImage(render_vector_icon("clock", 16, (255, 255, 255, 235))),
            "queue": ImageTk.PhotoImage(render_vector_icon("queue", 16, (255, 255, 255, 235))),
            "plus": ImageTk.PhotoImage(render_vector_icon("plus", 14, (255, 255, 255, 235))),
            "folder": ImageTk.PhotoImage(render_vector_icon("folder", 15, (255, 255, 255, 235))),
            "volume": ImageTk.PhotoImage(render_vector_icon("volume", 18, (255, 255, 255, 240))),
            "mute": ImageTk.PhotoImage(render_vector_icon("mute", 18, (252, 165, 165, 245))),
        }
        self._load_app_logos()

    def _load_app_logos(self) -> None:
        self._brand_logo_photo: Optional[ImageTk.PhotoImage] = None
        self._player_logo_photo: Optional[ImageTk.PhotoImage] = None
        self._window_icon_photo: Optional[ImageTk.PhotoImage] = None
        try:
            if APP_ICON_ICO.is_file():
                self.iconbitmap(default=str(APP_ICON_ICO))
        except Exception:
            pass
        try:
            if APP_ICON_PNG.is_file():
                with Image.open(APP_ICON_PNG) as logo_img:
                    rgba = logo_img.convert("RGBA")
                    self._window_icon_photo = ImageTk.PhotoImage(
                        rgba.resize((64, 64), Image.Resampling.LANCZOS)
                    )
                    self._player_logo_photo = ImageTk.PhotoImage(
                        rgba.resize((56, 56), Image.Resampling.LANCZOS)
                    )
                self.iconphoto(True, self._window_icon_photo)
            mark_path = APP_MARK_PNG if APP_MARK_PNG.is_file() else APP_ICON_PNG
            if mark_path.is_file():
                with Image.open(mark_path) as mark_img:
                    mark_rgba = mark_img.convert("RGBA")
                    self._brand_logo_photo = ImageTk.PhotoImage(
                        mark_rgba.resize((36, 36), Image.Resampling.LANCZOS)
                    )
        except Exception:
            pass

        # 1) Entrada de busqueda sin bordes integrada en la pildora de vidrio
        self.search_var = tk.StringVar(value="")
        self.search_entry = tk.Entry(
            self,
            textvariable=self.search_var,
            font=font(12),
            fg=COLORS["text_muted"],
            bg=COLORS["glass_entry"],
            insertbackground="#FFFFFF",
            relief="flat",
            bd=0,
            highlightthickness=0,
        )
        self.search_entry.insert(0, self.SEARCH_PLACEHOLDER)
        self.search_entry.bind("<FocusIn>", self._on_search_focus_in)
        self.search_entry.bind("<FocusOut>", self._on_search_focus_out)
        self.search_entry.bind("<KeyRelease>", self._on_search_key)
        self.search_entry.bind("<Return>", lambda _e: self._on_search_submit())
        self.search_entry.bind("<Down>", lambda _e: self._move_suggest_selection(1))
        self.search_entry.bind("<Up>", lambda _e: self._move_suggest_selection(-1))
        self.search_entry.bind("<Escape>", lambda _e: self._hide_suggestions())

        self._suggest_canvas = tk.Canvas(
            self,
            bg=COLORS["dialog_bg"],
            highlightthickness=0,
            bd=0,
            cursor="hand2",
        )
        self._suggest_canvas.bind("<Motion>", self._on_suggest_motion)
        self._suggest_canvas.bind("<Leave>", lambda _e: self._set_suggest_hover(-1))
        self._suggest_canvas.bind("<ButtonPress-1>", self._on_suggest_click)

        # 2) Lista virtualizada de pistas
        self.track_list = GlassTrackList(
            self,
            cover_cache=self.cover_cache,
            on_play=self._on_play_from_list,
            on_toggle_favorite=self._on_toggle_favorite,
            on_download_offline=self._on_download_offline,
            on_add_to_playlist=self._on_add_to_playlist_modal,
            on_remove=self._on_remove_track_from_view,
        )

        # 3) Slider de progreso estilo capsula Liquid Glass
        self.seek_slider = GlassSlider(
            self,
            width=360,
            height=22,
            from_=0.0,
            to=100.0,
            value=0.0,
            thumb_width=28,
            on_change=self._on_seek_drag,
            on_commit=self._on_seek_commit,
        )

        # 4) Slider de volumen estilo capsula Liquid Glass
        self.vol_slider = GlassSlider(
            self,
            width=110,
            height=22,
            from_=0.0,
            to=1.0,
            value=self.engine.get_snapshot().volume,
            thumb_width=24,
            on_change=self._on_volume_change,
            on_commit=self._on_volume_change,
        )

    def _bind_events(self) -> None:
        self.canvas.bind("<Configure>", self._on_canvas_configure)
        self.canvas.bind("<Motion>", self._on_canvas_motion)
        self.canvas.bind("<ButtonPress-1>", self._on_canvas_click)
        self.canvas.bind("<MouseWheel>", self._on_canvas_wheel)

        self.bind("<space>", self._handle_space_key)
        self.bind("<Left>", lambda e: self._seek_relative(-5.0, e))
        self.bind("<Right>", lambda e: self._seek_relative(5.0, e))
        self.bind("<Control-Left>", lambda _e: self.play_previous())
        self.bind("<Control-Right>", lambda _e: self.play_next(auto_advance=False))
        self.bind("<Up>", lambda e: self._adjust_volume(0.05, e))
        self.bind("<Down>", lambda e: self._adjust_volume(-0.05, e))

    # ------------------------------------------------------------------
    # Geometria y composicion Liquid Glass (solo al iniciar o redimensionar)
    # ------------------------------------------------------------------

    def _layout_metrics(self, w: int, h: int) -> dict[str, int]:
        m = 16
        g = 14
        bar_h = 94
        sw = 236
        sx, sy = m, m
        sh = max(320, h - bar_h - m * 2 - g)

        mx = sx + sw + g
        mw = max(460, w - mx - m)
        top_y = m
        top_h = 46

        cy = top_y + top_h + g
        ch = max(240, h - bar_h - cy - m - g)

        bx = m
        by = h - bar_h - m
        bw = max(600, w - m * 2)

        search_w = max(180, mw - 172)
        return {
            "w": w,
            "h": h,
            "sx": sx,
            "sy": sy,
            "sw": sw,
            "sh": sh,
            "mx": mx,
            "mw": mw,
            "top_y": top_y,
            "top_h": top_h,
            "search_w": search_w,
            "cx": mx,
            "cy": cy,
            "cw": mw,
            "ch": ch,
            "bx": bx,
            "by": by,
            "bw": bw,
            "bar_h": bar_h,
        }

    def _on_canvas_configure(self, event) -> None:
        w, h = int(event.width), int(event.height)
        if w < 200 or h < 200:
            return
        if w == self._win_w and h == self._win_h:
            return
        self._win_w, self._win_h = w, h
        if self._resize_after_id:
            self.after_cancel(self._resize_after_id)
        self._resize_after_id = self.after(80, lambda: self._compose_scene(w, h))

    def _compose_scene(self, w: int, h: int) -> None:
        self._resize_after_id = None
        self._win_w, self._win_h = w, h
        m = self._layout_metrics(w, h)
        base = make_backdrop_gradient(w, h)

        # Paneles principales de vidrio liquido oscuro compuestos sobre fondo negro obsidiana
        panels = [
            (m["sx"], m["sy"], m["sw"], m["sh"], 22, 18, 130, 100),
            (m["cx"], m["cy"], m["cw"], m["ch"], 22, 16, 125, 100),
            (m["bx"], m["by"], m["bw"], m["bar_h"], 24, 24, 145, 110),
        ]
        for px, py, pw, ph, rad, fa, ra, sa in panels:
            comp = composite_glass_panel(
                base, px, py, pw, ph, radius=rad, fill_alpha=fa, rim_alpha=ra, shadow_alpha=sa, pad=12
            )
            base.paste(comp, (max(0, px - 12), max(0, py - 12)))

        # Pildora de busqueda Liquid Glass (centro uniforme para fundir el Entry sin corte visual)
        base = draw_glass_pill_on_image(
            base,
            m["mx"],
            m["top_y"] + 1,
            m["search_w"],
            44,
            radius=22,
            fill_alpha=24,
            rim_alpha=155,
            shadow_alpha=85,
            uniform_center=True,
        )

        # Muestrear color promedio exacto del interior de la pildora para fundir el tk.Entry
        sx_sample = min(w - 1, m["mx"] + m["search_w"] // 2)
        sy_sample = min(h - 1, m["top_y"] + 22)
        sr, sg, sb, _ = base.getpixel((sx_sample, sy_sample))
        entry_bg = f"#{sr:02x}{sg:02x}{sb:02x}"
        self.search_entry.configure(bg=entry_bg)

        # Posicionar los 4 widgets hijos sobre sus coordenadas exactas
        self.search_entry.place(x=m["mx"] + 42, y=m["top_y"] + 12, width=max(120, m["search_w"] - 78), height=22)

        self._composited_bg = base
        self._bg_photo = ImageTk.PhotoImage(base)
        self._reposition_track_list()

        seek_w = max(190, min(460, m["bw"] - 670))
        seek_x = m["bx"] + m["bw"] // 2 - seek_w // 2
        seek_y = m["by"] + 60
        self.seek_slider.place(x=seek_x, y=seek_y, width=seek_w, height=22)
        self.seek_slider.set_backdrop(base.crop((seek_x, seek_y, seek_x + seek_w, seek_y + 22)))

        vol_w = 106
        vol_x = m["bx"] + m["bw"] - vol_w - 20
        vol_y = m["by"] + 37
        self.vol_slider.place(x=vol_x, y=vol_y, width=vol_w, height=22)
        self.vol_slider.set_backdrop(base.crop((vol_x, vol_y, vol_x + vol_w, vol_y + 22)))

        if self._suggest_visible and self._suggestions:
            self._render_suggestions_popup()

        self._redraw_chrome()

    def _reposition_track_list(self) -> None:
        if self._composited_bg is None:
            return
        m = self._layout_metrics(self._win_w, self._win_h)
        bottom_reserve = 44 if (self._toast_msg or self._dl_fraction is not None) else 12
        if self._current_view == "now_playing":
            left_w = max(270, min(350, int(m["cw"] * 0.40)))
            list_x = m["cx"] + 16 + left_w + 14
            list_y = m["cy"] + 102
            list_w = max(200, m["cw"] - left_w - 42)
            list_h = max(120, m["ch"] - 102 - bottom_reserve)
        else:
            sub_offset = 104
            list_x = m["cx"] + 10
            list_y = m["cy"] + sub_offset
            list_w = max(200, m["cw"] - 20)
            list_h = max(120, m["ch"] - sub_offset - bottom_reserve)
        self.track_list.place(x=list_x, y=list_y, width=list_w, height=list_h)
        self.track_list.set_backdrop(
            self._composited_bg.crop((list_x, list_y, list_x + list_w, list_y + list_h))
        )

    # ------------------------------------------------------------------
    # Dibujo de controles Liquid Glass en el Canvas raiz
    # ------------------------------------------------------------------

    def _add_circle_btn(
        self,
        key: str,
        cx: int,
        cy: int,
        diameter: int,
        icon_name: str,
        icon_size: int,
        command: Callable[[], None],
        active: bool = False,
        tint_rgb: tuple[int, int, int] = (255, 255, 255),
        dot_color: Optional[str] = None,
    ) -> None:
        if self._composited_bg is None:
            return
        pad = 6
        x0 = max(0, cx - diameter // 2 - pad)
        y0 = max(0, cy - diameter // 2 - pad)
        x1 = min(self._composited_bg.width, x0 + diameter + pad * 2)
        y1 = min(self._composited_bg.height, y0 + diameter + pad * 2)
        if x1 - x0 < diameter or y1 - y0 < diameter:
            return
        sl = self._composited_bg.crop((x0, y0, x1, y1))

        circle_tint = (155, 230, 250) if active else tint_rgb
        normal = make_glass_circle_photo(
            sl,
            diameter=diameter,
            icon_name=icon_name,
            icon_size=icon_size,
            fill_alpha=54 if active else 24,
            rim_alpha=205 if active else 145,
            tint_rgb=circle_tint,
            pad=pad,
        )
        hover = make_glass_circle_photo(
            sl,
            diameter=diameter,
            icon_name=icon_name,
            icon_size=icon_size,
            fill_alpha=72,
            rim_alpha=225,
            tint_rgb=(172, 224, 255),
            pad=pad,
        )
        self._photo_refs.extend([normal, hover])
        img_id = self.canvas.create_image(cx, cy, image=hover if self._hover_btn_key == key else normal, tags=("ui",))
        if dot_color:
            r = diameter // 2
            self.canvas.create_oval(
                cx + r - 9, cy - r + 1, cx + r - 1, cy - r + 9,
                fill=dot_color, outline="#FFFFFF", width=1, tags=("ui",),
            )
        r_hit = diameter // 2 + 2
        self._canvas_buttons[key] = {
            "bbox": (cx - r_hit, cy - r_hit, cx + r_hit, cy + r_hit),
            "img_id": img_id,
            "normal": normal,
            "hover": hover,
            "command": command,
        }

    def _add_pill_btn(
        self,
        key: str,
        x: int,
        y: int,
        w: int,
        h: int,
        text: str,
        command: Callable[[], None],
        active: bool = False,
        icon_key: Optional[str] = None,
        align_left: bool = False,
        font_size: int = 11,
        text_color: str = "#FFFFFF",
        radius: int = 14,
    ) -> None:
        if self._composited_bg is None:
            return
        pad = 6
        x0 = max(0, x - pad)
        y0 = max(0, y - pad)
        x1 = min(self._composited_bg.width, x + w + pad)
        y1 = min(self._composited_bg.height, y + h + pad)
        if x1 - x0 < w or y1 - y0 < h:
            return
        sl = self._composited_bg.crop((x0, y0, x1, y1))

        pill_tint = (158, 228, 252) if active else (240, 245, 255)
        normal = make_glass_pill_photo(
            sl, width=w, height=h, radius=radius,
            fill_alpha=48 if active else 22,
            rim_alpha=200 if active else 135,
            tint_rgb=pill_tint,
            pad=pad,
        )
        hover = make_glass_pill_photo(
            sl, width=w, height=h, radius=radius,
            fill_alpha=68,
            rim_alpha=220,
            tint_rgb=(184, 212, 255),
            pad=pad,
        )
        self._photo_refs.extend([normal, hover])
        img_id = self.canvas.create_image(
            x + w // 2, y + h // 2,
            image=hover if self._hover_btn_key == key else normal,
            tags=("ui",),
        )
        if align_left:
            tx = x + 14
            if icon_key and icon_key in self._static_icons:
                self.canvas.create_image(x + 20, y + h // 2, image=self._static_icons[icon_key], tags=("ui",))
                tx = x + 36
            self.canvas.create_text(
                tx, y + h // 2, text=text, anchor="w",
                font=font(font_size, "bold" if active else "normal"),
                fill=text_color, tags=("ui",),
            )
        else:
            self.canvas.create_text(
                x + w // 2, y + h // 2, text=text, anchor="center",
                font=font(font_size, "bold"),
                fill=text_color, tags=("ui",),
            )

        self._canvas_buttons[key] = {
            "bbox": (x, y, x + w, y + h),
            "img_id": img_id,
            "normal": normal,
            "hover": hover,
            "command": command,
        }

    def _redraw_chrome(self) -> None:
        if self._composited_bg is None or not self.winfo_exists():
            return
        self.canvas.delete("all")
        self._photo_refs.clear()
        self._canvas_buttons.clear()

        self.canvas.create_image(0, 0, anchor="nw", image=self._bg_photo)
        m = self._layout_metrics(self._win_w, self._win_h)

        # --- Sidebar ---
        sx, sy, sw, sh = m["sx"], m["sy"], m["sw"], m["sh"]
        if self._brand_logo_photo is not None:
            self.canvas.create_image(sx + 34, sy + 36, image=self._brand_logo_photo, tags=("ui",))
            brand_tx = sx + 60
        else:
            brand_tx = sx + 20
        self.canvas.create_text(
            brand_tx, sy + 26, text=APP_NAME, anchor="w",
            font=font(18, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )
        self.canvas.create_text(
            brand_tx, sy + 47, text="Offline & Online", anchor="w",
            font=font(10), fill=COLORS["accent"], tags=("ui",),
        )

        nav_specs = [
            ("now_playing", "Ahora suena", "music"),
            ("favorites", "Mis Favoritas", "heart"),
            ("library", "Biblioteca Offline", "folder"),
            ("explore", "Explorar Online", "wifi"),
            ("recent", "Recientes", "clock"),
            ("queue", "Cola actual", "queue"),
        ]
        ny = sy + 68
        for key, label, icon_k in nav_specs:
            self._add_pill_btn(
                f"nav:{key}", sx + 14, ny, sw - 28, 33,
                text=label,
                command=lambda k=key: self._switch_view(k),
                active=(self._current_view == key),
                icon_key=icon_k,
                align_left=True,
                font_size=11,
                radius=13,
            )
            ny += 37

        # Separador y Playlists
        div_y = ny + 6
        self.canvas.create_line(sx + 18, div_y, sx + sw - 18, div_y, fill="#9BA4B8", tags=("ui",))
        self.canvas.create_text(
            sx + 20, div_y + 20, text="PLAYLISTS", anchor="w",
            font=font(10, "bold"), fill=COLORS["text_muted"], tags=("ui",),
        )
        self._add_pill_btn(
            "pl:new", sx + sw - 82, div_y + 8, 66, 24,
            text="+ Nueva", command=self._open_create_playlist, font_size=10, radius=12,
        )

        playlists = self.db.list_playlists()
        pl_top = div_y + 40
        pl_bottom = sy + sh - 118
        max_pl_slots = max(1, (pl_bottom - pl_top) // 34)
        self._playlist_scroll = max(0, min(self._playlist_scroll, max(0, len(playlists) - max_pl_slots)))

        if not playlists:
            self.canvas.create_text(
                sx + 22, pl_top + 14, text="Sin playlists aun", anchor="w",
                font=font(10), fill=COLORS["text_muted"], tags=("ui",),
            )
        else:
            visible_pls = playlists[self._playlist_scroll : self._playlist_scroll + max_pl_slots]
            py = pl_top
            for pl in visible_pls:
                vkey = f"playlist:{pl.id}"
                label = f"{pl.name} ({pl.track_count})"
                if len(label) > 22:
                    label = label[:21] + "…"
                self._add_pill_btn(
                    vkey, sx + 14, py, sw - 28, 30,
                    text=label,
                    command=lambda k=vkey: self._switch_view(k),
                    active=(self._current_view == vkey),
                    icon_key="music",
                    align_left=True,
                    font_size=10,
                    radius=12,
                )
                py += 34

        # Botones inferiores de importacion y stats
        self._add_pill_btn(
            "imp:files", sx + 14, sy + sh - 108, sw - 28, 32,
            text="Agregar MP3 / Audio", command=self._import_files_dialog,
            icon_key="plus", align_left=True, font_size=10, radius=13,
        )
        self._add_pill_btn(
            "imp:folder", sx + 14, sy + sh - 68, sw - 28, 32,
            text="Importar carpeta", command=self._import_folder_dialog,
            icon_key="folder", align_left=True, font_size=10, radius=13,
        )

        stats = self.db.get_library_stats()
        self.canvas.create_text(
            sx + 18, sy + sh - 20,
            text=f"{stats['offline_tracks']} offline · {stats['favorite_tracks']} favoritas · {_format_bytes(stats['cache_bytes'])}",
            anchor="w", font=font(9), fill=COLORS["text_muted"], tags=("ui",),
        )

        # --- Topbar (Search Pill + 3 Circulos Liquid Glass como en tu imagen) ---
        mx, top_y, search_w = m["mx"], m["top_y"], m["search_w"]
        self.canvas.create_image(mx + 22, top_y + 23, image=self._static_icons["search"], tags=("ui",))
        self._canvas_buttons["search:go"] = {
            "bbox": (mx + 6, top_y + 6, mx + 38, top_y + 40),
            "img_id": 0, "normal": None, "hover": None,
            "command": self._on_search_submit,
        }

        clear_x = mx + search_w - 22
        if self._get_search_query():
            self.canvas.create_image(clear_x, top_y + 23, image=self._static_icons["close"], tags=("ui",))
            self._canvas_buttons["search:clear"] = {
                "bbox": (clear_x - 16, top_y + 6, clear_x + 16, top_y + 40),
                "img_id": 0, "normal": None, "hover": None,
                "command": self._clear_search,
            }

        cx_start = mx + search_w + 36
        # Circulo 1: Waveform / Cola
        self._add_circle_btn(
            "top:queue", cx_start, top_y + 23, 42, "waveform", 20,
            command=lambda: self._switch_view("queue"),
            active=(self._current_view == "queue"),
        )
        # Circulo 2: Candado / Modo Sin Internet
        self._add_circle_btn(
            "top:lock", cx_start + 54, top_y + 23, 42, "lock", 19,
            command=self._toggle_offline_mode,
            active=self._offline_mode,
            dot_color=COLORS["live"] if self._offline_mode else None,
        )
        # Circulo 3: Wi-Fi / Conectar & Explorar Online
        wifi_dot = (
            COLORS["live"]
            if self._offline_mode or self._is_connected is False
            else (COLORS["offline"] if self._is_connected else COLORS["online"])
        )
        self._add_circle_btn(
            "top:wifi", cx_start + 108, top_y + 23, 42, "wifi", 19,
            command=self._on_wifi_circle_click,
            active=(not self._offline_mode and self._current_view == "explore"),
            dot_color=wifi_dot,
        )

        # --- Encabezado y Subbarra del Panel Principal ---
        self._draw_main_header(m)

        # --- Barra de Reproduccion Inferior ---
        self._draw_player_chrome(m)

        # --- Banner de Toast / Progreso de Descarga ---
        self._draw_status_banner(m)

    def _draw_main_header(self, m: dict[str, int]) -> None:
        if self._current_view == "now_playing":
            self._draw_now_playing_stage(m)
            return

        cx, cy, cw = m["cx"], m["cy"], m["cw"]
        title, subtitle, header_btns, sub_chips = self._describe_current_view()

        self.canvas.create_text(
            cx + 22, cy + 26, text=title, anchor="w",
            font=font(18, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )
        self.canvas.create_text(
            cx + 22, cy + 48, text=subtitle, anchor="w",
            font=font(10), fill=COLORS["text_secondary"], tags=("ui",),
        )

        # Botones de accion derecha del header
        rx = cx + cw - 18
        for idx, (b_label, b_cmd, b_active) in enumerate(reversed(header_btns)):
            bw = max(86, len(b_label) * 7 + 26)
            bx = rx - bw
            self._add_pill_btn(
                f"hdr:{idx}", bx, cy + 16, bw, 32,
                text=b_label, command=b_cmd, active=b_active, font_size=10, radius=16,
            )
            rx = bx - 8

        # Chips / subfiltros
        fx = cx + 22
        fy = cy + 68
        for idx, (c_label, c_cmd, c_active, c_col) in enumerate(sub_chips):
            cw_chip = max(62, len(c_label) * 7 + 24)
            if fx + cw_chip > cx + cw - 18:
                break
            self._add_pill_btn(
                f"chip:{idx}", fx, fy, cw_chip, 26,
                text=c_label, command=c_cmd, active=c_active,
                font_size=10, text_color=c_col, radius=13,
            )
            fx += cw_chip + 8

    def _hero_stage_geometry(self, m: dict[str, int]) -> dict[str, int]:
        """Calcula coordenadas consistentes del Hero Stage para evitar superposiciones."""
        cx, cy, cw, ch = m["cx"], m["cy"], m["cw"], m["ch"]
        left_w = max(270, min(350, int(cw * 0.40)))
        hero_cx = cx + 16 + left_w // 2
        art_size = min(176, max(104, ch - 252))
        frame_pad = 10
        frame_s = art_size + frame_pad * 2
        fx0 = hero_cx - frame_s // 2
        fy0 = cy + 54
        text_y = fy0 + frame_s + 16
        btn_y = text_y + 54
        spec_max_h = 26
        spec_base_y = min(cy + ch - 18, text_y + 128)
        return {
            "left_w": left_w,
            "hero_cx": hero_cx,
            "art_size": art_size,
            "frame_s": frame_s,
            "fx0": fx0,
            "fy0": fy0,
            "text_y": text_y,
            "btn_y": btn_y,
            "spec_max_h": spec_max_h,
            "spec_base_y": spec_base_y,
        }

    def _draw_now_playing_stage(self, m: dict[str, int]) -> None:
        """Vista dividida estilo Spotify / YouTube Music: portada grande + cola 'A continuacion'."""
        cx, cy, cw, ch = m["cx"], m["cy"], m["cw"], m["ch"]
        self._hero_spec_ids: list[int] = []

        # Barra superior de la vista
        self._add_pill_btn(
            "np:back", cx + 20, cy + 16, 86, 30,
            text="← Volver", command=self._go_back_from_now_playing,
            font_size=10, radius=15,
        )
        self.canvas.create_text(
            cx + 120, cy + 31, text="Ahora suena", anchor="w",
            font=font(17, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )

        auto_lbl = "Autoplay: ON" if self._autoplay else "Autoplay: OFF"
        rx = cx + cw - 18
        if self._queue:
            bw_clr = 94
            self._add_pill_btn(
                "np:clear", rx - bw_clr, cy + 16, bw_clr, 30,
                text="Limpiar cola", command=self._clear_queue,
                font_size=10, radius=15,
            )
            rx -= bw_clr + 8
        bw_auto = 108
        self._add_pill_btn(
            "np:autoplay", rx - bw_auto, cy + 16, bw_auto, 30,
            text=auto_lbl, command=self._toggle_autoplay,
            active=self._autoplay, font_size=10,
            text_color=COLORS["offline"] if self._autoplay else COLORS["text_secondary"],
            radius=15,
        )

        # Columna izquierda: Hero Stage
        hg = self._hero_stage_geometry(m)
        left_w = hg["left_w"]
        hero_cx = hg["hero_cx"]
        art_size = hg["art_size"]

        snap = self.engine.get_snapshot()
        track = snap.track
        if track:
            cover = self.cover_cache.get_image(
                track, size=art_size, allow_network=not self._offline_mode,
                on_ready=self._redraw_chrome,
            )
            max_chars = max(22, int((left_w - 24) / 7.8))
            t_title = track.title if len(track.title) <= max_chars else track.title[: max_chars - 1] + "…"
            t_art = track.artist if len(track.artist) <= max_chars + 4 else track.artist[: max_chars + 3] + "…"
            if track.is_live:
                mode_txt, mode_col = "● RADIO EN VIVO", COLORS["live"]
            elif track.is_playable_offline():
                mode_txt, mode_col = "● LISTA SIN INTERNET", COLORS["offline"]
            elif self.offline_manager.get_stream_cache_path(track.id):
                mode_txt, mode_col = "● EN CACHE OFFLINE", COLORS["offline"]
            elif snap.state == "loading":
                mode_txt, mode_col = "● CARGANDO AUDIO...", COLORS["online"]
            else:
                mode_txt, mode_col = "● REPRODUCIENDO ONLINE", COLORS["online"]
        else:
            cover = (
                ImageTk.PhotoImage(
                    Image.open(APP_ICON_PNG).convert("RGBA").resize((art_size, art_size), Image.Resampling.LANCZOS)
                )
                if APP_ICON_PNG.is_file()
                else self.cover_cache.get_image(Track(id="_empty_", title=APP_NAME, artist="Offline"), size=art_size)
            )
            if APP_ICON_PNG.is_file():
                self._photo_refs.append(cover)
            t_title = "Elige una cancion"
            t_art = "Tus favoritas o busquedas online apareceran aqui"
            mode_txt = "● MODO OFFLINE ACTIVO" if self._offline_mode else "● LISTO PARA REPRODUCIR"
            mode_col = COLORS["live"] if self._offline_mode else COLORS["text_muted"]

        # Marco Liquid Glass alrededor de la portada grande
        frame_s = hg["frame_s"]
        fx0 = hg["fx0"]
        fy0 = hg["fy0"]
        if self._composited_bg is not None:
            pad_g = 8
            sx0 = max(0, fx0 - pad_g)
            sy0 = max(0, fy0 - pad_g)
            sx1 = min(self._composited_bg.width, fx0 + frame_s + pad_g)
            sy1 = min(self._composited_bg.height, fy0 + frame_s + pad_g)
            if sx1 - sx0 >= frame_s and sy1 - sy0 >= frame_s:
                sl = self._composited_bg.crop((sx0, sy0, sx1, sy1))
                glass_frame = make_glass_pill_photo(
                    sl, width=frame_s, height=frame_s, radius=24,
                    fill_alpha=24, rim_alpha=165, pad=pad_g,
                )
                self._photo_refs.append(glass_frame)
                self.canvas.create_image(hero_cx, fy0 + frame_s // 2, image=glass_frame, tags=("ui",))

        self.canvas.create_image(hero_cx, fy0 + frame_s // 2, image=cover, tags=("ui",))

        text_y = hg["text_y"]
        self.canvas.create_text(
            hero_cx, text_y, text=t_title, anchor="center",
            font=font(15, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )
        self.canvas.create_text(
            hero_cx, text_y + 21, text=t_art, anchor="center",
            font=font(11), fill=COLORS["text_secondary"], tags=("ui",),
        )
        self.canvas.create_text(
            hero_cx, text_y + 41, text=mode_txt, anchor="center",
            font=font(9, "bold"), fill=mode_col, tags=("ui",),
        )

        # Botones rapidos debajo de la portada
        btn_y = hg["btn_y"]
        if track:
            fav_lbl = "♥ Favorita" if track.is_favorite else "♡ Favorita"
            if track.is_live:
                self._add_pill_btn(
                    "hero:fav", hero_cx - 48, btn_y, 96, 30,
                    text=fav_lbl, command=self._toggle_current_favorite,
                    active=track.is_favorite, font_size=10,
                    text_color=COLORS["favorite"] if track.is_favorite else "#FFFFFF",
                    radius=15,
                )
            else:
                dl_lbl = "✓ Guardada" if track.is_playable_offline() else "⬇ Offline"
                start_bx = hero_cx - 138
                self._add_pill_btn(
                    "hero:fav", start_bx, btn_y, 90, 30,
                    text=fav_lbl, command=self._toggle_current_favorite,
                    active=track.is_favorite, font_size=10,
                    text_color=COLORS["favorite"] if track.is_favorite else "#FFFFFF",
                    radius=15,
                )
                self._add_pill_btn(
                    "hero:dl", start_bx + 96, btn_y, 92, 30,
                    text=dl_lbl, command=lambda t=track: self._on_download_offline(t),
                    active=track.is_playable_offline(), font_size=10,
                    text_color=COLORS["offline"] if track.is_playable_offline() else "#FFFFFF",
                    radius=15,
                )
                self._add_pill_btn(
                    "hero:pl", start_bx + 194, btn_y, 82, 30,
                    text="+ Lista", command=lambda t=track: self._on_add_to_playlist_modal(t),
                    font_size=10, radius=15,
                )

        # Espectro visual grande con gradiente cian-lavanda Nyxo y margen garantizado bajo botones
        spec_base_y = hg["spec_base_y"]
        if spec_base_y - (btn_y + 30) >= hg["spec_max_h"] + 12:
            bar_count = 16
            bar_cols = nyxo_gradient_palette(bar_count)
            total_sw = bar_count * 10 - 4
            sx0 = hero_cx - total_sw // 2
            for i in range(bar_count):
                bx_bar = sx0 + i * 10
                bid = self.canvas.create_line(
                    bx_bar, spec_base_y, bx_bar, spec_base_y - 5,
                    fill=bar_cols[i], width=5, capstyle="round", tags=("ui",),
                )
                self._hero_spec_ids.append(bid)

        # Columna derecha: A continuacion
        rx_col = cx + 16 + left_w + 18
        self.canvas.create_line(
            cx + 16 + left_w + 6, cy + 54, cx + 16 + left_w + 6, cy + ch - 20,
            fill="#282C36", tags=("ui",),
        )
        self.canvas.create_text(
            rx_col, cy + 72,
            text=f"A continuacion · {len(self._queue)} canciones",
            anchor="w", font=font(13, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )
        sub_q = (
            "Cola actual + canciones de tus busquedas (reproduccion continua)"
            if not self._offline_mode
            else "Cola offline disponible sin internet"
        )
        self.canvas.create_text(
            rx_col, cy + 91, text=sub_q, anchor="w",
            font=font(10), fill=COLORS["text_secondary"], tags=("ui",),
        )

    def _draw_player_chrome(self, m: dict[str, int]) -> None:
        bx, by, bw, bar_h = m["bx"], m["by"], m["bw"], m["bar_h"]
        snap = self.engine.get_snapshot()
        track = snap.track

        # Izquierda: portada + metadata + favorito
        if track:
            cover = self.cover_cache.get_image(
                track, size=54, allow_network=not self._offline_mode,
                on_ready=self._redraw_chrome,
            )
            max_c = 20 if bw < 1020 else 25
            t_title = track.title if len(track.title) <= max_c else track.title[: max_c - 1] + "…"
            t_art = track.artist if len(track.artist) <= max_c + 2 else track.artist[: max_c + 1] + "…"
            if track.is_live:
                mode_txt, mode_col = "● RADIO EN VIVO", COLORS["live"]
            elif track.is_playable_offline():
                mode_txt, mode_col = "● OFFLINE", COLORS["offline"]
            elif self.offline_manager.get_stream_cache_path(track.id):
                mode_txt, mode_col = "● EN CACHE OFFLINE", COLORS["offline"]
            else:
                mode_txt, mode_col = "● STREAMING", COLORS["online"]
        else:
            cover = (
                self._player_logo_photo
                if self._player_logo_photo is not None
                else self.cover_cache.get_image(Track(id="_empty_", title=APP_NAME, artist="Offline"), size=54)
            )
            t_title = "Sin reproduccion"
            t_art = "Favoritas u online"
            mode_txt = "● MODO OFFLINE ACTIVO" if self._offline_mode else "● LISTO"
            mode_col = COLORS["live"] if self._offline_mode else COLORS["text_muted"]

        self.canvas.create_image(bx + 44, by + bar_h // 2, image=cover, tags=("ui",))
        self.canvas.create_text(
            bx + 80, by + 26, text=t_title, anchor="w",
            font=font(12, "bold"), fill=COLORS["text_primary"], tags=("ui",),
        )
        self.canvas.create_text(
            bx + 80, by + 46, text=t_art, anchor="w",
            font=font(10), fill=COLORS["text_secondary"], tags=("ui",),
        )
        self.canvas.create_text(
            bx + 80, by + 65, text=mode_txt, anchor="w",
            font=font(9, "bold"), fill=mode_col, tags=("ui",),
        )
        self._canvas_buttons["np:open"] = {
            "bbox": (bx + 14, by + 12, bx + 236, by + bar_h - 12),
            "img_id": 0, "normal": None, "hover": None,
            "command": lambda: self._switch_view("now_playing"),
        }

        # Corazon de pista actual
        fav_x = bx + 258
        fav_y = by + bar_h // 2
        fav_icon = self._static_icons["heart" if (track and track.is_favorite) else "heart_off"]
        self.canvas.create_image(fav_x, fav_y, image=fav_icon, tags=("ui",))
        self._canvas_buttons["np:fav"] = {
            "bbox": (fav_x - 16, fav_y - 16, fav_x + 16, fav_y + 16),
            "img_id": 0, "normal": None, "hover": None,
            "command": self._toggle_current_favorite,
        }

        # Centro: botones circulares Liquid Glass
        center_x = bx + bw // 2
        cy = by + 30
        self._add_circle_btn(
            "ctl:shuffle", center_x - 102, cy, 32, "shuffle", 14,
            command=self._toggle_shuffle, active=self._shuffle,
        )
        self._add_circle_btn(
            "ctl:prev", center_x - 56, cy, 36, "prev", 16,
            command=self.play_previous,
        )
        play_icon = "pause" if snap.state == "playing" else "play"
        self._add_circle_btn(
            "ctl:play", center_x, cy, 44, play_icon, 20,
            command=self._toggle_play_pause, active=True,
        )
        self._add_circle_btn(
            "ctl:next", center_x + 56, cy, 36, "next", 16,
            command=lambda: self.play_next(auto_advance=False),
        )
        self._add_circle_btn(
            "ctl:repeat", center_x + 102, cy, 32, "repeat", 14,
            command=self._cycle_repeat, active=(self._repeat_mode != "off"),
            dot_color=COLORS["offline"] if self._repeat_mode == "all" else (
                COLORS["online"] if self._repeat_mode == "one" else None
            ),
        )

        # Etiquetas de tiempo alrededor del slider
        seek_w = max(190, min(460, bw - 670))
        seek_x = center_x - seek_w // 2
        pos_str = "EN VIVO" if (track and track.is_live) else _format_time(snap.position)
        dur_str = "∞" if (track and track.is_live) else _format_time(snap.duration)
        self._pos_text_id = self.canvas.create_text(
            seek_x - 8, by + 71, text=pos_str, anchor="e",
            font=font(10), fill=COLORS["text_secondary"], tags=("ui",),
        )
        self._dur_text_id = self.canvas.create_text(
            seek_x + seek_w + 8, by + 71, text=dur_str, anchor="w",
            font=font(10), fill=COLORS["text_secondary"], tags=("ui",),
        )

        # Derecha: espectro minimalista + silencio + volumen
        vol_w = 106
        vol_x = bx + bw - vol_w - 20
        mute_x = vol_x - 20
        mute_icon = self._static_icons["mute" if self._muted else "volume"]
        self.canvas.create_image(mute_x, by + 48, image=mute_icon, tags=("ui",))
        self._canvas_buttons["ctl:mute"] = {
            "bbox": (mute_x - 16, by + 32, mute_x + 16, by + 64),
            "img_id": 0, "normal": None, "hover": None,
            "command": self._toggle_mute,
        }

        spec_x = mute_x - 86
        mini_cols = nyxo_gradient_palette(10)
        self._spec_bar_ids: list[int] = []
        for i in range(10):
            x0 = spec_x + i * 6
            bar_id = self.canvas.create_line(
                x0, by + 58, x0, by + 54,
                fill=mini_cols[i], width=3, capstyle="round", tags=("ui",),
            )
            self._spec_bar_ids.append(bar_id)

    def _draw_status_banner(self, m: dict[str, int]) -> None:
        if not self._toast_msg and self._dl_fraction is None:
            return
        cx, cy, cw, ch = m["cx"], m["cy"], m["cw"], m["ch"]
        by = cy + ch - 22
        self.canvas.create_text(
            cx + 22, by, text=self._toast_msg, anchor="w",
            font=font(10, "bold"), fill=self._toast_color, tags=("ui",),
        )
        if self._dl_fraction is not None:
            bar_x1 = cx + cw - 22
            bar_x0 = bar_x1 - 160
            self.canvas.create_line(bar_x0, by, bar_x1, by, fill="#8C95A8", width=6, capstyle="round", tags=("ui",))
            fill_x = bar_x0 + max(4, int(160 * self._dl_fraction))
            self.canvas.create_line(bar_x0, by, fill_x, by, fill=COLORS["offline"], width=6, capstyle="round", tags=("ui",))

    # ------------------------------------------------------------------
    # Eventos del Canvas raiz (hover, clics, scroll en playlists)
    # ------------------------------------------------------------------

    def _on_canvas_motion(self, event) -> None:
        hit = None
        for key, info in self._canvas_buttons.items():
            x0, y0, x1, y1 = info["bbox"]  # type: ignore[misc]
            if x0 <= event.x <= x1 and y0 <= event.y <= y1:
                hit = key
                break

        self.canvas.configure(cursor="hand2" if hit else "")
        if hit == self._hover_btn_key:
            return

        if self._hover_btn_key and self._hover_btn_key in self._canvas_buttons:
            old = self._canvas_buttons[self._hover_btn_key]
            if old["img_id"] and old["normal"]:
                self.canvas.itemconfig(old["img_id"], image=old["normal"])

        self._hover_btn_key = hit
        if hit and hit in self._canvas_buttons:
            cur = self._canvas_buttons[hit]
            if cur["img_id"] and cur["hover"]:
                self.canvas.itemconfig(cur["img_id"], image=cur["hover"])

    def _on_canvas_click(self, event) -> None:
        self._hide_suggestions()
        self.canvas.focus_set()
        for key, info in list(self._canvas_buttons.items()):
            x0, y0, x1, y1 = info["bbox"]  # type: ignore[misc]
            if x0 <= event.x <= x1 and y0 <= event.y <= y1:
                cmd = info["command"]
                cmd()  # type: ignore[operator]
                return

    def _on_canvas_wheel(self, event) -> None:
        m = self._layout_metrics(self._win_w, self._win_h)
        if m["sx"] <= event.x <= m["sx"] + m["sw"] and event.y >= m["sy"] + 310:
            step = -1 if event.delta > 0 else 1
            self._playlist_scroll = max(0, self._playlist_scroll + step)
            self._redraw_chrome()

    # ------------------------------------------------------------------
    # Navegacion y descripcion de vistas
    # ------------------------------------------------------------------

    def _describe_current_view(self):
        query = self._get_search_query()
        header_btns: list[tuple[str, Callable[[], None], bool]] = []
        sub_chips: list[tuple[str, Callable[[], None], bool, str]] = []

        if self._current_view == "favorites":
            tracks = self.db.list_tracks(favorites_only=True, query=query)
            if self._offline_mode:
                tracks.sort(key=lambda t: (0 if t.is_playable_offline() else 1))
            off_cnt = sum(1 for t in tracks if t.is_playable_offline())
            header_btns.append(("▶ Reproducir", lambda t=tracks: self._play_list(t), True))
            header_btns.append(("Aleatorio", lambda t=tracks: self._play_list(t, shuffle=True), False))
            pending = [t for t in tracks if not t.is_live and not t.is_playable_offline() and t.stream_url]
            if pending and not self._offline_mode:
                header_btns.append((f"Bajar ({len(pending)})", lambda p=pending: self._download_batch(p), False))
            return (
                "♥  Mis Favoritas",
                f"{len(tracks)} favoritas · {off_cnt} listas sin internet",
                header_btns,
                sub_chips,
            )

        if self._current_view == "library":
            all_off = self.db.list_tracks(offline_only=True, query=query)
            if self._library_filter == "downloaded":
                cnt = sum(1 for t in all_off if t.source != "local")
            elif self._library_filter == "local":
                cnt = sum(1 for t in all_off if t.source == "local")
            else:
                cnt = len(all_off)
            header_btns.append(("▶ Reproducir", lambda: self._play_list(self._get_library_tracks()), True))
            header_btns.append(("+ Importar", self._import_files_dialog, False))
            for k, lbl in (("all", "Todas"), ("downloaded", "Descargadas"), ("local", "Locales")):
                sub_chips.append((lbl, lambda key=k: self._set_library_filter(key), self._library_filter == k, "#FFFFFF"))
            copy_lbl = "Copiar locales: SI" if self._copy_local_imports else "Copiar locales: NO"
            sub_chips.append((copy_lbl, self._toggle_copy_local_imports, self._copy_local_imports, COLORS["text_secondary"]))
            return (
                "Biblioteca Offline",
                f"{cnt} canciones guardadas · 100% disponibles sin internet",
                header_btns,
                sub_chips,
            )

        if self._current_view == "explore":
            if self._offline_mode:
                header_btns.append(("Conectar ahora", self._toggle_offline_mode, True))
                return (
                    "Explorar Online",
                    "Modo Sin Internet activo · Conectate cuando quieras ver nueva musica",
                    header_btns,
                    sub_chips,
                )
            header_btns.append(("Actualizar", lambda: self._load_online_catalog(query), False))
            for k, lbl in (
                ("mix", "Completas"),
                ("youtube", "YouTube"),
                ("audius", "Audius"),
                ("archive", "Archive.org"),
                ("radio", "Radios"),
            ):
                sub_chips.append((lbl, lambda src=k: self._set_explore_source(src), self._explore_source == k, "#FFFFFF"))
            if self._explore_source in ("audius", "radio"):
                genres = self.AUDIUS_GENRES[:5] if self._explore_source == "audius" else self.RADIO_TAGS[:5]
                for g in genres:
                    sub_chips.append((g, lambda gg=g: self._set_explore_genre(gg), self._explore_genre == g, COLORS["online"]))
            return (
                "Explorar Musica Online",
                "Canciones completas (sin limite de 30s) · Pulsa ♥ o ⬇ para guardar offline",
                header_btns,
                sub_chips,
            )

        if self._current_view == "recent":
            tracks = self.db.list_recent_tracks(limit=40)
            header_btns.append(("▶ Reproducir", lambda t=tracks: self._play_list(t), True))
            return ("Recientes", f"{len(tracks)} pistas reproducidas recientemente", header_btns, sub_chips)

        if self._current_view == "queue":
            if self._queue:
                header_btns.append(("Limpiar cola", self._clear_queue, False))
            return ("Cola de Reproduccion", f"{len(self._queue)} canciones en cola", header_btns, sub_chips)

        if self._current_view.startswith("playlist:"):
            pid = int(self._current_view.split(":", 1)[1])
            playlists = {p.id: p for p in self.db.list_playlists()}
            pl = playlists.get(pid)
            if pl:
                tracks = self.db.get_playlist_tracks(pid)
                header_btns.append(("▶ Reproducir", lambda t=tracks: self._play_list(t), True))
                header_btns.append(("Renombrar", lambda p=pl: self._rename_playlist_modal(p), False))
                header_btns.append(("Eliminar", lambda p=pl: self._delete_playlist_confirm(p), False))
                return (pl.name, f"{len(tracks)} canciones en la playlist", header_btns, sub_chips)

        return (APP_NAME, "", header_btns, sub_chips)

    def _switch_view(self, view_key: str) -> None:
        self._hide_suggestions()
        if view_key != "now_playing":
            self._previous_view = view_key
        elif self._current_view != "now_playing":
            self._previous_view = self._current_view
        self._current_view = view_key
        self._reposition_track_list()
        self._render_current_view()
        self._redraw_chrome()
        if view_key == "explore" and not self._offline_mode and not self._online_results and not self._online_loading:
            self._load_online_catalog(self._get_search_query())

    def _go_back_from_now_playing(self) -> None:
        target = self._previous_view if self._previous_view and self._previous_view != "now_playing" else "explore"
        self._switch_view(target)

    def _toggle_autoplay(self) -> None:
        self._autoplay = not self._autoplay
        self.db.set_setting("autoplay", "1" if self._autoplay else "0")
        if self._autoplay:
            snap = self.engine.get_snapshot()
            if snap.track and not self._queue:
                self._queue = [snap.track]
                self._queue_index = 0
            if not self._offline_mode:
                if self._is_connected is False:
                    self._is_connected = None
                seed = snap.track or (self._queue[-1] if self._queue else None)
                if seed and not seed.is_live:
                    added_hist = self._seed_queue_from_history(seed)
                    self._fetch_autoplay_more(seed)
                    if added_hist:
                        self.show_toast("Autoplay activado · Canciones relacionadas agregadas a la cola.")
                    else:
                        self.show_toast("Autoplay activado · Buscando canciones relacionadas...")
                else:
                    self.show_toast("Reproduccion continua activada.")
            else:
                self.show_toast("Reproduccion continua activada (modo offline).")
        else:
            self._autoplay_pending_play = False
            self.show_toast("Reproduccion continua desactivada.")
        if self._current_view in ("now_playing", "queue"):
            self._render_current_view()
        self._redraw_chrome()

    def _get_library_tracks(self) -> list[Track]:
        all_off = self.db.list_tracks(offline_only=True, query=self._get_search_query())
        if self._library_filter == "downloaded":
            return [t for t in all_off if t.source != "local"]
        if self._library_filter == "local":
            return [t for t in all_off if t.source == "local"]
        return all_off

    def _render_current_view(self) -> None:
        snap = self.engine.get_snapshot()
        current_id = snap.track.id if snap.track else None
        is_playing = snap.state == "playing"
        query = self._get_search_query()

        if self._current_view == "favorites":
            tracks = self.db.list_tracks(favorites_only=True, query=query)
            if self._offline_mode:
                tracks.sort(key=lambda t: (0 if t.is_playable_offline() else 1))
            self.track_list.set_empty_message(
                "Aun no tienes musicas favoritas",
                "Marca canciones con ♥ en Biblioteca o en Explorar Online para guardarlas y escucharlas sin internet.",
            )
            self.track_list.set_tracks(tracks, current_id, is_playing, self._downloading_ids, not self._offline_mode)

        elif self._current_view == "library":
            tracks = self._get_library_tracks()
            self.track_list.set_empty_message(
                "Tu biblioteca offline esta vacia",
                "Importa archivos MP3/WAV/FLAC desde tu PC o descarga canciones desde Explorar Online.",
            )
            self.track_list.set_tracks(tracks, current_id, is_playing, self._downloading_ids, False)

        elif self._current_view == "explore":
            if self._offline_mode:
                self.track_list.set_empty_message(
                    "Modo Sin Internet Activo",
                    "Tus canciones favoritas siguen disponibles offline.\nPulsa 'Conectar ahora' o el icono Wi-Fi arriba para explorar musica online.",
                )
                self.track_list.set_tracks([], current_id, is_playing)
            elif self._online_loading:
                self.track_list.set_empty_message(
                    "Buscando musica online...",
                    "Conectando con el catalogo gratuito.",
                )
                self.track_list.set_tracks([], current_id, is_playing)
            elif self._online_error:
                self.track_list.set_empty_message(
                    "Sin conexion en este momento",
                    f"{self._online_error}\nPuedes seguir escuchando tus favoritas offline.",
                )
                self.track_list.set_tracks([], current_id, is_playing)
            else:
                self.track_list.set_empty_message(
                    "No se encontraron canciones",
                    "Prueba con otra busqueda o cambia de fuente / genero.",
                )
                self.track_list.set_tracks(
                    self._online_results, current_id, is_playing, self._downloading_ids, True
                )

        elif self._current_view == "recent":
            tracks = self.db.list_recent_tracks(limit=40)
            if query:
                q = query.lower()
                tracks = [t for t in tracks if q in t.title.lower() or q in t.artist.lower()]
            self.track_list.set_empty_message(
                "Sin historial reciente",
                "Las canciones que reproduzcas apareceran aqui.",
            )
            self.track_list.set_tracks(tracks, current_id, is_playing, self._downloading_ids, not self._offline_mode)

        elif self._current_view in ("queue", "now_playing"):
            self.track_list.set_empty_message(
                "La cola esta vacia",
                "Reproduce una cancion o busca musica online para llenar 'A continuacion'.",
            )
            self.track_list.set_tracks(
                list(self._queue), current_id, is_playing, self._downloading_ids,
                not self._offline_mode, preserve_scroll=(self._current_view == "now_playing"),
            )

        elif self._current_view.startswith("playlist:"):
            pid = int(self._current_view.split(":", 1)[1])
            tracks = self.db.get_playlist_tracks(pid)
            if query:
                q = query.lower()
                tracks = [t for t in tracks if q in t.title.lower() or q in t.artist.lower()]
            self.track_list.set_empty_message(
                "Playlist vacia",
                "Usa el icono '+' en cualquier cancion para agregarla aqui.",
            )
            self.track_list.set_tracks(tracks, current_id, is_playing, self._downloading_ids, not self._offline_mode)

    # ------------------------------------------------------------------
    # Modo Online / Offline y Explorador
    # ------------------------------------------------------------------

    def _on_wifi_circle_click(self) -> None:
        if self._offline_mode:
            self._toggle_offline_mode()
        self._switch_view("explore")

    def _toggle_offline_mode(self) -> None:
        self._offline_mode = not self._offline_mode
        self.db.set_setting("offline_mode", "1" if self._offline_mode else "0")
        if self._offline_mode:
            self._is_connected = False
            self.show_toast("Modo Sin Internet activado. Solo musica guardada offline.")
        else:
            self._is_connected = None
            self.show_toast("Verificando conexion a internet...")
            threading.Thread(target=self._verify_connection_bg, daemon=True).start()
        self._render_current_view()
        self._redraw_chrome()
        if self._current_view == "explore" and not self._offline_mode:
            self._load_online_catalog(self._get_search_query())

    def _verify_connection_bg(self) -> None:
        ok = check_internet_available()
        self._dispatch_ui(lambda: self._on_connection_checked(ok))

    def _on_connection_checked(self, ok: bool) -> None:
        if self._offline_mode:
            self._is_connected = False
        else:
            self._is_connected = ok
            if ok:
                self.show_toast("Conectado a internet.", level="success")
            else:
                self.show_toast("Sin conexion de red. Reproduciendo desde biblioteca offline.", level="error")
        self._redraw_chrome()

    def _set_library_filter(self, key: str) -> None:
        self._library_filter = key
        self._render_current_view()
        self._redraw_chrome()

    def _toggle_copy_local_imports(self) -> None:
        self._copy_local_imports = not self._copy_local_imports
        self.db.set_setting("copy_local_imports", "1" if self._copy_local_imports else "0")
        self.show_toast(
            "Archivos locales se copiaran al reproductor." if self._copy_local_imports else "Archivos locales enlazados en su carpeta original."
        )
        self._redraw_chrome()

    def _set_explore_source(self, source: str) -> None:
        self._explore_source = source
        self._explore_genre = "Todos" if source == "audius" else "Todas"
        self._load_online_catalog(self._get_search_query())

    def _set_explore_genre(self, genre: str) -> None:
        self._explore_genre = genre
        self._load_online_catalog(self._get_search_query())

    def _load_online_catalog(self, query: str) -> None:
        if self._offline_mode:
            return
        self._online_loading = True
        self._online_error = ""
        self._render_current_view()
        self._redraw_chrome()

        source = self._explore_source
        genre = self._explore_genre

        def worker() -> None:
            try:
                if source == "mix":
                    if query:
                        items = self.online_catalog.search_online_mix(query=query, limit=16)
                    else:
                        items = self.online_catalog.get_audius_trending(limit=24)
                elif source == "youtube":
                    items = self.online_catalog.search_youtube_music(query=query, limit=18)
                elif source == "audius":
                    items = (
                        self.online_catalog.search_audius(query=query, limit=30)
                        if query
                        else self.online_catalog.get_audius_trending(genre=genre, limit=30)
                    )
                elif source == "archive":
                    items = self.online_catalog.search_archive_music(query=query, limit=21)
                else:
                    tag = "" if genre in ("Todas", "Todos") else genre
                    items = self.online_catalog.search_radios(query=query, tag=tag, limit=28)
                self._dispatch_ui(lambda: self._on_online_loaded(items, None))
            except OnlineSourceError as exc:
                self._dispatch_ui(lambda err=str(exc): self._on_online_loaded([], err))
            except Exception as exc:
                self._dispatch_ui(lambda err=str(exc): self._on_online_loaded([], err))

        threading.Thread(target=worker, daemon=True, name="aura-online-search").start()

    def _on_online_loaded(self, items: list[Track], err: Optional[str]) -> None:
        self._online_loading = False
        if err:
            self._online_error = err
            self._is_connected = False
        else:
            self._online_results = items
            self._online_error = ""
            if not self._offline_mode:
                self._is_connected = True
            self._remember_discovered_tracks(items)
            self.online_catalog.prewarm_tracks(items, max_tracks=5)
        if self._current_view == "explore":
            self._render_current_view()
        self._redraw_chrome()

    def _remember_discovered_tracks(self, items: list[Track]) -> None:
        existing_ids = {t.id for t in self._search_history_tracks}
        new_items = [t for t in items if not t.is_live and t.id not in existing_ids]
        if not new_items:
            return
        self._search_history_tracks = (new_items + self._search_history_tracks)[:100]

    # ------------------------------------------------------------------
    # Buscador
    # ------------------------------------------------------------------

    def _get_search_query(self) -> str:
        val = self.search_var.get()
        if val == self.SEARCH_PLACEHOLDER:
            return ""
        return val.strip()

    def _on_search_focus_in(self, _event) -> None:
        if self._blur_hide_after_id:
            self.after_cancel(self._blur_hide_after_id)
            self._blur_hide_after_id = None
        if self.search_var.get() == self.SEARCH_PLACEHOLDER:
            self.search_entry.delete(0, "end")
            self.search_entry.configure(fg=COLORS["text_primary"])
        elif self._suggestions and self._get_search_query():
            self._render_suggestions_popup()

    def _on_search_focus_out(self, _event) -> None:
        if not self.search_var.get().strip():
            self.search_entry.delete(0, "end")
            self.search_entry.insert(0, self.SEARCH_PLACEHOLDER)
            self.search_entry.configure(fg=COLORS["text_muted"])
        if self._blur_hide_after_id:
            self.after_cancel(self._blur_hide_after_id)
        self._blur_hide_after_id = self.after(160, self._hide_suggestions)

    def _clear_search(self) -> None:
        self._hide_suggestions()
        self.search_entry.delete(0, "end")
        if self.focus_get() is not self.search_entry:
            self.search_entry.insert(0, self.SEARCH_PLACEHOLDER)
            self.search_entry.configure(fg=COLORS["text_muted"])
        self._on_search_submit()

    def _on_search_key(self, event) -> None:
        keysym = getattr(event, "keysym", "")
        if keysym in ("Up", "Down", "Left", "Right", "Return", "Escape", "Tab", "Shift_L", "Shift_R", "Control_L", "Control_R", "Alt_L", "Alt_R"):
            return

        query = self._get_search_query()
        has_text = bool(query)
        if has_text != self._had_search_text:
            self._had_search_text = has_text
            self._redraw_chrome()

        if self._suggest_after_id:
            self.after_cancel(self._suggest_after_id)
            self._suggest_after_id = None

        if not query:
            self._suggest_seq += 1
            self._hide_suggestions()
            if self._current_view != "explore":
                if self._search_after_id:
                    self.after_cancel(self._search_after_id)
                self._search_after_id = self.after(120, self._apply_local_filter)
            return

        # Coincidencias locales instantaneas (0 ms) mientras llegan las sugerencias online
        local_pool = self.db.list_tracks()
        instant = self.online_catalog.get_live_suggestions(
            query,
            local_tracks=local_pool,
            history_tracks=self._search_history_tracks,
            offline_mode=True,
            limit=4,
        )
        if instant:
            self._suggestions = instant
            self._suggest_idx = -1
            self._suggest_hover_idx = -1
            self._render_suggestions_popup()

        if not self._offline_mode and len(query) >= 2:
            self._suggest_after_id = self.after(
                130, lambda q=query, pool=local_pool: self._trigger_online_suggestions(q, pool)
            )
        elif not instant:
            self._hide_suggestions()

        if self._current_view != "explore":
            if self._search_after_id:
                self.after_cancel(self._search_after_id)
            self._search_after_id = self.after(150, self._apply_local_filter)

    def _trigger_online_suggestions(self, query: str, local_pool: list[Track]) -> None:
        self._suggest_after_id = None
        if self._closing or self._offline_mode or self._get_search_query() != query:
            return
        self._suggest_seq += 1
        seq = self._suggest_seq
        hist_snapshot = list(self._search_history_tracks)

        def worker() -> None:
            try:
                items = self.online_catalog.get_live_suggestions(
                    query,
                    local_tracks=local_pool,
                    history_tracks=hist_snapshot,
                    offline_mode=False,
                    limit=7,
                )
                self._dispatch_ui(lambda: self._on_suggestions_ready(seq, query, items))
            except Exception:
                pass

        threading.Thread(target=worker, daemon=True, name="aura-suggest").start()

    def _on_suggestions_ready(self, seq: int, query: str, items: list[dict]) -> None:
        if self._closing or seq != self._suggest_seq:
            return
        if self._get_search_query() != query or not self._is_typing_in_entry():
            return
        self._suggestions = items
        self._suggest_idx = -1
        self._suggest_hover_idx = -1
        if items:
            self._render_suggestions_popup()
        else:
            self._hide_suggestions()

    def _render_suggestions_popup(self) -> None:
        if not self._suggestions or self._composited_bg is None:
            self._hide_suggestions()
            return
        m = self._layout_metrics(self._win_w, self._win_h)
        row_h = 40
        pad_y = 6
        px = m["mx"]
        py = m["top_y"] + 49
        pw = max(240, m["search_w"])
        ph = len(self._suggestions) * row_h + pad_y * 2

        if px + pw > self._composited_bg.width or py + ph > self._composited_bg.height:
            max_rows = max(1, (self._composited_bg.height - py - pad_y * 2) // row_h)
            visible_items = self._suggestions[:max_rows]
            ph = len(visible_items) * row_h + pad_y * 2
        else:
            visible_items = self._suggestions

        sl = self._composited_bg.crop((px, py, min(self._composited_bg.width, px + pw), min(self._composited_bg.height, py + ph)))
        if sl.width != pw or sl.height != ph:
            sl = sl.resize((pw, ph), Image.Resampling.BILINEAR)
        panel_rgba = composite_glass_panel(
            sl,
            x=0,
            y=0,
            width=pw,
            height=ph,
            radius=18,
            fill_alpha=195,
            rim_alpha=165,
            shadow_alpha=0,
            tint_rgb=(14, 16, 22),
            pad=0,
        )
        self._suggest_photo = ImageTk.PhotoImage(panel_rgba)
        sc = self._suggest_canvas
        sc.delete("all")
        sc.create_image(0, 0, image=self._suggest_photo, anchor="nw")

        for i, item in enumerate(visible_items):
            y0 = pad_y + i * row_h
            y1 = y0 + row_h - 2
            is_sel = i == self._suggest_idx
            is_hov = i == self._suggest_hover_idx
            if is_sel or is_hov:
                sc.create_rectangle(
                    8, y0, pw - 8, y1,
                    fill="#1B2332" if is_sel else "#161B26",
                    outline=COLORS["accent"] if is_sel else "",
                    width=1,
                )
            kind = item.get("kind", "query")
            if kind == "local":
                lead, lead_col = "●", COLORS["offline"]
                badge = "● Offline" if item.get("sub") == "Offline" else "Historial"
                badge_col = COLORS["offline"] if item.get("sub") == "Offline" else COLORS["text_muted"]
            elif kind == "song":
                lead, lead_col = "♫", COLORS["online"]
                badge, badge_col = "Cancion", COLORS["text_muted"]
            else:
                lead, lead_col = "↗", COLORS["text_secondary"]
                badge, badge_col = "Buscar", COLORS["text_muted"]

            sc.create_text(22, y0 + 19, text=lead, anchor="center", font=font(11, "bold"), fill=lead_col)
            title = str(item.get("title") or "")
            artist = str(item.get("artist") or "")
            badge_w = 88
            max_title_px = max(90, pw - 48 - badge_w)
            max_ch = max(14, int(max_title_px / 7.5))
            if artist:
                line_txt = f"{title}  ·  {artist}"
            else:
                line_txt = title
            if len(line_txt) > max_ch:
                line_txt = line_txt[: max_ch - 1] + "…"
            sc.create_text(
                38, y0 + 19, text=line_txt, anchor="w",
                font=font(11, "bold" if kind != "query" else "normal"),
                fill=COLORS["text_primary"],
            )
            sc.create_text(
                pw - 18, y0 + 19, text=badge, anchor="e",
                font=font(9, "bold"), fill=badge_col,
            )

        sc.place(x=px, y=py, width=pw, height=ph)
        tk.Misc.lift(sc)
        self._suggest_visible = True

    def _set_suggest_hover(self, idx: int) -> None:
        if idx != self._suggest_hover_idx:
            self._suggest_hover_idx = idx
            if self._suggest_visible:
                self._render_suggestions_popup()

    def _on_suggest_motion(self, event) -> None:
        idx = (int(event.y) - 6) // 40
        if idx < 0 or idx >= len(self._suggestions):
            idx = -1
        self._set_suggest_hover(idx)

    def _on_suggest_click(self, event) -> None:
        if self._blur_hide_after_id:
            self.after_cancel(self._blur_hide_after_id)
            self._blur_hide_after_id = None
        idx = (int(event.y) - 6) // 40
        if 0 <= idx < len(self._suggestions):
            self._activate_suggestion(self._suggestions[idx])

    def _move_suggest_selection(self, delta: int) -> str:
        if not self._suggest_visible or not self._suggestions:
            return "break"
        n = len(self._suggestions)
        if self._suggest_idx < 0:
            self._suggest_idx = 0 if delta > 0 else n - 1
        else:
            self._suggest_idx = (self._suggest_idx + delta) % n
        self._render_suggestions_popup()
        return "break"

    def _hide_suggestions(self) -> None:
        if self._blur_hide_after_id:
            self.after_cancel(self._blur_hide_after_id)
            self._blur_hide_after_id = None
        self._suggest_visible = False
        self._suggest_idx = -1
        self._suggest_hover_idx = -1
        try:
            self._suggest_canvas.place_forget()
        except Exception:
            pass

    def _activate_suggestion(self, item: dict) -> None:
        self._hide_suggestions()
        track = item.get("track")
        if item.get("kind") == "local" and isinstance(track, Track):
            self._on_play_from_list(track, [track])
            return
        if item.get("kind") == "song" and isinstance(track, Track):
            self.search_entry.delete(0, "end")
            self.search_entry.insert(0, track.title)
            self.search_entry.configure(fg=COLORS["text_primary"])
            self._had_search_text = True
            self._on_play_from_list(track, [track])
            return
        q = str(item.get("query") or item.get("title") or "").strip()
        if not q:
            return
        self.search_entry.delete(0, "end")
        self.search_entry.insert(0, q)
        self.search_entry.configure(fg=COLORS["text_primary"])
        self._had_search_text = True
        if not self._offline_mode:
            if self._current_view != "explore":
                self._switch_view("explore")
            self._load_online_catalog(q)
        else:
            self._render_current_view()
            self._redraw_chrome()

    def _apply_local_filter(self) -> None:
        self._render_current_view()
        self._redraw_chrome()

    def _on_search_submit(self) -> None:
        if self._suggest_visible and 0 <= self._suggest_idx < len(self._suggestions):
            self._activate_suggestion(self._suggestions[self._suggest_idx])
            return
        self._hide_suggestions()
        query = self._get_search_query()
        if self._current_view == "explore":
            self._load_online_catalog(query)
            return
        self._render_current_view()
        self._redraw_chrome()
        if query and not self._offline_mode and (self._current_view == "now_playing" or not self.track_list._tracks):
            self._switch_view("explore")
            self._load_online_catalog(query)

    # ------------------------------------------------------------------
    # Favoritos, descargas offline e importacion
    # ------------------------------------------------------------------

    def _on_toggle_favorite(self, track: Track) -> None:
        existing = self.db.get_track(track.id)
        new_fav = not (existing.is_favorite if existing else track.is_favorite)

        saved = self.db.upsert_track(track)
        saved = self.db.set_favorite(saved.id, new_fav) or saved
        self.track_list.update_track_state(saved, self.offline_manager.is_downloading(saved.id))

        snap = self.engine.get_snapshot()
        if snap.track and snap.track.id == saved.id:
            snap.track.is_favorite = saved.is_favorite

        if new_fav and not saved.is_live and not saved.is_playable_offline():
            has_cached = bool(self.offline_manager.get_stream_cache_path(saved.id))
            if self._offline_mode and not has_cached:
                self.show_toast(f"'{saved.title}' marcada como favorita. Conectate para descargarla.")
            elif saved.stream_url or has_cached:
                if not has_cached:
                    self.show_toast(f"Descargando '{saved.title}' para uso sin internet...")
                self._start_download_worker(saved, mark_favorite=True)
        elif new_fav:
            self.show_toast(f"'{saved.title}' agregada a Favoritas.", level="success")
        else:
            self.show_toast(f"'{saved.title}' quitada de Favoritas.")

        if self._current_view == "favorites":
            self._render_current_view()
        self._redraw_chrome()

    def _on_download_offline(self, track: Track) -> None:
        if track.is_live:
            self.show_toast("Las radios en vivo requieren internet.", level="error")
            return
        if track.is_playable_offline():
            self.show_toast("Esta cancion ya esta guardada offline.")
            return
        has_cached = bool(self.offline_manager.get_stream_cache_path(track.id))
        if self._offline_mode and not has_cached:
            self.show_toast("Desactiva el Modo Sin Internet para descargar.", level="error")
            return
        self._start_download_worker(track, mark_favorite=track.is_favorite)

    def _download_batch(self, tracks: list[Track]) -> None:
        if self._offline_mode:
            self.show_toast("Activa internet para descargar favoritas pendientes.", level="error")
            return
        for t in tracks:
            if not self.offline_manager.is_downloading(t.id):
                self._start_download_worker(t, mark_favorite=True)

    def _start_download_worker(self, track: Track, mark_favorite: bool = False) -> None:
        if self.offline_manager.is_downloading(track.id):
            return
        self._downloading_ids.add(track.id)
        self.track_list.update_track_state(track, is_downloading=True)

        def on_progress(prog: DownloadProgress) -> None:
            self._dispatch_ui(lambda p=prog: self._handle_download_progress(p))

        def worker() -> None:
            try:
                updated = self.offline_manager.download_track_offline(
                    track, progress_cb=on_progress, mark_favorite=mark_favorite
                )
                self._dispatch_ui(lambda u=updated: self._on_download_done(u))
            except Exception as exc:
                self._dispatch_ui(lambda t=track, e=str(exc): self._on_download_error(t, e))

        threading.Thread(target=worker, daemon=True, name=f"dl-{track.id[:12]}").start()

    def _handle_download_progress(self, prog: DownloadProgress) -> None:
        if prog.status == "downloading":
            pct = int(prog.fraction * 100)
            msg = (
                f"Descargando '{prog.title}'... {pct}%"
                if prog.total_bytes > 0
                else f"Descargando '{prog.title}'... {_format_bytes(prog.downloaded_bytes)}"
            )
            self._toast_msg = msg
            self._toast_color = COLORS["online"]
            self._dl_fraction = prog.fraction
            self._reposition_track_list()
            self._redraw_chrome()

    def _on_download_done(self, updated: Track) -> None:
        self._downloading_ids.discard(updated.id)
        self.cover_cache.invalidate(updated.id)
        self.track_list.update_track_state(updated, is_downloading=False)
        for i, item in enumerate(self._online_results):
            if item.id == updated.id:
                self._online_results[i] = updated
                break
        for i, item in enumerate(self._queue):
            if item.id == updated.id:
                self._queue[i] = updated
                break
        self._dl_fraction = None
        self.show_toast(f"'{updated.title}' lista para escuchar sin internet.", level="success")
        if self._current_view in ("favorites", "library"):
            self._render_current_view()
        self._redraw_chrome()

    def _on_download_error(self, track: Track, error_msg: str) -> None:
        self._downloading_ids.discard(track.id)
        self._dl_fraction = None
        self.track_list.update_track_state(track, is_downloading=False)
        self.show_toast(f"Error al descargar '{track.title}': {error_msg}", level="error")

    def _on_remove_track_from_view(self, track: Track) -> None:
        if self._current_view.startswith("playlist:"):
            pid = int(self._current_view.split(":", 1)[1])
            self.db.remove_track_from_playlist(pid, track.id)
            self.show_toast(f"'{track.title}' quitada de la playlist.")
            self._render_current_view()
            self._redraw_chrome()
            return
        if self._current_view == "favorites":
            self.db.set_favorite(track.id, False)
            self.show_toast(f"'{track.title}' quitada de Favoritas.")
            self._render_current_view()
            self._redraw_chrome()
            return
        if self._current_view == "library":
            if messagebox.askyesno(
                "Quitar de Biblioteca",
                f"¿Deseas quitar '{track.title}' de tu biblioteca offline?",
            ):
                self.db.delete_track(track.id, delete_managed_files=True)
                self._render_current_view()
                self._redraw_chrome()
            return
        if self._current_view in ("queue", "now_playing"):
            current_id = self._queue[self._queue_index].id if 0 <= self._queue_index < len(self._queue) else None
            self._queue = [t for t in self._queue if t.id != track.id]
            if current_id:
                try:
                    self._queue_index = next(i for i, t in enumerate(self._queue) if t.id == current_id)
                except StopIteration:
                    self._queue_index = min(self._queue_index, len(self._queue) - 1)
            else:
                self._queue_index = -1
            self._render_current_view()
            self._redraw_chrome()

    def _import_files_dialog(self) -> None:
        paths = filedialog.askopenfilenames(
            title="Seleccionar archivos de musica",
            filetypes=[
                ("Archivos de audio", "*.mp3 *.wav *.ogg *.flac *.m4a *.aac *.opus *.wma *.webm"),
                ("Todos los archivos", "*.*"),
            ],
        )
        if not paths:
            return
        imported = self.offline_manager.import_local_files(
            paths,
            copy_to_library=self._copy_local_imports,
            mark_favorite=(self._current_view == "favorites"),
        )
        self.show_toast(f"Se importaron {len(imported)} canciones offline.", level="success")
        if self._current_view in ("library", "favorites"):
            self._render_current_view()
        self._redraw_chrome()

    def _import_folder_dialog(self) -> None:
        folder = filedialog.askdirectory(title="Seleccionar carpeta de musica")
        if not folder:
            return
        self.show_toast("Escaneando carpeta de musica...")

        def worker() -> None:
            imported = self.offline_manager.import_local_folder(
                folder, copy_to_library=self._copy_local_imports
            )
            self._dispatch_ui(lambda: self._on_folder_imported(len(imported)))

        threading.Thread(target=worker, daemon=True).start()

    def _on_folder_imported(self, count: int) -> None:
        self.show_toast(f"Carpeta importada: {count} canciones agregadas.", level="success")
        if self._current_view in ("library", "favorites"):
            self._render_current_view()
        self._redraw_chrome()

    # ------------------------------------------------------------------
    # Playlists
    # ------------------------------------------------------------------

    def _open_create_playlist(self) -> None:
        CreatePlaylistDialog(self, on_confirm=self._create_playlist, title_text="Nueva Playlist")

    def _create_playlist(self, name: str) -> None:
        try:
            pl = self.db.create_playlist(name)
            self._switch_view(f"playlist:{pl.id}")
            self.show_toast(f"Playlist '{pl.name}' creada.", level="success")
        except Exception as exc:
            self.show_toast(f"No se pudo crear la playlist: {exc}", level="error")

    def _rename_playlist_modal(self, pl: Playlist) -> None:
        def on_rename(new_name: str) -> None:
            try:
                self.db.rename_playlist(pl.id, new_name)
                self._redraw_chrome()
            except Exception as exc:
                self.show_toast(f"Error al renombrar: {exc}", level="error")

        CreatePlaylistDialog(
            self, on_confirm=on_rename, title_text="Renombrar Playlist", initial_name=pl.name
        )

    def _delete_playlist_confirm(self, pl: Playlist) -> None:
        if messagebox.askyesno("Eliminar Playlist", f"¿Eliminar '{pl.name}'?"):
            self.db.delete_playlist(pl.id)
            self._switch_view("favorites")
            self.show_toast(f"Playlist '{pl.name}' eliminada.")

    def _on_add_to_playlist_modal(self, track: Track) -> None:
        playlists = self.db.list_playlists()

        def add_to(pid: int) -> None:
            saved = self.db.upsert_track(track)
            self.db.add_track_to_playlist(pid, saved.id)
            self.show_toast(f"'{saved.title}' agregada a la playlist.", level="success")
            if self._current_view == f"playlist:{pid}":
                self._render_current_view()
            self._redraw_chrome()

        def create_and_add(name: str) -> None:
            try:
                pl = self.db.create_playlist(name)
                add_to(pl.id)
            except Exception as exc:
                self.show_toast(f"Error: {exc}", level="error")

        AddToPlaylistDialog(
            self, track=track, playlists=playlists,
            on_select_playlist=add_to, on_create_and_add=create_and_add,
        )

    # ------------------------------------------------------------------
    # Reproduccion y Cola
    # ------------------------------------------------------------------

    def _lookup_cached_stream(self, track: Track) -> Optional[str]:
        return self.offline_manager.get_stream_cache_path(track.id)

    def _is_track_locally_available(self, track: Track) -> bool:
        return track.is_playable_offline() or bool(
            not track.is_live and self.offline_manager.get_stream_cache_path(track.id)
        )

    def _prefetch_upcoming_in_queue(self, current_idx: int) -> None:
        if self._offline_mode or self._is_connected is False:
            return
        count = 0
        for i in range(current_idx + 1, len(self._queue)):
            t = self._queue[i]
            if not t.is_live and not self._is_track_locally_available(t):
                self.offline_manager.prefetch_track(t)
                count += 1
                if count >= 2:
                    break

    def _seed_queue_from_history(self, seed: Track, max_add: int = 8) -> int:
        existing = {t.id for t in self._queue}
        added = 0
        for pool in (self._search_history_tracks, self.db.list_recent_tracks(limit=20)):
            for cand in pool:
                if added >= max_add or len(self._queue) >= 40:
                    return added
                if (
                    cand.id != seed.id
                    and not cand.is_live
                    and cand.id not in existing
                    and (cand.stream_url or cand.has_local_file())
                ):
                    self._queue.append(cand)
                    existing.add(cand.id)
                    added += 1
        return added

    def _build_smart_queue(self, clicked: Track, base_list: list[Track]) -> tuple[list[Track], int]:
        queue = list(base_list) if base_list else [clicked]
        seen = {t.id for t in queue}
        try:
            idx = next(i for i, t in enumerate(queue) if t.id == clicked.id)
        except StopIteration:
            queue.insert(0, clicked)
            seen.add(clicked.id)
            idx = 0

        if self._autoplay and not self._offline_mode and self._current_view != "queue":
            # Incluir canciones de busquedas anteriores y reproducidas recientemente
            for pool in (self._search_history_tracks, self.db.list_recent_tracks(limit=20)):
                for cand in pool:
                    if len(queue) >= 25:
                        break
                    if not cand.is_live and cand.id not in seen and (cand.stream_url or cand.has_local_file()):
                        queue.append(cand)
                        seen.add(cand.id)
        return queue, idx

    def _fetch_autoplay_more(self, seed_track: Track) -> None:
        if self._autoplay_fetching or not self._autoplay or self._offline_mode or self._is_connected is False:
            return
        if seed_track.is_live:
            return
        self._autoplay_fetching = True

        def worker() -> None:
            try:
                recs = self.online_catalog.get_autoplay_tracks(seed_track, limit=8)
                self._dispatch_ui(lambda: self._append_autoplay_tracks(recs))
            except Exception:
                self._dispatch_ui(self._clear_autoplay_flag)

        threading.Thread(target=worker, daemon=True, name="aura-autoplay").start()

    def _clear_autoplay_flag(self) -> None:
        was_pending = self._autoplay_pending_play
        self._autoplay_fetching = False
        self._autoplay_pending_play = False
        if was_pending and not self._closing and self._queue:
            self._play_queue_index(0)

    def _append_autoplay_tracks(self, recs: list[Track]) -> None:
        was_pending = self._autoplay_pending_play
        self._autoplay_fetching = False
        self._autoplay_pending_play = False
        if self._closing:
            return
        added: list[Track] = []
        if recs:
            self._remember_discovered_tracks(recs)
            existing = {t.id for t in self._queue}
            for t in recs:
                if t.id not in existing and len(self._queue) < 40:
                    self._queue.append(t)
                    existing.add(t.id)
                    added.append(t)
        if added:
            self.online_catalog.prewarm_tracks(added, max_tracks=4)
            first_new_idx = len(self._queue) - len(added)
            if was_pending:
                self._play_queue_index(first_new_idx)
            if self._current_view in ("now_playing", "queue"):
                self._render_current_view()
            self._redraw_chrome()
        elif was_pending and self._queue:
            self._play_queue_index(0)

    def _on_play_from_list(self, track: Track, list_tracks: list[Track]) -> None:
        snap = self.engine.get_snapshot()
        if snap.track and snap.track.id == track.id:
            if snap.state == "loading":
                return
            if snap.state in ("playing", "paused"):
                self.engine.toggle_pause()
                self._redraw_chrome()
                return

        if self._current_view in ("now_playing", "queue"):
            # Ya estamos en la cola/ahora suena: saltar directo sin reconstruir
            try:
                idx = next(i for i, t in enumerate(self._queue) if t.id == track.id)
            except StopIteration:
                self._queue, idx = self._build_smart_queue(track, list_tracks)
        else:
            self._queue, idx = self._build_smart_queue(track, list_tracks)
            self._previous_view = self._current_view
            self._current_view = "now_playing"
            self._reposition_track_list()

        self._play_queue_index(idx)
        if self._current_view == "now_playing":
            self._render_current_view()
            self._redraw_chrome()

    def _play_list(self, tracks: list[Track], shuffle: bool = False) -> None:
        playable = (
            [t for t in tracks if self._is_track_locally_available(t)]
            if self._offline_mode
            else list(tracks)
        )
        if not playable:
            self.show_toast("No hay canciones reproducibles en esta lista.", level="error")
            return
        if shuffle:
            self._shuffle = True
            idx = random.randrange(len(playable))
        else:
            idx = 0
        self._queue, idx = self._build_smart_queue(playable[idx], playable)
        if self._current_view not in ("now_playing", "queue"):
            self._previous_view = self._current_view
            self._current_view = "now_playing"
            self._reposition_track_list()
        self._play_queue_index(idx)
        if self._current_view == "now_playing":
            self._render_current_view()
            self._redraw_chrome()

    def _play_queue_index(self, idx: int) -> None:
        if not self._queue or idx < 0 or idx >= len(self._queue):
            return
        track = self._queue[idx]
        db_track = self.db.get_track(track.id)
        if db_track:
            track = db_track
            self._queue[idx] = track

        local_ok = self._is_track_locally_available(track)
        if not local_ok and self._offline_mode:
            self.show_toast(f"'{track.title}' requiere internet.", level="error")
            return

        self._autoplay_pending_play = False
        self._queue_index = idx
        saved = self.db.upsert_track(track)
        self.db.record_play(saved.id)
        self.engine.play(saved)
        if not self._offline_mode and not saved.is_live:
            if not local_ok:
                self.offline_manager.prefetch_track(saved)
            self._prefetch_upcoming_in_queue(idx)
            self.online_catalog.prewarm_tracks(self._queue[idx + 1 : idx + 5], max_tracks=4)
            if self._autoplay and (len(self._queue) - idx) <= 3:
                self._fetch_autoplay_more(saved)
        self._redraw_chrome()

    def _clear_queue(self) -> None:
        self._queue.clear()
        self._queue_index = -1
        self._render_current_view()
        self._redraw_chrome()

    def _toggle_play_pause(self) -> None:
        snap = self.engine.get_snapshot()
        if snap.state in ("playing", "paused"):
            self.engine.toggle_pause()
            self._redraw_chrome()
        elif snap.track is not None:
            if not self._is_track_locally_available(snap.track) and self._offline_mode:
                self.show_toast("Esta pista requiere internet.", level="error")
                return
            self.engine.play(snap.track)
            self._redraw_chrome()
        elif self._queue:
            self._play_queue_index(max(0, self._queue_index))
        else:
            favs = self.db.list_tracks(favorites_only=True)
            if favs:
                self._play_list(favs)

    def play_previous(self) -> None:
        snap = self.engine.get_snapshot()
        if snap.track and not snap.track.is_live and snap.position > 3.0:
            self.engine.seek(0.0)
            return
        if not self._queue:
            return
        prev_idx = self._queue_index - 1
        if prev_idx < 0:
            prev_idx = len(self._queue) - 1 if self._repeat_mode == "all" else 0
        self._play_queue_index(prev_idx)

    def play_next(self, auto_advance: bool = False) -> None:
        if not self._queue:
            return
        if auto_advance and self._repeat_mode == "one" and 0 <= self._queue_index < len(self._queue):
            self._play_queue_index(self._queue_index)
            return

        offline_only = self._offline_mode or (self._is_connected is False)
        candidates = list(range(len(self._queue)))
        if offline_only:
            candidates = [i for i in candidates if self._is_track_locally_available(self._queue[i])]
        if not candidates:
            if offline_only and auto_advance and self._fallback_to_offline_library():
                return
            self.engine.stop(notify=False)
            self._redraw_chrome()
            return

        if self._shuffle and len(candidates) > 1:
            others = [i for i in candidates if i != self._queue_index]
            self._play_queue_index(random.choice(others or candidates))
            return

        next_idx = self._queue_index + 1
        while next_idx < len(self._queue) and offline_only and not self._is_track_locally_available(self._queue[next_idx]):
            next_idx += 1

        if next_idx >= len(self._queue):
            if self._repeat_mode == "all" or not auto_advance:
                next_idx = candidates[0]
            elif self._autoplay and not offline_only:
                current_seed = self._queue[self._queue_index] if 0 <= self._queue_index < len(self._queue) else self._queue[-1]
                added = self._seed_queue_from_history(current_seed, max_add=10)
                if added > 0:
                    next_idx = len(self._queue) - added
                    if self._current_view in ("now_playing", "queue"):
                        self._render_current_view()
                else:
                    self._autoplay_pending_play = True
                    if not self._autoplay_fetching and not current_seed.is_live:
                        self._fetch_autoplay_more(current_seed)
                    if self._autoplay_fetching:
                        self.show_toast("Autoplay · Cargando siguiente cancion...")
                        return
                    self._autoplay_pending_play = False
                    next_idx = candidates[0]
            elif self._autoplay and offline_only:
                existing = {t.id for t in self._queue}
                extra_off = [
                    t
                    for t in self.db.list_tracks(offline_only=True)
                    if t.id not in existing and self._is_track_locally_available(t)
                ]
                if extra_off:
                    self._queue.extend(extra_off[:8])
                    next_idx = len(self._queue) - min(8, len(extra_off))
                    if self._current_view in ("now_playing", "queue"):
                        self._render_current_view()
                else:
                    next_idx = candidates[0]
            else:
                self.engine.stop(notify=False)
                self._redraw_chrome()
                return
        self._play_queue_index(next_idx)

    def _fallback_to_offline_library(self) -> bool:
        """Cambia suavemente a Favoritas/Biblioteca offline cuando cae el internet."""
        favs = [t for t in self.db.list_tracks(favorites_only=True) if self._is_track_locally_available(t)]
        if not favs:
            favs = [t for t in self.db.list_tracks(offline_only=True) if self._is_track_locally_available(t)]
        if not favs:
            return False
        self._queue = favs
        self._play_queue_index(0)
        self.show_toast("Sin conexion a internet · Siguiendo con tu musica guardada offline.")
        return True

    def _on_engine_track_end(self, _track: Track) -> None:
        self._dispatch_ui(lambda: self.play_next(auto_advance=True))

    def _on_engine_error(self, track: Track, message: str) -> None:
        def handle() -> None:
            if self._closing:
                return
            if self._is_track_locally_available(track):
                self.show_toast(f"Error en '{track.title}': {message}", level="error")
                return
            # Verificar en segundo plano si se fue el internet para continuar con cache/offline
            def check_and_failover() -> None:
                online_ok = False if self._offline_mode else check_internet_available(timeout=1.8)
                self._dispatch_ui(lambda: self._handle_network_failover(track, message, online_ok))

            threading.Thread(target=check_and_failover, daemon=True, name="aura-failover").start()

        self._dispatch_ui(handle)

    def _handle_network_failover(self, failed_track: Track, message: str, online_ok: bool) -> None:
        if self._closing:
            return
        if online_ok:
            self.show_toast(f"No se pudo cargar '{failed_track.title}': {message}", level="error")
            return

        self._is_connected = False
        self._redraw_chrome()

        # Buscar otra pista disponible offline o en cache dentro de la cola actual
        for offset in range(1, len(self._queue) + 1):
            idx = (self._queue_index + offset) % len(self._queue) if self._queue else -1
            if idx < 0:
                break
            cand = self._queue[idx]
            if cand.id != failed_track.id and self._is_track_locally_available(cand):
                self.show_toast(f"Se fue el internet · Continuando con '{cand.title}' (offline/cache).")
                self._play_queue_index(idx)
                return

        if self._fallback_to_offline_library():
            return

        self.show_toast(
            "Se fue el internet y no hay canciones guardadas offline para continuar.",
            level="error",
        )

    def _toggle_shuffle(self) -> None:
        self._shuffle = not self._shuffle
        self.db.set_setting("shuffle", "1" if self._shuffle else "0")
        self._redraw_chrome()

    def _cycle_repeat(self) -> None:
        order = {"off": "all", "all": "one", "one": "off"}
        self._repeat_mode = order.get(self._repeat_mode, "off")
        self.db.set_setting("repeat_mode", self._repeat_mode)
        self._redraw_chrome()

    def _toggle_current_favorite(self) -> None:
        snap = self.engine.get_snapshot()
        if snap.track:
            self._on_toggle_favorite(snap.track)

    def _on_seek_drag(self, value: float) -> None:
        self._is_seeking = True
        if hasattr(self, "_pos_text_id"):
            self.canvas.itemconfig(self._pos_text_id, text=_format_time(value))

    def _on_seek_commit(self, value: float) -> None:
        self._is_seeking = False
        self.engine.seek(value)

    def _on_volume_change(self, value: float) -> None:
        vol = max(0.0, min(1.0, float(value)))
        self.engine.set_volume(vol)
        self.db.set_setting("volume", f"{vol:.2f}")
        if self._muted and vol > 0:
            self._muted = False
            self.engine.set_muted(False)
            self._redraw_chrome()

    def _toggle_mute(self) -> None:
        self._muted = not self._muted
        self.engine.set_muted(self._muted)
        self._redraw_chrome()

    # ------------------------------------------------------------------
    # Atajos de teclado
    # ------------------------------------------------------------------

    def _is_typing_in_entry(self) -> bool:
        return self.focus_get() is self.search_entry

    def _handle_space_key(self, _event) -> None:
        if not self._is_typing_in_entry():
            self._toggle_play_pause()

    def _seek_relative(self, delta: float, _event) -> None:
        if self._is_typing_in_entry():
            return
        snap = self.engine.get_snapshot()
        if snap.track and not snap.track.is_live:
            self.engine.seek(snap.position + delta)

    def _adjust_volume(self, delta: float, _event) -> None:
        if self._is_typing_in_entry():
            return
        snap = self.engine.get_snapshot()
        new_vol = max(0.0, min(1.0, snap.volume + delta))
        self.vol_slider.set(new_vol)
        self._on_volume_change(new_vol)

    # ------------------------------------------------------------------
    # Bucle UI adaptable (0% CPU en reposo)
    # ------------------------------------------------------------------

    def _tick_ui(self) -> None:
        if self._closing:
            return
        if self.state() == "iconic":
            self._tick_after_id = self.after(400, self._tick_ui)
            return

        snap = self.engine.get_snapshot()
        track_id = snap.track.id if snap.track else None
        if snap.state != self._last_ui_state or track_id != self._last_ui_track_id:
            self._last_ui_state = snap.state
            self._last_ui_track_id = track_id
            self._redraw_chrome()
        self.track_list.update_playback_highlight(track_id, snap.state == "playing")

        if snap.track and snap.track.is_live:
            if not self._is_seeking:
                self.seek_slider.configure_range(0.0, 1.0)
                self.seek_slider.set(1.0 if snap.state == "playing" else 0.0)
        elif snap.track:
            dur = max(1.0, snap.duration)
            if not self._is_seeking:
                self.seek_slider.configure_range(0.0, dur)
                self.seek_slider.set(min(dur, snap.position))
                if hasattr(self, "_pos_text_id"):
                    self.canvas.itemconfig(self._pos_text_id, text=_format_time(snap.position))
            if hasattr(self, "_dur_text_id"):
                self.canvas.itemconfig(self._dur_text_id, text=_format_time(snap.duration))
        else:
            if not self._is_seeking:
                self.seek_slider.set(0.0)

        # Actualizar espectro mini y espectro grande (Ahora suena) solo si hay reproduccion activa
        if self._composited_bg is not None:
            m = self._layout_metrics(self._win_w, self._win_h)
            if hasattr(self, "_spec_bar_ids"):
                base_y = m["by"] + 58
                vol_w = 106
                spec_x = (m["bx"] + m["bw"] - vol_w - 20) - 20 - 86
                for i, bar_id in enumerate(self._spec_bar_ids):
                    val = snap.spectrum[i] if (snap.state == "playing" and i < len(snap.spectrum)) else 0.0
                    height = max(4, int(4 + val * 24))
                    x0 = spec_x + i * 6
                    self.canvas.coords(bar_id, x0, base_y - height, x0, base_y)

            if self._current_view == "now_playing" and hasattr(self, "_hero_spec_ids") and self._hero_spec_ids:
                hg = self._hero_stage_geometry(m)
                hero_cx = hg["hero_cx"]
                spec_base_y = hg["spec_base_y"]
                spec_span = hg["spec_max_h"] - 5
                total_sw = len(self._hero_spec_ids) * 10 - 4
                sx0 = hero_cx - total_sw // 2
                for i, bid in enumerate(self._hero_spec_ids):
                    val = snap.spectrum[i] if (snap.state == "playing" and i < len(snap.spectrum)) else 0.0
                    height = max(5, int(5 + val * spec_span))
                    bx_bar = sx0 + i * 10
                    self.canvas.coords(bid, bx_bar, spec_base_y - height, bx_bar, spec_base_y)

        delay = 75 if snap.state == "playing" else 260
        self._tick_after_id = self.after(delay, self._tick_ui)

    # ------------------------------------------------------------------
    # Mensajes y cierre
    # ------------------------------------------------------------------

    def show_toast(self, message: str, level: str = "info", duration_ms: int = 3800) -> None:
        self._toast_msg = message
        self._toast_color = (
            COLORS["offline"] if level == "success"
            else (COLORS["danger"] if level == "error" else COLORS["text_primary"])
        )
        self._reposition_track_list()
        self._redraw_chrome()

        if self._toast_after_id:
            self.after_cancel(self._toast_after_id)
        self._toast_after_id = self.after(duration_ms, self._hide_toast)

    def _hide_toast(self) -> None:
        self._toast_after_id = None
        if not self._downloading_ids:
            self._toast_msg = ""
            self._dl_fraction = None
            self._reposition_track_list()
            self._redraw_chrome()

    def on_closing(self) -> None:
        self._closing = True
        for aid in (
            self._tick_after_id,
            self._pump_after_id,
            self._toast_after_id,
            self._search_after_id,
            self._suggest_after_id,
            self._blur_hide_after_id,
            self._resize_after_id,
        ):
            if aid:
                try:
                    self.after_cancel(aid)
                except Exception:
                    pass
        try:
            self.offline_manager.shutdown()
        except Exception:
            pass
        try:
            self.engine.shutdown()
        except Exception:
            pass
        try:
            self.db.close()
        except Exception:
            pass
        self.destroy()
