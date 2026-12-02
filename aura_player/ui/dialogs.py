"""Dialogos modales ligeros estilo Liquid Glass para playlists."""

from __future__ import annotations

import tkinter as tk
from typing import Callable

from ..models import Playlist, Track
from .theme import COLORS, font


class CreatePlaylistDialog(tk.Toplevel):
    """Ventana modal ligera para crear o renombrar una playlist."""

    def __init__(
        self,
        master,
        on_confirm: Callable[[str], None],
        title_text: str = "Nueva Playlist",
        initial_name: str = "",
    ) -> None:
        super().__init__(master)
        self._on_confirm = on_confirm
        self.title(title_text)
        self.geometry("380x175")
        self.resizable(False, False)
        self.configure(bg=COLORS["dialog_bg"])
        self.transient(master)
        self.grab_set()

        card = tk.Frame(
            self,
            bg=COLORS["dialog_surface"],
            highlightthickness=1,
            highlightbackground=COLORS["dialog_border"],
        )
        card.pack(fill="both", expand=True, padx=14, pady=14)

        tk.Label(
            card,
            text=title_text,
            font=font(14, "bold"),
            fg=COLORS["text_primary"],
            bg=COLORS["dialog_surface"],
            anchor="w",
        ).pack(fill="x", padx=16, pady=(14, 8))

        self.entry = tk.Entry(
            card,
            font=font(12),
            fg=COLORS["text_primary"],
            bg=COLORS["glass_entry"],
            insertbackground=COLORS["text_primary"],
            relief="flat",
            highlightthickness=1,
            highlightbackground=COLORS["dialog_border"],
            highlightcolor=COLORS["accent"],
        )
        self.entry.pack(fill="x", padx=16, pady=(0, 14), ipady=6)
        if initial_name:
            self.entry.insert(0, initial_name)
        self.entry.focus_set()
        self.entry.bind("<Return>", lambda _e: self._submit())
        self.entry.bind("<Escape>", lambda _e: self.destroy())

        btn_row = tk.Frame(card, bg=COLORS["dialog_surface"])
        btn_row.pack(fill="x", padx=16, pady=(0, 12))

        tk.Button(
            btn_row,
            text="Cancelar",
            font=font(11),
            fg=COLORS["text_secondary"],
            bg=COLORS["dialog_bg"],
            activebackground="#6B7489",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=14,
            pady=5,
            cursor="hand2",
            command=self.destroy,
        ).pack(side="right", padx=(8, 0))

        tk.Button(
            btn_row,
            text="Guardar",
            font=font(11, "bold"),
            fg="#FFFFFF",
            bg="#778298",
            activebackground="#8A95AC",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=16,
            pady=5,
            cursor="hand2",
            command=self._submit,
        ).pack(side="right")

    def _submit(self) -> None:
        name = self.entry.get().strip()
        if not name:
            return
        self._on_confirm(name)
        self.destroy()


class AddToPlaylistDialog(tk.Toplevel):
    """Dialogo ligero para agregar una pista a una playlist existente o crear una nueva."""

    def __init__(
        self,
        master,
        track: Track,
        playlists: list[Playlist],
        on_select_playlist: Callable[[int], None],
        on_create_and_add: Callable[[str], None],
    ) -> None:
        super().__init__(master)
        self._on_select = on_select_playlist
        self._on_create = on_create_and_add

        self.title("Agregar a playlist")
        self.geometry("410x410")
        self.resizable(False, False)
        self.configure(bg=COLORS["dialog_bg"])
        self.transient(master)
        self.grab_set()

        card = tk.Frame(
            self,
            bg=COLORS["dialog_surface"],
            highlightthickness=1,
            highlightbackground=COLORS["dialog_border"],
        )
        card.pack(fill="both", expand=True, padx=14, pady=14)

        tk.Label(
            card,
            text=f"Agregar: {track.title}",
            font=font(13, "bold"),
            fg=COLORS["text_primary"],
            bg=COLORS["dialog_surface"],
            anchor="w",
            wraplength=340,
        ).pack(fill="x", padx=16, pady=(14, 2))

        tk.Label(
            card,
            text=track.artist,
            font=font(11),
            fg=COLORS["text_secondary"],
            bg=COLORS["dialog_surface"],
            anchor="w",
        ).pack(fill="x", padx=16, pady=(0, 10))

        list_wrap = tk.Frame(
            card,
            bg=COLORS["dialog_bg"],
            highlightthickness=1,
            highlightbackground=COLORS["dialog_border"],
        )
        list_wrap.pack(fill="both", expand=True, padx=16, pady=(0, 12))

        if not playlists:
            tk.Label(
                list_wrap,
                text="Aun no tienes playlists.\nCrea una abajo para comenzar.",
                font=font(11),
                fg=COLORS["text_muted"],
                bg=COLORS["dialog_bg"],
                justify="center",
            ).pack(expand=True)
        else:
            lb = tk.Listbox(
                list_wrap,
                font=font(11),
                fg=COLORS["text_primary"],
                bg=COLORS["dialog_bg"],
                selectbackground="#273142",
                selectforeground=COLORS["accent"],
                relief="flat",
                highlightthickness=0,
                activestyle="none",
                cursor="hand2",
            )
            lb.pack(fill="both", expand=True, padx=6, pady=6)
            for pl in playlists:
                lb.insert("end", f"  {pl.name}   ({pl.track_count} pistas)")

            def on_pick(_e=None) -> None:
                sel = lb.curselection()
                if not sel:
                    return
                self._pick(playlists[sel[0]].id)

            lb.bind("<Double-Button-1>", on_pick)
            lb.bind("<Return>", on_pick)
            lb.bind("<<ListboxSelect>>", on_pick)

        create_row = tk.Frame(card, bg=COLORS["dialog_surface"])
        create_row.pack(fill="x", padx=16, pady=(0, 14))

        self.new_entry = tk.Entry(
            create_row,
            font=font(11),
            fg=COLORS["text_primary"],
            bg=COLORS["glass_entry"],
            insertbackground=COLORS["text_primary"],
            relief="flat",
            highlightthickness=1,
            highlightbackground=COLORS["dialog_border"],
        )
        self.new_entry.pack(side="left", fill="x", expand=True, padx=(0, 8), ipady=5)
        self.new_entry.insert(0, "")
        self.new_entry.bind("<Return>", lambda _e: self._create_new())

        tk.Button(
            create_row,
            text="Crear",
            font=font(11, "bold"),
            fg="#FFFFFF",
            bg="#778298",
            activebackground="#8A95AC",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=14,
            pady=4,
            cursor="hand2",
            command=self._create_new,
        ).pack(side="right")

    def _pick(self, playlist_id: int) -> None:
        self._on_select(playlist_id)
        self.destroy()

    def _create_new(self) -> None:
        name = self.new_entry.get().strip()
        if not name:
            return
        self._on_create(name)
        self.destroy()
