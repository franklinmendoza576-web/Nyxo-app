"""Gestion de descargas offline, cache de portadas e importacion de musica local."""

from __future__ import annotations

import hashlib
import mimetypes
import os
import re
import shutil
import threading
from pathlib import Path
from typing import Callable, Iterable, Optional

import av
import mutagen
import requests
import yt_dlp
from PIL import Image
from io import BytesIO

from .config import (
    COVERS_DIR,
    OFFLINE_MUSIC_DIR,
    STREAM_CACHE_DIR,
    STREAM_CACHE_MAX_BYTES,
    SUPPORTED_AUDIO_EXTENSIONS,
    USER_AGENT,
    ensure_data_dirs,
)
from .database import MusicDatabase
from .models import DownloadProgress, Track


def _sanitize_filename(text: str, max_len: int = 60) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", text).strip(" ._")
    if not cleaned:
        cleaned = "pista"
    return cleaned[:max_len]


def _short_hash(value: str) -> str:
    return hashlib.sha1(value.encode("utf-8", errors="ignore")).hexdigest()[:10]


def _guess_audio_extension(url: str, content_type: str) -> str:
    ctype = (content_type or "").split(";")[0].strip().lower()
    mapping = {
        "audio/mpeg": ".mp3",
        "audio/mp3": ".mp3",
        "audio/ogg": ".ogg",
        "application/ogg": ".ogg",
        "audio/flac": ".flac",
        "audio/x-flac": ".flac",
        "audio/mp4": ".m4a",
        "audio/aac": ".aac",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/webm": ".webm",
        "audio/opus": ".opus",
    }
    if ctype in mapping:
        return mapping[ctype]
    clean_url = url.split("?")[0].lower()
    for ext in SUPPORTED_AUDIO_EXTENSIONS:
        if clean_url.endswith(ext):
            return ext
    guessed = mimetypes.guess_extension(ctype) if ctype else None
    if guessed in SUPPORTED_AUDIO_EXTENSIONS:
        return guessed
    return ".mp3"


def extract_audio_metadata(file_path: Path) -> dict[str, object]:
    """Lee titulo, artista, album, genero, duracion y portada incrustada de un archivo local."""
    title = file_path.stem
    artist = "Artista desconocido"
    album = ""
    genre = ""
    duration = 0.0
    cover_bytes: Optional[bytes] = None

    try:
        audio_easy = mutagen.File(str(file_path), easy=True)
        if audio_easy is not None:
            if getattr(audio_easy, "info", None) and getattr(audio_easy.info, "length", 0):
                duration = float(audio_easy.info.length)
            tags = audio_easy.tags or {}
            title = (tags.get("title") or [title])[0] or title
            artist = (tags.get("artist") or [artist])[0] or artist
            album = (tags.get("album") or [""])[0] or ""
            genre = (tags.get("genre") or [""])[0] or ""
    except Exception:
        pass

    try:
        audio_raw = mutagen.File(str(file_path))
        if audio_raw is not None:
            if duration <= 0 and getattr(audio_raw, "info", None):
                duration = float(getattr(audio_raw.info, "length", 0.0) or 0.0)
            tags = getattr(audio_raw, "tags", None)
            if tags:
                # ID3 (MP3)
                for key in list(tags.keys()):
                    if str(key).startswith("APIC"):
                        frame = tags.get(key)
                        if hasattr(frame, "data") and frame.data:
                            cover_bytes = bytes(frame.data)
                            break
                # MP4 / M4A
                if cover_bytes is None and "covr" in tags and tags["covr"]:
                    cover_bytes = bytes(tags["covr"][0])
            # FLAC
            if cover_bytes is None and hasattr(audio_raw, "pictures") and audio_raw.pictures:
                cover_bytes = bytes(audio_raw.pictures[0].data)
    except Exception:
        pass

    if duration <= 0:
        try:
            with av.open(str(file_path)) as container:
                if container.duration:
                    duration = float(container.duration / av.time_base)
        except Exception:
            pass

    return {
        "title": str(title).strip() or file_path.stem,
        "artist": str(artist).strip() or "Artista desconocido",
        "album": str(album).strip(),
        "genre": str(genre).strip(),
        "duration": max(0.0, duration),
        "cover_bytes": cover_bytes,
    }


