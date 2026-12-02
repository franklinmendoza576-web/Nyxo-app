"""Persistencia SQLite para canciones, favoritas, playlists y configuracion."""

from __future__ import annotations

import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Optional

from .config import COVERS_DIR, DB_PATH, OFFLINE_MUSIC_DIR, ensure_data_dirs
from .models import Playlist, Track


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class MusicDatabase:
    """Capa de acceso a datos SQLite segura para multiples hilos."""

    def __init__(self, db_path: Path = DB_PATH) -> None:
        self.db_path = Path(db_path)
        if str(self.db_path) != ":memory:":
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
        else:
            ensure_data_dirs()
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        with self._lock:
            self._conn.execute("PRAGMA foreign_keys = ON;")
            if str(self.db_path) != ":memory:":
                self._conn.execute("PRAGMA journal_mode = WAL;")
            self._init_schema()

    def _init_schema(self) -> None:
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                artist TEXT NOT NULL DEFAULT 'Artista desconocido',
                album TEXT NOT NULL DEFAULT '',
                genre TEXT NOT NULL DEFAULT '',
                duration REAL NOT NULL DEFAULT 0.0,
                source TEXT NOT NULL DEFAULT 'local',
                remote_id TEXT NOT NULL DEFAULT '',
                stream_url TEXT NOT NULL DEFAULT '',
                local_path TEXT NOT NULL DEFAULT '',
                cover_url TEXT NOT NULL DEFAULT '',
                cover_path TEXT NOT NULL DEFAULT '',
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_offline_saved INTEGER NOT NULL DEFAULT 0,
                is_live INTEGER NOT NULL DEFAULT 0,
                play_count INTEGER NOT NULL DEFAULT 0,
                added_at TEXT NOT NULL DEFAULT '',
                last_played_at TEXT NOT NULL DEFAULT ''
            );

            CREATE INDEX IF NOT EXISTS idx_tracks_favorite ON tracks(is_favorite);
            CREATE INDEX IF NOT EXISTS idx_tracks_source ON tracks(source);
            CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);

            CREATE TABLE IF NOT EXISTS playlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS playlist_tracks (
                playlist_id INTEGER NOT NULL,
                track_id TEXT NOT NULL,
                position INTEGER NOT NULL DEFAULT 0,
                added_at TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (playlist_id, track_id),
                FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
                FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    @staticmethod
    def _row_to_track(row: sqlite3.Row) -> Track:
        return Track(
            id=row["id"],
            title=row["title"],
            artist=row["artist"],
            album=row["album"],
            genre=row["genre"],
            duration=float(row["duration"] or 0.0),
            source=row["source"],
            remote_id=row["remote_id"],
            stream_url=row["stream_url"],
            local_path=row["local_path"],
            cover_url=row["cover_url"],
            cover_path=row["cover_path"],
            is_favorite=bool(row["is_favorite"]),
            is_offline_saved=bool(row["is_offline_saved"]),
            is_live=bool(row["is_live"]),
            play_count=int(row["play_count"] or 0),
            added_at=row["added_at"] or "",
            last_played_at=row["last_played_at"] or "",
        )

    def get_track(self, track_id: str) -> Optional[Track]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM tracks WHERE id = ?", (track_id,)
            ).fetchone()
            return self._row_to_track(row) if row else None

    def get_tracks_map(self, track_ids: Iterable[str]) -> dict[str, Track]:
        ids = list(dict.fromkeys(track_ids))
        if not ids:
            return {}
        placeholders = ",".join("?" for _ in ids)
        with self._lock:
            rows = self._conn.execute(
                f"SELECT * FROM tracks WHERE id IN ({placeholders})", ids
            ).fetchall()
            return {r["id"]: self._row_to_track(r) for r in rows}

    def upsert_track(self, track: Track, preserve_user_state: bool = True) -> Track:
        """Inserta o actualiza una pista preservando favoritos y archivos locales si ya existia."""
        with self._lock:
            existing = self.get_track(track.id) if preserve_user_state else None
            now = _utc_now_iso()
            if existing:
                merged = Track(
                    id=track.id,
                    title=track.title or existing.title,
                    artist=track.artist or existing.artist,
                    album=track.album or existing.album,
                    genre=track.genre or existing.genre,
                    duration=track.duration if track.duration > 0 else existing.duration,
                    source=track.source or existing.source,
                    remote_id=track.remote_id or existing.remote_id,
                    stream_url=track.stream_url or existing.stream_url,
                    local_path=track.local_path or existing.local_path,
                    cover_url=track.cover_url or existing.cover_url,
                    cover_path=track.cover_path or existing.cover_path,
                    is_favorite=existing.is_favorite or track.is_favorite,
                    is_offline_saved=existing.is_offline_saved or track.is_offline_saved,
                    is_live=track.is_live,
                    play_count=max(existing.play_count, track.play_count),
                    added_at=existing.added_at or track.added_at or now,
                    last_played_at=existing.last_played_at or track.last_played_at,
                )
            else:
                merged = Track(
                    id=track.id,
                    title=track.title or "Sin titulo",
                    artist=track.artist or "Artista desconocido",
                    album=track.album,
                    genre=track.genre,
                    duration=track.duration,
                    source=track.source,
                    remote_id=track.remote_id,
                    stream_url=track.stream_url,
                    local_path=track.local_path,
                    cover_url=track.cover_url,
                    cover_path=track.cover_path,
                    is_favorite=track.is_favorite,
                    is_offline_saved=track.is_offline_saved,
                    is_live=track.is_live,
                    play_count=track.play_count,
                    added_at=track.added_at or now,
                    last_played_at=track.last_played_at,
                )

            self._conn.execute(
                """
                INSERT INTO tracks (
                    id, title, artist, album, genre, duration, source, remote_id,
                    stream_url, local_path, cover_url, cover_path, is_favorite,
                    is_offline_saved, is_live, play_count, added_at, last_played_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title,
                    artist = excluded.artist,
                    album = excluded.album,
                    genre = excluded.genre,
                    duration = excluded.duration,
                    source = excluded.source,
                    remote_id = excluded.remote_id,
                    stream_url = excluded.stream_url,
                    local_path = excluded.local_path,
                    cover_url = excluded.cover_url,
                    cover_path = excluded.cover_path,
                    is_favorite = excluded.is_favorite,
                    is_offline_saved = excluded.is_offline_saved,
                    is_live = excluded.is_live,
                    play_count = excluded.play_count,
                    added_at = excluded.added_at,
                    last_played_at = excluded.last_played_at
                """,
                (
                    merged.id,
                    merged.title,
                    merged.artist,
                    merged.album,
                    merged.genre,
                    merged.duration,
                    merged.source,
                    merged.remote_id,
                    merged.stream_url,
                    merged.local_path,
                    merged.cover_url,
                    merged.cover_path,
                    1 if merged.is_favorite else 0,
                    1 if merged.is_offline_saved else 0,
                    1 if merged.is_live else 0,
                    merged.play_count,
                    merged.added_at,
                    merged.last_played_at,
                ),
            )
            self._conn.commit()
            return merged

    def list_tracks(
        self,
        favorites_only: bool = False,
        offline_only: bool = False,
        source: Optional[str] = None,
        query: str = "",
        exclude_live: bool = False,
    ) -> list[Track]:
        clauses: list[str] = []
        params: list[object] = []

        if favorites_only:
            clauses.append("is_favorite = 1")
        if offline_only:
            clauses.append("is_offline_saved = 1 AND is_live = 0 AND local_path != ''")
        if source:
            clauses.append("source = ?")
            params.append(source)
        if exclude_live:
            clauses.append("is_live = 0")
        if query.strip():
            like = f"%{query.strip().lower()}%"
            clauses.append(
                "(LOWER(title) LIKE ? OR LOWER(artist) LIKE ? OR LOWER(album) LIKE ? OR LOWER(genre) LIKE ?)"
            )
            params.extend([like, like, like, like])

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"""
            SELECT * FROM tracks
            {where_sql}
            ORDER BY is_favorite DESC, added_at DESC, title COLLATE NOCASE ASC
        """
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
            tracks = [self._row_to_track(r) for r in rows]

        if offline_only:
            tracks = [t for t in tracks if t.is_playable_offline()]
        return tracks

    def list_recent_tracks(self, limit: int = 30) -> list[Track]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT * FROM tracks
                WHERE last_played_at != ''
                ORDER BY last_played_at DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
            return [self._row_to_track(r) for r in rows]

    def set_favorite(self, track_id: str, favorite: bool) -> Optional[Track]:
        with self._lock:
            self._conn.execute(
                "UPDATE tracks SET is_favorite = ? WHERE id = ?",
                (1 if favorite else 0, track_id),
            )
            self._conn.commit()
            return self.get_track(track_id)

    def update_offline_paths(
        self,
        track_id: str,
        local_path: Optional[str] = None,
        cover_path: Optional[str] = None,
        is_offline_saved: Optional[bool] = None,
        duration: Optional[float] = None,
    ) -> Optional[Track]:
        with self._lock:
            track = self.get_track(track_id)
            if not track:
                return None
            new_local = track.local_path if local_path is None else local_path
            new_cover = track.cover_path if cover_path is None else cover_path
            new_saved = (
                track.is_offline_saved
                if is_offline_saved is None
                else is_offline_saved
            )
            new_dur = track.duration if duration is None else duration
            self._conn.execute(
                """
                UPDATE tracks
                SET local_path = ?, cover_path = ?, is_offline_saved = ?, duration = ?
                WHERE id = ?
                """,
                (new_local, new_cover, 1 if new_saved else 0, new_dur, track_id),
            )
            self._conn.commit()
            return self.get_track(track_id)

    def record_play(self, track_id: str) -> None:
        with self._lock:
            self._conn.execute(
                """
                UPDATE tracks
                SET play_count = play_count + 1, last_played_at = ?
                WHERE id = ?
                """,
                (_utc_now_iso(), track_id),
            )
            self._conn.commit()

    def delete_track(self, track_id: str, delete_managed_files: bool = False) -> bool:
        with self._lock:
            track = self.get_track(track_id)
            if not track:
                return False
            self._conn.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
            self._conn.commit()

        if delete_managed_files:
            self._safe_delete_managed_file(track.local_path, OFFLINE_MUSIC_DIR)
            self._safe_delete_managed_file(track.cover_path, COVERS_DIR)
        return True

    @staticmethod
    def _safe_delete_managed_file(file_path: str, allowed_root: Path) -> None:
        if not file_path:
            return
        try:
            target = Path(file_path).resolve()
            root = allowed_root.resolve()
            if root in target.parents and target.is_file():
                target.unlink()
        except OSError:
            pass

    # --- Playlists ---

    def create_playlist(self, name: str, description: str = "") -> Playlist:
        clean_name = name.strip()
        if not clean_name:
            raise ValueError("El nombre de la playlist no puede estar vacio.")
        now = _utc_now_iso()
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO playlists (name, description, created_at) VALUES (?, ?, ?)",
                (clean_name, description.strip(), now),
            )
            self._conn.commit()
            return Playlist(
                id=int(cur.lastrowid),
                name=clean_name,
                description=description.strip(),
                created_at=now,
                track_count=0,
            )

    def list_playlists(self) -> list[Playlist]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT p.*, COUNT(pt.track_id) AS track_count
                FROM playlists p
                LEFT JOIN playlist_tracks pt ON p.id = pt.playlist_id
                GROUP BY p.id
                ORDER BY p.name COLLATE NOCASE ASC
                """
            ).fetchall()
            return [
                Playlist(
                    id=int(r["id"]),
                    name=r["name"],
                    description=r["description"],
                    created_at=r["created_at"],
                    track_count=int(r["track_count"] or 0),
                )
                for r in rows
            ]

    def rename_playlist(self, playlist_id: int, new_name: str) -> None:
        clean_name = new_name.strip()
        if not clean_name:
            raise ValueError("El nombre de la playlist no puede estar vacio.")
        with self._lock:
            self._conn.execute(
                "UPDATE playlists SET name = ? WHERE id = ?",
                (clean_name, playlist_id),
            )
            self._conn.commit()

    def delete_playlist(self, playlist_id: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))
            self._conn.commit()

    def add_track_to_playlist(self, playlist_id: int, track_id: str) -> None:
        with self._lock:
            row = self._conn.execute(
                "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            next_pos = int(row["next_pos"]) if row else 0
            self._conn.execute(
                """
                INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at)
                VALUES (?, ?, ?, ?)
                """,
                (playlist_id, track_id, next_pos, _utc_now_iso()),
            )
            self._conn.commit()

    def remove_track_from_playlist(self, playlist_id: int, track_id: str) -> None:
        with self._lock:
            self._conn.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
                (playlist_id, track_id),
            )
            self._conn.commit()

    def get_playlist_tracks(self, playlist_id: int) -> list[Track]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT t.*
                FROM tracks t
                JOIN playlist_tracks pt ON t.id = pt.track_id
                WHERE pt.playlist_id = ?
                ORDER BY pt.position ASC, pt.added_at ASC
                """,
                (playlist_id,),
            ).fetchall()
            return [self._row_to_track(r) for r in rows]

    # --- Settings ---

    def get_setting(self, key: str, default: str = "") -> str:
        with self._lock:
            row = self._conn.execute(
                "SELECT value FROM settings WHERE key = ?", (key,)
            ).fetchone()
            return str(row["value"]) if row else default

    def set_setting(self, key: str, value: str) -> None:
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (key, str(value)),
            )
            self._conn.commit()

    def get_library_stats(self) -> dict[str, int]:
        with self._lock:
            all_tracks = self.list_tracks()
        offline_ready = [t for t in all_tracks if t.is_playable_offline()]
        favorites = [t for t in all_tracks if t.is_favorite]
        fav_offline = [t for t in favorites if t.is_playable_offline()]
        radios = [t for t in all_tracks if t.is_live]

        cache_bytes = 0
        for t in offline_ready:
            try:
                p = Path(t.local_path)
                if p.is_file():
                    cache_bytes += p.stat().st_size
            except OSError:
                pass

        return {
            "total_tracks": len(all_tracks),
            "offline_tracks": len(offline_ready),
            "favorite_tracks": len(favorites),
            "favorite_offline_ready": len(fav_offline),
            "radio_stations": len(radios),
            "cache_bytes": cache_bytes,
        }
