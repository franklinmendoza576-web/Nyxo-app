"""Modelos de datos para canciones, playlists y estado de reproduccion."""

from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional


@dataclass
class Track:
    """Representa una pista musical o emisora de radio en la biblioteca."""

    id: str
    title: str
    artist: str = "Artista desconocido"
    album: str = ""
    genre: str = ""
    duration: float = 0.0
    source: str = "local"  # local | audius | archive | radio
    remote_id: str = ""
    stream_url: str = ""
    local_path: str = ""
    cover_url: str = ""
    cover_path: str = ""
    is_favorite: bool = False
    is_offline_saved: bool = False
    is_live: bool = False
    play_count: int = 0
    added_at: str = ""
    last_played_at: str = ""

    def has_local_file(self) -> bool:
        """Indica si el archivo de audio existe fisicamente en el disco."""
        if not self.local_path:
            return False
        try:
            return Path(self.local_path).is_file()
        except OSError:
            return False

    def is_playable_offline(self) -> bool:
        """Indica si la pista puede reproducirse sin conexion a internet."""
        return (not self.is_live) and self.has_local_file()

    def playable_uri(self) -> str:
        """Retorna la ruta local si existe offline; si no, la URL de streaming."""
        if self.has_local_file():
            return self.local_path
        return self.stream_url

    def display_duration(self) -> str:
        """Formatea la duracion en mm:ss o etiqueta EN VIVO para radios."""
        if self.is_live:
            return "EN VIVO"
        if self.duration <= 0:
            return "--:--"
        total = int(round(self.duration))
        mins, secs = divmod(total, 60)
        hours, mins = divmod(mins, 60)
        if hours > 0:
            return f"{hours}:{mins:02d}:{secs:02d}"
        return f"{mins:02d}:{secs:02d}"


@dataclass
class Playlist:
    """Representa una lista de reproduccion creada por el usuario."""

    id: int
    name: str
    description: str = ""
    created_at: str = ""
    track_count: int = 0


@dataclass
class DownloadProgress:
    """Estado de descarga en segundo plano de una pista offline."""

    track_id: str
    title: str
    downloaded_bytes: int = 0
    total_bytes: int = 0
    status: str = "downloading"  # downloading | completed | error
    error_message: str = ""

    @property
    def fraction(self) -> float:
        if self.total_bytes <= 0:
            return 0.0
        return min(1.0, max(0.0, self.downloaded_bytes / self.total_bytes))


@dataclass
class PlaybackSnapshot:
    """Instantanea inmutable del estado actual del motor de audio."""

    track: Optional[Track] = None
    state: str = "stopped"  # stopped | loading | playing | paused | error
    position: float = 0.0
    duration: float = 0.0
    volume: float = 0.85
    muted: bool = False
    level: float = 0.0
    error_message: str = ""
    spectrum: tuple[float, ...] = field(default_factory=tuple)