class OfflineManager:
    """Administra descargas offline, cache de streaming automatico, portadas e importacion local."""

    def __init__(
        self,
        db: MusicDatabase,
        stream_resolver: Optional[Callable[[Track], tuple[str, dict[str, str]]]] = None,
    ) -> None:
        ensure_data_dirs()
        self.db = db
        self._stream_resolver = stream_resolver
        self._active_lock = threading.Lock()
        self._active_downloads: set[str] = set()
        self._prefetch_inflight: set[str] = set()
        self._prefetch_sem = threading.Semaphore(2)
        self._shutdown_event = threading.Event()
        self._cleanup_stale_cache_parts()

    def set_stream_resolver(
        self,
        stream_resolver: Optional[Callable[[Track], tuple[str, dict[str, str]]]],
    ) -> None:
        self._stream_resolver = stream_resolver

    def shutdown(self) -> None:
        self._shutdown_event.set()

    @staticmethod
    def _cleanup_stale_cache_parts() -> None:
        try:
            for p in STREAM_CACHE_DIR.glob("*.part"):
                p.unlink(missing_ok=True)
        except OSError:
            pass

    def get_stream_cache_path(self, track_id: str) -> Optional[str]:
        """Retorna la ruta en cache temporal si la pista ya fue pre-almacenada."""
        key = _short_hash(track_id)
        try:
            for p in STREAM_CACHE_DIR.glob(f"{key}.*"):
                if p.name.endswith(".part") or not p.is_file():
                    continue
                if p.stat().st_size >= 1024:
                    try:
                        os.utime(p, None)
                    except OSError:
                        pass
                    return str(p)
        except OSError:
            pass
        return None

    def prefetch_track(self, track: Track, cover_also: bool = True) -> None:
        """Almacena en segundo plano una cancion en streaming para resistir cortes de red."""
        if self._shutdown_event.is_set():
            return
        if track.is_live or track.has_local_file() or not track.stream_url:
            return
        if self.get_stream_cache_path(track.id):
            return
        with self._active_lock:
            if track.id in self._prefetch_inflight or track.id in self._active_downloads:
                return
            self._prefetch_inflight.add(track.id)
        t = threading.Thread(
            target=self._prefetch_worker,
            args=(track, cover_also),
            daemon=True,
            name=f"aura-cache-{_short_hash(track.id)}",
        )
        t.start()

    def _prefetch_worker(self, track: Track, cover_also: bool) -> None:
        part_path: Optional[Path] = None
        acquired = False
        try:
            while not self._shutdown_event.is_set():
                if self._prefetch_sem.acquire(timeout=0.2):
                    acquired = True
                    break
            if not acquired or self._shutdown_event.is_set():
                return

            ensure_data_dirs()
            if cover_also and track.cover_url:
                self.cache_cover_from_url(track)

            if self.get_stream_cache_path(track.id) or self._shutdown_event.is_set():
                return

            key = _short_hash(track.id)
            if track.source in ("youtube", "soundcloud"):
                def hook(_d: dict) -> None:
                    if self._shutdown_event.is_set():
                        raise RuntimeError("cancelled")

                opts = {
                    "quiet": True,
                    "no_warnings": True,
                    "noprogress": True,
                    "noplaylist": True,
                    "format": "bestaudio[protocol^=http][protocol!=http_dash_segments]/bestaudio/best",
                    "outtmpl": str(STREAM_CACHE_DIR / f"{key}.%(ext)s"),
                    "progress_hooks": [hook],
                }
                with yt_dlp.YoutubeDL(opts) as ydl:
                    ydl.extract_info(track.stream_url, download=True)
                self._prune_stream_cache()
                return

            resp = requests.get(
                track.stream_url,
                headers={"User-Agent": USER_AGENT},
                stream=True,
                timeout=(10, 25),
                allow_redirects=True,
            )
            resp.raise_for_status()
            ext = _guess_audio_extension(resp.url or track.stream_url, resp.headers.get("Content-Type", ""))
            final_path = STREAM_CACHE_DIR / f"{key}{ext}"
            part_path = STREAM_CACHE_DIR / f"{key}{ext}.part"

            written = 0
            with open(part_path, "wb") as fh:
                for chunk in resp.iter_content(chunk_size=65536):
                    if self._shutdown_event.is_set():
                        raise RuntimeError("cancelled")
                    if not chunk:
                        continue
                    fh.write(chunk)
                    written += len(chunk)

            if written >= 1024:
                part_path.replace(final_path)
                part_path = None
                self._prune_stream_cache()
        except Exception:
            pass
        finally:
            if acquired:
                self._prefetch_sem.release()
            if part_path and part_path.exists():
                try:
                    part_path.unlink()
                except OSError:
                    pass
            with self._active_lock:
                self._prefetch_inflight.discard(track.id)

    @staticmethod
    def _prune_stream_cache() -> None:
        try:
            files = [
                p
                for p in STREAM_CACHE_DIR.iterdir()
                if p.is_file() and not p.name.endswith(".part")
            ]
            entries: list[tuple[float, int, Path]] = []
            total = 0
            for p in files:
                st = p.stat()
                total += st.st_size
                entries.append((st.st_mtime, st.st_size, p))
            if total <= STREAM_CACHE_MAX_BYTES:
                return
            entries.sort(key=lambda item: item[0])  # Mas antiguos primero (LRU)
            for _mtime, sz, p in entries:
                if total <= STREAM_CACHE_MAX_BYTES:
                    break
                try:
                    p.unlink()
                    total -= sz
                except OSError:
                    # Archivo actualmente abierto en reproduccion: omitir
                    continue
        except OSError:
            pass

    def is_downloading(self, track_id: str) -> bool:
        with self._active_lock:
            return track_id in self._active_downloads

    def save_cover_bytes(self, track_id: str, data: bytes) -> str:
        """Guarda y normaliza una imagen de portada en cache local."""
        if not data:
            return ""
        ensure_data_dirs()
        out_path = COVERS_DIR / f"{_short_hash(track_id)}.jpg"
        try:
            with Image.open(BytesIO(data)) as img:
                rgb = img.convert("RGB")
                rgb.thumbnail((512, 512))
                rgb.save(out_path, format="JPEG", quality=88)
            return str(out_path)
        except Exception:
            return ""

    def cache_cover_from_url(self, track: Track) -> str:
        """Descarga la portada de una pista online si aun no existe en cache."""
        if track.cover_path and Path(track.cover_path).is_file():
            return track.cover_path
        if not track.cover_url:
            return ""
        out_path = COVERS_DIR / f"{_short_hash(track.id)}.jpg"
        if out_path.is_file():
            self.db.update_offline_paths(track.id, cover_path=str(out_path))
            return str(out_path)
        try:
            resp = requests.get(
                track.cover_url,
                headers={"User-Agent": USER_AGENT},
                timeout=10,
            )
            resp.raise_for_status()
            saved = self.save_cover_bytes(track.id, resp.content)
            if saved:
                self.db.update_offline_paths(track.id, cover_path=saved)
            return saved
        except Exception:
            return ""

    def download_track_offline(
        self,
        track: Track,
        progress_cb: Optional[Callable[[DownloadProgress], None]] = None,
        mark_favorite: bool = False,
    ) -> Track:
        """Descarga una pista online a disco para poder reproducirla sin internet."""
        if track.is_live:
            raise ValueError("Las emisoras de radio en vivo no pueden descargarse offline.")

        existing = self.db.get_track(track.id)
        if existing and existing.is_playable_offline():
            if mark_favorite and not existing.is_favorite:
                updated = self.db.set_favorite(existing.id, True)
                return updated or existing
            return existing

        if not track.stream_url:
            raise ValueError("La pista no tiene una URL de descarga disponible.")

        with self._active_lock:
            if track.id in self._active_downloads:
                raise RuntimeError("Esta cancion ya se esta descargando.")
            self._active_downloads.add(track.id)

        ensure_data_dirs()
        part_path: Optional[Path] = None

        try:
            saved_track = self.db.upsert_track(track)
            if mark_favorite and not saved_track.is_favorite:
                saved_track = self.db.set_favorite(saved_track.id, True) or saved_track

            base_name = _sanitize_filename(f"{saved_track.artist} - {saved_track.title}")

            cached_stream = self.get_stream_cache_path(saved_track.id)
            if cached_stream:
                src_cached = Path(cached_stream)
                final_path = OFFLINE_MUSIC_DIR / f"{base_name}_{_short_hash(saved_track.id)}{src_cached.suffix}"
                shutil.copy2(src_cached, final_path)
                downloaded = final_path.stat().st_size
                total_bytes = downloaded
            elif saved_track.source in ("youtube", "soundcloud"):
                final_path, downloaded, total_bytes = self._download_via_ytdlp(
                    saved_track, base_name, progress_cb
                )
            else:
                resp = requests.get(
                    saved_track.stream_url,
                    headers={"User-Agent": USER_AGENT},
                    stream=True,
                    timeout=(12, 35),
                    allow_redirects=True,
                )
                resp.raise_for_status()

                total_bytes = int(resp.headers.get("Content-Length") or 0)
                ext = _guess_audio_extension(
                    resp.url or saved_track.stream_url,
                    resp.headers.get("Content-Type", ""),
                )
                final_path = OFFLINE_MUSIC_DIR / f"{base_name}_{_short_hash(saved_track.id)}{ext}"
                part_path = final_path.with_suffix(ext + ".part")

                downloaded = 0
                if progress_cb:
                    progress_cb(
                        DownloadProgress(
                            track_id=saved_track.id,
                            title=saved_track.title,
                            downloaded_bytes=0,
                            total_bytes=total_bytes,
                            status="downloading",
                        )
                    )

                with open(part_path, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=65536):
                        if not chunk:
                            continue
                        fh.write(chunk)
                        downloaded += len(chunk)
                        if progress_cb:
                            progress_cb(
                                DownloadProgress(
                                    track_id=saved_track.id,
                                    title=saved_track.title,
                                    downloaded_bytes=downloaded,
                                    total_bytes=total_bytes,
                                    status="downloading",
                                )
                            )

                if downloaded < 1024:
                    raise RuntimeError("El archivo descargado esta vacio o es invalido.")

                part_path.replace(final_path)
                part_path = None

            meta = extract_audio_metadata(final_path)
            duration = saved_track.duration
            if duration <= 0 and float(meta["duration"]) > 0:
                duration = float(meta["duration"])

            cover_path = saved_track.cover_path
            if not cover_path or not Path(cover_path).is_file():
                cover_path = self.cache_cover_from_url(saved_track)
                if not cover_path and meta.get("cover_bytes"):
                    cover_path = self.save_cover_bytes(saved_track.id, meta["cover_bytes"])  # type: ignore[arg-type]

            updated = self.db.update_offline_paths(
                saved_track.id,
                local_path=str(final_path),
                cover_path=cover_path,
                is_offline_saved=True,
                duration=duration,
            )

            if progress_cb:
                progress_cb(
                    DownloadProgress(
                        track_id=saved_track.id,
                        title=saved_track.title,
                        downloaded_bytes=downloaded,
                        total_bytes=total_bytes or downloaded,
                        status="completed",
                    )
                )
            return updated or saved_track

        except Exception as exc:
            if part_path and part_path.exists():
                try:
                    part_path.unlink()
                except OSError:
                    pass
            if progress_cb:
                progress_cb(
                    DownloadProgress(
                        track_id=track.id,
                        title=track.title,
                        status="error",
                        error_message=str(exc),
                    )
                )
            raise
        finally:
            with self._active_lock:
                self._active_downloads.discard(track.id)

    @staticmethod
    def _download_via_ytdlp(
        track: Track,
        base_name: str,
        progress_cb: Optional[Callable[[DownloadProgress], None]],
    ) -> tuple[Path, int, int]:
        stem = f"{base_name}_{_short_hash(track.id)}"
        out_tmpl = str(OFFLINE_MUSIC_DIR / f"{stem}.%(ext)s")

        def hook(d: dict) -> None:
            if not progress_cb:
                return
            if d.get("status") == "downloading":
                dl = int(d.get("downloaded_bytes") or 0)
                tot = int(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
                progress_cb(
                    DownloadProgress(
                        track_id=track.id,
                        title=track.title,
                        downloaded_bytes=dl,
                        total_bytes=tot,
                        status="downloading",
                    )
                )

        opts = {
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
            "noplaylist": True,
            "format": "bestaudio[protocol^=http][protocol!=http_dash_segments]/bestaudio/best",
            "outtmpl": out_tmpl,
            "progress_hooks": [hook],
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(track.stream_url, download=True)
            final_path = Path(ydl.prepare_filename(info))

        if not final_path.is_file():
            matches = [
                p for p in OFFLINE_MUSIC_DIR.glob(f"{stem}.*") if not p.name.endswith(".part")
            ]
            if not matches:
                raise RuntimeError("No se pudo guardar el archivo de audio descargado.")
            final_path = matches[0]

        size = final_path.stat().st_size
        if size < 1024:
            raise RuntimeError("El archivo descargado esta vacio o es invalido.")
        return final_path, size, size

    def remove_offline_copy(self, track_id: str) -> Optional[Track]:
        """Elimina la copia descargada en cache; si es solo local, la quita de biblioteca."""
        track = self.db.get_track(track_id)
        if not track:
            return None
        if track.local_path:
            try:
                target = Path(track.local_path).resolve()
                managed_root = OFFLINE_MUSIC_DIR.resolve()
                if managed_root in target.parents and target.is_file():
                    target.unlink()
            except OSError:
                pass

        if track.source == "local":
            self.db.delete_track(track_id, delete_managed_files=False)
            return None

        return self.db.update_offline_paths(
            track_id, local_path="", is_offline_saved=False
        )

    def import_local_files(
        self,
        file_paths: Iterable[str | Path],
        copy_to_library: bool = False,
        mark_favorite: bool = False,
    ) -> list[Track]:
        """Importa archivos de audio locales a la biblioteca offline."""
        ensure_data_dirs()
        imported: list[Track] = []
        for raw_path in file_paths:
            src = Path(raw_path)
            if not src.is_file() or src.suffix.lower() not in SUPPORTED_AUDIO_EXTENSIONS:
                continue

            resolved = src.resolve()
            track_id = f"local:{_short_hash(str(resolved).lower())}"
            meta = extract_audio_metadata(resolved)

            final_path = resolved
            if copy_to_library:
                base_name = _sanitize_filename(f"{meta['artist']} - {meta['title']}")
                dest = OFFLINE_MUSIC_DIR / f"{base_name}_{_short_hash(track_id)}{resolved.suffix.lower()}"
                if not dest.exists():
                    shutil.copy2(resolved, dest)
                final_path = dest

            cover_path = ""
            if meta.get("cover_bytes"):
                cover_path = self.save_cover_bytes(track_id, meta["cover_bytes"])  # type: ignore[arg-type]

            track = Track(
                id=track_id,
                title=str(meta["title"]),
                artist=str(meta["artist"]),
                album=str(meta["album"]),
                genre=str(meta["genre"]),
                duration=float(meta["duration"]),
                source="local",
                local_path=str(final_path),
                cover_path=cover_path,
                is_favorite=mark_favorite,
                is_offline_saved=True,
                is_live=False,
            )
            saved = self.db.upsert_track(track)
            if mark_favorite and not saved.is_favorite:
                saved = self.db.set_favorite(saved.id, True) or saved
            imported.append(saved)
        return imported

    def import_local_folder(
        self,
        folder_path: str | Path,
        copy_to_library: bool = False,
        recursive: bool = True,
    ) -> list[Track]:
        """Escanea una carpeta e importa todas las pistas de audio compatibles."""
        root = Path(folder_path)
        if not root.is_dir():
            return []
        iterator = root.rglob("*") if recursive else root.glob("*")
        files = sorted(
            p for p in iterator if p.is_file() and p.suffix.lower() in SUPPORTED_AUDIO_EXTENSIONS
        )
        return self.import_local_files(files, copy_to_library=copy_to_library)
