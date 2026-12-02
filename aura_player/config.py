"""Configuracion y rutas de almacenamiento de Nyxo."""

from pathlib import Path

APP_NAME = "Nyxo"
APP_VERSION = "1.0.0"

BASE_DIR = Path(__file__).resolve().parent.parent
ASSETS_DIR = Path(__file__).resolve().parent / "assets"
APP_ICON_ICO = ASSETS_DIR / "nyxo_logo.ico"
APP_ICON_PNG = ASSETS_DIR / "nyxo_logo_glass.png"
APP_MARK_PNG = ASSETS_DIR / "nyxo_mark.png"
DATA_DIR = BASE_DIR / "data"
OFFLINE_MUSIC_DIR = DATA_DIR / "offline_music"
STREAM_CACHE_DIR = DATA_DIR / "stream_cache"
STREAM_CACHE_MAX_BYTES = 300 * 1024 * 1024
COVERS_DIR = DATA_DIR / "covers"
DB_PATH = DATA_DIR / "library.db"

SUPPORTED_AUDIO_EXTENSIONS = {
    ".mp3",
    ".wav",
    ".ogg",
    ".flac",
    ".m4a",
    ".aac",
    ".opus",
    ".wma",
    ".webm",
}

USER_AGENT = f"Nyxo/{APP_VERSION} (Desktop Windows Player)"


def ensure_data_dirs() -> None:
    """Crea las carpetas locales necesarias para cache offline y base de datos."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    OFFLINE_MUSIC_DIR.mkdir(parents=True, exist_ok=True)
    STREAM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    COVERS_DIR.mkdir(parents=True, exist_ok=True)
