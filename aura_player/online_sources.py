"""Clientes de catalogos musicales gratuitos online (YouTube Audio, Audius, Internet Archive y Radios)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
import socket
import threading
import time
from typing import Optional
from urllib.parse import quote

import requests
from requests.adapters import HTTPAdapter
import yt_dlp

from .config import USER_AGENT
from .database import MusicDatabase
from .models import Track

AUDIUS_BASE = "https://api.audius.co/v1"
AUDIUS_APP_NAME = "Nyxo"
DEEZER_BASE = "https://api.deezer.com"
YOUTUBE_SEARCH_URL = "https://www.youtube.com/results"
YOUTUBE_SUGGEST_URL = "https://suggestqueries.google.com/complete/search"
YTM_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search"
YTM_SUGGEST_URL = "https://music.youtube.com/youtubei/v1/music/get_search_suggestions"
_YTM_CONTEXT = {"client": {"clientName": "WEB_REMIX", "clientVersion": "1.20240529.01.00", "hl": "es"}}
_NOISE_META_PARTS = {
    "canción",
    "cancion",
    "song",
    "vídeo",
    "video",
    "sencillo",
    "single",
    "ep",
    "álbum",
    "album",
}
ARCHIVE_SEARCH_URL = "https://archive.org/advancedsearch.php"
ARCHIVE_META_URL = "https://archive.org/metadata"
RADIO_HOSTS = (
    "https://de1.api.radio-browser.info",
    "https://all.api.radio-browser.info",
)


def _prefer_ipv4_for_urllib3() -> None:
    """Evita bloqueos DNS/IPv6 en Windows que anaden ~4s de latencia al buscar."""
    try:
        import urllib3.util.connection as urllib3_cn

        if hasattr(urllib3_cn, "allowed_gai_family"):
            urllib3_cn.allowed_gai_family = lambda: socket.AF_INET
    except Exception:
        pass


_prefer_ipv4_for_urllib3()

_REMIX_WORDS = ("remix", "edit", "bootleg", "mashup", "rework", "flip", "cover", "mix")
_NOISY_TITLE_TAGS = re.compile(
    r"\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|"
    r"video\s*oficial|audio\s*oficial|lyrics?|letra(?:/lyrics)?|hd|4k|remastered|"
    r"feat\.?[^\)\]]*|ft\.?[^\)\]]*)[\)\]]",
    re.IGNORECASE,
)


class OnlineSourceError(RuntimeError):
    """Error al consultar una fuente musical en linea."""


def _parse_duration_str(raw: object) -> float:
    if raw is None:
        return 0.0
    if isinstance(raw, (int, float)):
        return max(0.0, float(raw))
    text = str(raw).strip()
    if not text:
        return 0.0
    try:
        return max(0.0, float(text))
    except ValueError:
        pass
    parts = text.split(":")
    try:
        nums = [float(p) for p in parts]
        if len(nums) == 2:
            return nums[0] * 60 + nums[1]
        if len(nums) == 3:
            return nums[0] * 3600 + nums[1] * 60 + nums[2]
    except ValueError:
        return 0.0
    return 0.0


def _sanitize_archive_query(query: str) -> str:
    cleaned = re.sub(r"[^\w\s\-]", " ", query).strip()
    return re.sub(r"\s+", " ", cleaned)


def _resolve_audius_title_artist(raw_title: str, uploader: str, is_verified: bool) -> tuple[str, str]:
    """Distingue entre artista real y usuario que subio un remix/cover en Audius."""
    title = (raw_title or "Sin titulo").strip()
    up = (uploader or "Artista Audius").strip()
    low_title = title.lower()
    is_remix = any(w in low_title for w in _REMIX_WORDS)

    if is_verified:
        return title, up

    if " - " in title:
        left, right = title.split(" - ", 1)
        left_clean = left.strip()
        right_clean = right.strip()
        if 2 <= len(left_clean) <= 36 and right_clean:
            if up.lower() in left_clean.lower() or left_clean.lower() in up.lower():
                return right_clean, up
            role = "Remix" if is_remix else "Subida"
            return right_clean, f"{left_clean} ({role}: {up})"

    if is_remix:
        return title, f"{up} (Remix)"
    return title, up


def _parse_youtube_title_artist(raw_title: str, channel: str) -> tuple[str, str]:
    """Extrae titulo y artista limpios desde resultados musicales de YouTube."""
    ch = (channel or "YouTube Music").strip()
    ch_clean = re.sub(r"\s*-\s*Topic$", "", ch, flags=re.IGNORECASE).strip()
    cleaned = _NOISY_TITLE_TAGS.sub("", (raw_title or "Sin titulo")).strip(" -–|")
    if not cleaned:
        cleaned = (raw_title or "Sin titulo").strip()

    for sep in (" - ", " – ", " — "):
        if sep in cleaned:
            left, right = cleaned.split(sep, 1)
            l_str = left.strip()
            r_str = right.strip()
            if l_str and r_str:
                # Verificar si la izquierda parece artista (ej. canal coincide o right no tiene conectores)
                ch_words = [w for w in ch_clean.lower().split() if len(w) >= 3 and w not in ("official", "music", "records")]
                if any(w in l_str.lower() for w in ch_words):
                    return r_str, l_str
                if any(w in r_str.lower() for w in ch_words):
                    return l_str, r_str
                # Por defecto en musica de YouTube: "Artista - Cancion"
                if len(l_str) <= 45:
                    return r_str, l_str
                return l_str, r_str
    return cleaned, ch_clean


def _extract_yt_initial_data(html_text: str) -> Optional[dict]:
    match = re.search(r"(?:var\s+ytInitialData|window\[['\"]ytInitialData['\"]\])\s*=\s*", html_text)
    if not match:
        return None
    decoder = json.JSONDecoder()
    try:
        parsed, _ = decoder.raw_decode(html_text, match.end())
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _parse_youtube_html_tracks(html_text: str, limit: int = 12) -> list[Track]:
    """Extrae pistas directamente de ytInitialData sin invocar el subproceso lento ytsearch."""
    root = _extract_yt_initial_data(html_text)
    if not root:
        return []

    tracks: list[Track] = []
    seen_vids: set[str] = set()
    stack: list[object] = [root]
    while stack and len(tracks) < limit:
        node = stack.pop()
        if isinstance(node, list):
            for item in reversed(node):
                stack.append(item)
            continue
        if not isinstance(node, dict):
            continue

        vr = node.get("videoRenderer")
        if isinstance(vr, dict):
            vid = str(vr.get("videoId") or "").strip()
            if vid and vid not in seen_vids:
                seen_vids.add(vid)
                overlays = vr.get("thumbnailOverlays") or []
                is_live = any(
                    (ov.get("thumbnailOverlayTimeStatusRenderer") or {}).get("style") == "LIVE"
                    for ov in overlays
                    if isinstance(ov, dict)
                )
                dur = _parse_duration_str((vr.get("lengthText") or {}).get("simpleText"))
                if not is_live and (dur == 0 or (35 <= dur <= 900)):
                    title_obj = vr.get("title") or {}
                    raw_title = "".join(r.get("text", "") for r in (title_obj.get("runs") or [])) or str(
                        title_obj.get("simpleText") or ""
                    )
                    owner_obj = (
                        vr.get("ownerText") or vr.get("longBylineText") or vr.get("shortBylineText") or {}
                    )
                    channel = "".join(r.get("text", "") for r in (owner_obj.get("runs") or [])) or str(
                        owner_obj.get("simpleText") or "YouTube"
                    )
                    title, artist = _parse_youtube_title_artist(raw_title or "Sin titulo", channel or "YouTube")
                    thumbs = (vr.get("thumbnail") or {}).get("thumbnails") or []
                    cover_url = str(thumbs[-1].get("url") or "") if thumbs else ""
                    if cover_url.startswith("//"):
                        cover_url = "https:" + cover_url
                    if not cover_url:
                        cover_url = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                    tracks.append(
                        Track(
                            id=f"youtube:{vid}",
                            title=title,
                            artist=artist,
                            album="Completa",
                            genre="Musica",
                            duration=dur,
                            source="youtube",
                            remote_id=vid,
                            stream_url=f"https://www.youtube.com/watch?v={vid}",
                            cover_url=cover_url,
                            is_live=False,
                        )
                    )
                    continue

        for val in reversed(list(node.values())):
            if isinstance(val, (dict, list)):
                stack.append(val)
    return tracks


def check_internet_available(timeout: float = 3.5) -> bool:
    """Comprueba rapidamente si hay conectividad con los catalogos musicales."""
    for url in ("https://api.audius.co", "https://www.youtube.com", "https://archive.org"):
        try:
            resp = requests.head(
                url,
                headers={"User-Agent": USER_AGENT},
                timeout=timeout,
                allow_redirects=True,
            )
            if resp.status_code < 500:
                return True
        except Exception:
            continue
    return False


class OnlineCatalogService:
    """Servicio unificado para buscar y descargar musica completa gratuita cuando hay internet."""

    def __init__(self, db: Optional[MusicDatabase] = None) -> None:
        self.db = db
        self._session = requests.Session()
        adapter = HTTPAdapter(pool_connections=10, pool_maxsize=16)
        self._session.mount("https://", adapter)
        self._session.mount("http://", adapter)
        self._session.headers.update({"User-Agent": USER_AGENT})
        self._resolved_cache: dict[str, tuple[str, dict[str, str], float]] = {}
        self._search_cache: dict[tuple[str, str, int], tuple[float, list[Track]]] = {}
        self._suggest_cache: dict[str, tuple[float, list[dict]]] = {}
        self._cache_lock = threading.Lock()
        self._resolve_lock = threading.Lock()
        self._track_locks: dict[str, threading.Lock] = {}
        self._prewarm_inflight: set[str] = set()
        self._prewarm_sem = threading.Semaphore(3)

    def enrich_tracks(self, tracks: list[Track]) -> list[Track]:
        """Combina resultados online con el estado guardado en SQLite (favoritos/offline)."""
        if not self.db or not tracks:
            return tracks
        existing_map = self.db.get_tracks_map(t.id for t in tracks)
        enriched: list[Track] = []
        for t in tracks:
            saved = existing_map.get(t.id)
            if saved:
                enriched.append(
                    Track(
                        id=t.id,
                        title=t.title or saved.title,
                        artist=t.artist or saved.artist,
                        album=t.album or saved.album,
                        genre=t.genre or saved.genre,
                        duration=t.duration if t.duration > 0 else saved.duration,
                        source=t.source,
                        remote_id=t.remote_id,
                        stream_url=t.stream_url or saved.stream_url,
                        local_path=saved.local_path,
                        cover_url=t.cover_url or saved.cover_url,
                        cover_path=saved.cover_path,
                        is_favorite=saved.is_favorite,
                        is_offline_saved=saved.is_offline_saved,
                        is_live=t.is_live,
                        play_count=saved.play_count,
                        added_at=saved.added_at,
                        last_played_at=saved.last_played_at,
                    )
                )
            else:
                enriched.append(t)
        return enriched

    # --- Resolucion diferida de audio completo (YouTube / SoundCloud) ---

    def resolve_playable_stream(self, track: Track) -> tuple[str, dict[str, str]]:
        """Resuelve la URL directa de audio completo cuando se va a reproducir."""
        if track.source not in ("youtube", "soundcloud"):
            return track.stream_url, {}

        with self._resolve_lock:
            now = time.monotonic()
            cached = self._resolved_cache.get(track.id)
            if cached and cached[2] > now:
                return cached[0], cached[1]
            t_lock = self._track_locks.setdefault(track.id, threading.Lock())

        with t_lock:
            now = time.monotonic()
            with self._resolve_lock:
                cached = self._resolved_cache.get(track.id)
                if cached and cached[2] > now:
                    return cached[0], cached[1]

            opts = {
                "quiet": True,
                "no_warnings": True,
                "noplaylist": True,
                "source_address": "0.0.0.0",
                "socket_timeout": 10,
                "format": "bestaudio[protocol^=http][protocol!=http_dash_segments]/bestaudio/best",
            }
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(track.stream_url, download=False)
                direct_url = str(info.get("url") or "")
                if not direct_url:
                    raise OnlineSourceError("No se encontro un flujo de audio reproducible.")
                headers = {str(k): str(v) for k, v in (info.get("http_headers") or {}).items()}
                with self._resolve_lock:
                    self._resolved_cache[track.id] = (direct_url, headers, time.monotonic() + 1200.0)
                return direct_url, headers
            except Exception as exc:
                raise OnlineSourceError(f"No se pudo cargar el audio: {exc}") from exc

    def prewarm_tracks(self, tracks: list[Track], max_tracks: int = 5) -> None:
        """Pre-resuelve en paralelo las URLs directas para que cambiar de cancion sea instantaneo."""
        count = 0
        for track in tracks:
            if count >= max_tracks:
                break
            if track.source not in ("youtube", "soundcloud") or track.has_local_file():
                continue
            with self._resolve_lock:
                now = time.monotonic()
                cached = self._resolved_cache.get(track.id)
                if (cached and cached[2] > now) or track.id in self._prewarm_inflight:
                    continue
                self._prewarm_inflight.add(track.id)
            count += 1
            threading.Thread(
                target=self._prewarm_worker,
                args=(track,),
                daemon=True,
                name=f"aura-warm-{track.id[:12]}",
            ).start()

    def _prewarm_worker(self, track: Track) -> None:
        acquired = False
        try:
            if self._prewarm_sem.acquire(timeout=8.0):
                acquired = True
                self.resolve_playable_stream(track)
        except Exception:
            pass
        finally:
            if acquired:
                self._prewarm_sem.release()
            with self._resolve_lock:
                self._prewarm_inflight.discard(track.id)

    def get_autoplay_tracks(self, seed_track: Track, limit: int = 8) -> list[Track]:
        """Obtiene canciones relacionadas para reproduccion continua en modo online."""
        artist_clean = re.sub(r"\s*\((?:Remix|Subida):[^\)]*\)", "", seed_track.artist, flags=re.IGNORECASE)
        artist_clean = artist_clean.split(",")[0].strip()
        if artist_clean and artist_clean.lower() not in ("artista desconocido", "youtube", "youtube music"):
            try:
                tracks = self.search_youtube_music(f"{artist_clean} canciones", limit=limit)
                filtered = [t for t in tracks if t.id != seed_track.id]
                if filtered:
                    return filtered
            except Exception:
                pass
        try:
            trending = self.get_audius_trending(limit=limit)
            return [t for t in trending if t.id != seed_track.id]
        except Exception:
            return []

    # --- Precalentado de conexiones & Sugerencias en vivo ---

    def prewarm_connections(self) -> None:
        """Abre la sesion keep-alive TLS con YouTube Music y Audius al iniciar la app."""
        for url in ("https://music.youtube.com/", AUDIUS_BASE):
            try:
                self._session.head(url, timeout=(2.0, 2.0))
            except Exception:
                pass

    @staticmethod
    def _upgrade_ytm_cover(thumbs: list[dict], vid: str) -> str:
        cover_url = str(thumbs[-1].get("url") or "") if thumbs else ""
        if cover_url.startswith("//"):
            cover_url = "https:" + cover_url
        if cover_url:
            cover_url = re.sub(r"=w\d+-h\d+[^&]*", "=w480-h480-l90-rj", cover_url)
            return cover_url
        return f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"

    def _parse_ytm_responsive_item(self, mr: dict) -> Optional[Track]:
        """Convierte un musicResponsiveListItemRenderer (busqueda o sugerencia) en Track."""
        overlay = mr.get("overlay") or {}
        play_btn = (overlay.get("musicItemThumbnailOverlayRenderer") or {}).get("content", {}).get(
            "musicPlayButtonRenderer", {}
        )
        vid = str(
            (play_btn.get("playNavigationEndpoint") or {}).get("watchEndpoint", {}).get("videoId")
            or (mr.get("playlistItemData") or {}).get("videoId")
            or ""
        ).strip()

        flex_cols = mr.get("flexColumns") or []
        if not flex_cols:
            return None

        col0_runs = ((flex_cols[0].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}).get(
            "runs"
        ) or []
        if not vid:
            for r in col0_runs:
                w = ((r.get("navigationEndpoint") or {}).get("watchEndpoint") or {}).get("videoId")
                if w:
                    vid = str(w).strip()
                    break
        if not vid:
            return None

        title = "".join(str(r.get("text") or "") for r in col0_runs).strip() or "Sin titulo"
        col1_runs = (
            ((flex_cols[1].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}).get("runs") or []
            if len(flex_cols) > 1
            else []
        )
        col2_runs = (
            ((flex_cols[2].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}).get("runs") or []
            if len(flex_cols) > 2
            else []
        )

        # Separar partes " • " en col1 (Artista • Album • 3:20)
        segments: list[list[dict]] = [[]]
        for r in col1_runs:
            txt = str(r.get("text") or "")
            if txt.strip() in ("•", "·"):
                segments.append([])
            else:
                segments[-1].append(r)

        artist_parts: list[str] = []
        album = ""
        dur = 0.0
        for seg in segments:
            seg_text = "".join(str(r.get("text") or "") for r in seg).strip()
            if not seg_text:
                continue
            low_seg = seg_text.lower()
            if low_seg in _NOISE_META_PARTS:
                continue
            if any(w in low_seg for w in ("reproducciones", "visualizaciones", "views", "oyentes")):
                continue
            if re.match(r"^\d+(?::\d{2}){1,2}$", seg_text):
                dur = _parse_duration_str(seg_text)
                continue
            page_types = [
                (
                    ((r.get("navigationEndpoint") or {}).get("browseEndpoint") or {})
                    .get("browseEndpointContextSupportedConfigs", {})
                    .get("browseEndpointContextMusicConfig", {})
                    .get("pageType", "")
                )
                for r in seg
            ]
            if "MUSIC_PAGE_TYPE_ALBUM" in page_types:
                album = seg_text
                continue
            if not artist_parts:
                artist_parts.append(seg_text)
            elif "MUSIC_PAGE_TYPE_ARTIST" in page_types:
                artist_parts.append(seg_text)

        if not album and col2_runs:
            c2_text = "".join(str(r.get("text") or "") for r in col2_runs).strip()
            if c2_text and not any(w in c2_text.lower() for w in ("reproducciones", "visualizaciones", "views")):
                album = c2_text

        if dur > 0 and (dur < 35 or dur > 900):
            return None

        artist = ", ".join(artist_parts).strip() or "YouTube Music"
        thumbs = ((mr.get("thumbnail") or {}).get("musicThumbnailRenderer") or {}).get("thumbnail", {}).get(
            "thumbnails"
        ) or []
        return Track(
            id=f"youtube:{vid}",
            title=title,
            artist=artist,
            album=album or "Completa",
            genre="Musica",
            duration=dur,
            source="youtube",
            remote_id=vid,
            stream_url=f"https://www.youtube.com/watch?v={vid}",
            cover_url=self._upgrade_ytm_cover(thumbs, vid),
            is_live=False,
        )

    def _search_ytm_innertube(self, clean: str, limit: int = 12) -> list[Track]:
        resp = self._session.post(
            YTM_SEARCH_URL,
            json={
                "context": _YTM_CONTEXT,
                "query": clean,
                "params": "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D",
            },
            timeout=(2.5, 4.5),
        )
        resp.raise_for_status()
        payload = resp.json()
        tracks: list[Track] = []
        seen_ids: set[str] = set()
        stack: list[object] = [payload]
        while stack and len(tracks) < limit:
            node = stack.pop()
            if isinstance(node, list):
                for item in reversed(node):
                    stack.append(item)
                continue
            if not isinstance(node, dict):
                continue
            mr = node.get("musicResponsiveListItemRenderer")
            if isinstance(mr, dict):
                tr = self._parse_ytm_responsive_item(mr)
                if tr and tr.id not in seen_ids:
                    seen_ids.add(tr.id)
                    tracks.append(tr)
                continue
            for val in reversed(list(node.values())):
                if isinstance(val, (dict, list)):
                    stack.append(val)
        return tracks

    def _fetch_ytm_suggestions(self, clean: str) -> list[dict]:
        resp = self._session.post(
            YTM_SUGGEST_URL,
            json={"context": _YTM_CONTEXT, "input": clean},
            timeout=(1.8, 2.2),
        )
        resp.raise_for_status()
        payload = resp.json()
        song_hits: list[dict] = []
        query_hits: list[dict] = []
        seen_keys: set[str] = set()
        q_low = clean.lower()

        for sec in payload.get("contents") or []:
            items = (sec.get("searchSuggestionsSectionRenderer") or {}).get("contents") or []
            for it in items:
                mr = it.get("musicResponsiveListItemRenderer")
                if isinstance(mr, dict):
                    tr = self._parse_ytm_responsive_item(mr)
                    if tr:
                        key = f"{tr.title.lower()}::{tr.artist.lower()}"
                        if key not in seen_keys:
                            seen_keys.add(key)
                            song_hits.append(
                                {
                                    "kind": "song",
                                    "title": tr.title,
                                    "artist": tr.artist,
                                    "sub": f"Cancion · {tr.artist}",
                                    "query": f"{tr.title} {tr.artist}",
                                    "track": tr,
                                }
                            )
                    continue
                sr = it.get("searchSuggestionRenderer")
                if isinstance(sr, dict):
                    runs = ((sr.get("suggestion") or {}).get("runs")) or []
                    text = "".join(str(r.get("text") or "") for r in runs).strip()
                    if not text:
                        text = str(
                            ((sr.get("navigationEndpoint") or {}).get("searchEndpoint") or {}).get("query") or ""
                        ).strip()
                    if text and text.lower() != q_low and text.lower() not in seen_keys:
                        seen_keys.add(text.lower())
                        query_hits.append(
                            {
                                "kind": "query",
                                "title": text,
                                "artist": "",
                                "sub": "Buscar en Nyxo",
                                "query": text,
                            }
                        )
        return song_hits + query_hits

    def _fetch_yt_autocomplete(self, query: str) -> list[str]:
        try:
            resp = self._session.get(
                YOUTUBE_SUGGEST_URL,
                params={"client": "firefox", "ds": "yt", "q": query},
                timeout=(1.8, 2.0),
            )
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, list) and len(payload) >= 2 and isinstance(payload[1], list):
                return [str(s).strip() for s in payload[1] if str(s).strip()][:5]
        except Exception:
            pass
        return []

    def get_live_suggestions(
        self,
        query: str,
        local_tracks: list[Track] | tuple[Track, ...] = (),
        history_tracks: list[Track] | tuple[Track, ...] = (),
        offline_mode: bool = False,
        limit: int = 7,
    ) -> list[dict]:
        """Combina coincidencias instantaneas locales + sugerencias rapidas de canciones en vivo."""
        clean = query.strip()
        if not clean:
            return []
        q_low = clean.lower()

        suggestions: list[dict] = []
        seen_keys: set[str] = set()

        # 1. Coincidencias locales/offline e historial (0 ms)
        scored_local: list[tuple[int, Track]] = []
        pool_seen_ids: set[str] = set()
        for t in (*local_tracks, *history_tracks):
            if t.id in pool_seen_ids:
                continue
            pool_seen_ids.add(t.id)
            t_low = t.title.lower()
            a_low = t.artist.lower()
            if q_low in t_low or q_low in a_low:
                score = 0 if (t_low.startswith(q_low) or a_low.startswith(q_low)) else 1
                scored_local.append((score, t))
        scored_local.sort(key=lambda pair: (pair[0], not pair[1].is_playable_offline(), pair[1].title.lower()))
        for _, t in scored_local[:3]:
            key = f"{t.title.lower()}::{t.artist.lower()}"
            if key in seen_keys:
                continue
            seen_keys.add(key)
            suggestions.append(
                {
                    "kind": "local",
                    "title": t.title,
                    "artist": t.artist,
                    "sub": "Offline" if t.is_playable_offline() else "Historial",
                    "query": f"{t.title} {t.artist}",
                    "track": t,
                }
            )

        if offline_mode or len(clean) < 2 or len(suggestions) >= limit:
            return suggestions[:limit]

        # 2. Sugerencias online en vivo via YouTube Music WEB_REMIX (~280-600 ms) con cache 120s
        now = time.monotonic()
        online_items: Optional[list[dict]] = None
        with self._cache_lock:
            cached = self._suggest_cache.get(q_low)
            if cached and cached[0] > now:
                online_items = list(cached[1])

        if online_items is None:
            online_items = []
            try:
                online_items = self._fetch_ytm_suggestions(clean)
            except Exception:
                online_items = []

            if not online_items:
                for q_text in self._fetch_yt_autocomplete(clean):
                    if q_text.lower() != q_low:
                        online_items.append(
                            {
                                "kind": "query",
                                "title": q_text,
                                "artist": "",
                                "sub": "Buscar en Nyxo",
                                "query": q_text,
                            }
                        )

            if online_items:
                with self._cache_lock:
                    self._suggest_cache[q_low] = (time.monotonic() + 120.0, list(online_items))

        for item in online_items:
            if len(suggestions) >= limit:
                break
            key = (
                f"{item['title'].lower()}::{item['artist'].lower()}"
                if item.get("artist")
                else item["query"].lower()
            )
            if key in seen_keys:
                continue
            seen_keys.add(key)
            suggestions.append(item)

        return suggestions[:limit]

    # --- YouTube Music / Audio completo (rapido con WEB_REMIX + ytInitialData + fallback yt-dlp) ---

    def _search_youtube_ytdlp_fallback(self, clean: str, limit: int) -> list[Track]:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "extract_flat": True,
            "noplaylist": True,
            "source_address": "0.0.0.0",
            "socket_timeout": 10,
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"ytsearch{min(20, limit + 6)}:{clean}", download=False)
        entries = info.get("entries") or []
        tracks: list[Track] = []
        for e in entries:
            vid = str(e.get("id") or "").strip()
            page_url = str(e.get("url") or "").strip()
            if not vid or not page_url:
                continue
            dur = float(e.get("duration") or 0.0)
            if dur > 0 and (dur < 35 or dur > 900):
                continue
            raw_title = str(e.get("title") or "Sin titulo")
            channel = str(e.get("channel") or e.get("uploader") or "YouTube")
            title, artist = _parse_youtube_title_artist(raw_title, channel)
            thumbs = e.get("thumbnails") or []
            cover_url = str(thumbs[-1].get("url") or "") if thumbs else ""
            if not cover_url:
                cover_url = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            tracks.append(
                Track(
                    id=f"youtube:{vid}",
                    title=title,
                    artist=artist,
                    album="Completa",
                    genre="Musica",
                    duration=dur,
                    source="youtube",
                    remote_id=vid,
                    stream_url=page_url,
                    cover_url=cover_url,
                    is_live=False,
                )
            )
            if len(tracks) >= limit:
                break
        return tracks

    def search_youtube_music(self, query: str = "", limit: int = 12) -> list[Track]:
        clean = query.strip() or "top music hits official audio"
        cache_key = ("youtube", clean.lower(), limit)
        with self._cache_lock:
            cached = self._search_cache.get(cache_key)
            if cached and cached[0] > time.monotonic():
                return self.enrich_tracks(list(cached[1]))

        tracks: list[Track] = []
        last_exc: Optional[Exception] = None
        try:
            tracks = self._search_ytm_innertube(clean, limit=limit)
        except Exception as exc:
            last_exc = exc

        if not tracks:
            try:
                resp = self._session.get(
                    YOUTUBE_SEARCH_URL,
                    params={"search_query": clean},
                    headers={"Accept-Language": "es-419,es;q=0.9,en;q=0.8"},
                    cookies={"SOCS": "CAI"},
                    timeout=(2.5, 4.5),
                )
                resp.raise_for_status()
                tracks = _parse_youtube_html_tracks(resp.text, limit=limit)
            except Exception as exc:
                last_exc = exc

        if not tracks:
            try:
                tracks = self._search_youtube_ytdlp_fallback(clean, limit=limit)
            except Exception as exc:
                if last_exc or exc:
                    raise OnlineSourceError(f"Error al buscar musica completa: {exc or last_exc}") from exc

        if tracks:
            with self._cache_lock:
                self._search_cache[cache_key] = (time.monotonic() + 90.0, list(tracks))
        return self.enrich_tracks(tracks)

    def search_online_mix(self, query: str = "", limit: int = 16) -> list[Track]:
        """Busca en YouTube Music y Audius en paralelo sin bloquear si un host es lento."""
        clean = query.strip()
        if not clean:
            return self.get_audius_trending(limit=limit)
        cache_key = ("mix", clean.lower(), limit)
        with self._cache_lock:
            cached = self._search_cache.get(cache_key)
            if cached and cached[0] > time.monotonic():
                return self.enrich_tracks(list(cached[1]))

        yt_box: list[Track] = []
        aud_box: list[Track] = []
        errs: list[Exception] = []

        def run_yt() -> None:
            try:
                yt_box.extend(self.search_youtube_music(clean, limit=min(12, limit)))
            except Exception as exc:
                errs.append(exc)

        def run_aud() -> None:
            try:
                aud_box.extend(self.search_audius(clean, limit=6))
            except Exception as exc:
                errs.append(exc)

        t_yt = threading.Thread(target=run_yt, daemon=True, name="aura-mix-yt")
        t_aud = threading.Thread(target=run_aud, daemon=True, name="aura-mix-aud")
        t_yt.start()
        t_aud.start()
        t_yt.join(timeout=6.0)
        # No retrasar los resultados si YouTube ya respondio y Audius sigue lento
        t_aud.join(timeout=0.8 if yt_box else 3.5)

        if not yt_box and not aud_box and errs:
            raise OnlineSourceError(str(errs[0]))

        merged: list[Track] = []
        seen: set[str] = set()
        for t in yt_box:
            if t.id not in seen:
                seen.add(t.id)
                merged.append(t)
        for t in aud_box:
            if len(merged) >= limit:
                break
            if t.id not in seen:
                seen.add(t.id)
                merged.append(t)

        if merged:
            with self._cache_lock:
                self._search_cache[cache_key] = (time.monotonic() + 90.0, list(merged))
        return self.enrich_tracks(merged)

    # --- Deezer (mantenido como metodo utilitario opcional) ---

    def _deezer_item_to_track(self, item: dict) -> Optional[Track]:
        track_id = str(item.get("id") or "").strip()
        preview = str(item.get("preview") or "").strip()
        if not track_id or not preview:
            return None
        artist_obj = item.get("artist") or {}
        album_obj = item.get("album") or {}
        album_title = str(album_obj.get("title") or "").strip()
        album_display = f"{album_title} · Preview 30s" if album_title else "Preview oficial 30s"
        cover_url = (
            album_obj.get("cover_big")
            or album_obj.get("cover_medium")
            or album_obj.get("cover")
            or ""
        )
        return Track(
            id=f"deezer:{track_id}",
            title=str(item.get("title") or "Sin titulo").strip(),
            artist=str(artist_obj.get("name") or "Artista").strip(),
            album=album_display,
            genre="Oficial 30s",
            duration=30.0,
            source="deezer",
            remote_id=track_id,
            stream_url=preview,
            cover_url=str(cover_url),
            is_live=False,
        )

    def search_deezer(self, query: str = "", limit: int = 20) -> list[Track]:
        clean = query.strip()
        try:
            if clean:
                resp = self._session.get(
                    f"{DEEZER_BASE}/search",
                    params={"q": clean, "limit": limit},
                    timeout=10,
                )
            else:
                resp = self._session.get(
                    f"{DEEZER_BASE}/chart/0/tracks",
                    params={"limit": limit},
                    timeout=10,
                )
            resp.raise_for_status()
            data = resp.json().get("data") or []
        except Exception as exc:
            raise OnlineSourceError(f"Error al consultar catalogo: {exc}") from exc

        tracks = [t for item in data if (t := self._deezer_item_to_track(item)) is not None]
        return self.enrich_tracks(tracks)

    # --- Audius (Canciones completas) ---

    def _audius_item_to_track(self, item: dict) -> Optional[Track]:
        if item.get("is_streamable") is False:
            return None
        track_id = str(item.get("id") or "").strip()
        if not track_id:
            return None
        artwork = item.get("artwork") or {}
        cover_url = (
            artwork.get("480x480")
            or artwork.get("150x150")
            or artwork.get("1000x1000")
            or ""
        )
        user = item.get("user") or {}
        uploader = str(user.get("name") or user.get("handle") or "Artista Audius").strip()
        is_verified = bool(user.get("is_verified", False))
        title, artist = _resolve_audius_title_artist(
            str(item.get("title") or "Sin titulo"), uploader, is_verified
        )
        return Track(
            id=f"audius:{track_id}",
            title=title,
            artist=artist,
            album="Audius",
            genre=str(item.get("genre") or "").strip(),
            duration=float(item.get("duration") or 0.0),
            source="audius",
            remote_id=track_id,
            stream_url=f"{AUDIUS_BASE}/tracks/{track_id}/stream?app_name={AUDIUS_APP_NAME}",
            cover_url=str(cover_url),
            is_live=False,
        )

    def get_audius_trending(self, genre: str = "", limit: int = 25) -> list[Track]:
        params: dict[str, object] = {
            "app_name": AUDIUS_APP_NAME,
            "limit": limit,
        }
        if genre and genre != "Todos":
            params["genre"] = genre
        try:
            resp = self._session.get(
                f"{AUDIUS_BASE}/tracks/trending", params=params, timeout=10
            )
            resp.raise_for_status()
            data = resp.json().get("data") or []
        except Exception as exc:
            raise OnlineSourceError(f"No se pudo conectar con Audius: {exc}") from exc

        tracks = [t for item in data if (t := self._audius_item_to_track(item)) is not None]
        return self.enrich_tracks(tracks)

    def search_audius(self, query: str, limit: int = 25) -> list[Track]:
        clean = query.strip()
        if not clean:
            return self.get_audius_trending(limit=limit)
        try:
            resp = self._session.get(
                f"{AUDIUS_BASE}/tracks/search",
                params={
                    "query": clean,
                    "app_name": AUDIUS_APP_NAME,
                    "limit": min(40, limit + 10),
                },
                timeout=10,
            )
            resp.raise_for_status()
            data = resp.json().get("data") or []
        except Exception as exc:
            raise OnlineSourceError(f"Error al buscar en Audius: {exc}") from exc

        tokens = [tok for tok in clean.lower().split() if len(tok) >= 2]

        def score_item(item: dict) -> tuple[int, int]:
            user = item.get("user") or {}
            title_l = str(item.get("title") or "").lower()
            artist_l = str(user.get("name") or "").lower()
            verified = 1 if user.get("is_verified") else 0
            token_hits = sum(1 for tok in tokens if tok in title_l or tok in artist_l)
            exact_artist = 1 if clean.lower() in artist_l else 0
            is_rem = 1 if any(w in title_l for w in _REMIX_WORDS) else 0
            plays = int(item.get("play_count") or 0)
            score = verified * 50 + exact_artist * 30 + token_hits * 15 - is_rem * 8
            return (score, plays)

        ranked = sorted(data, key=score_item, reverse=True)
        tracks: list[Track] = []
        for item in ranked:
            t = self._audius_item_to_track(item)
            if t is not None:
                tracks.append(t)
            if len(tracks) >= limit:
                break
        return self.enrich_tracks(tracks)

    # --- Internet Archive ---

    def _fetch_archive_item_tracks(self, doc: dict, max_per_item: int = 3) -> list[Track]:
        ident = str(doc.get("identifier") or "").strip()
        if not ident:
            return []
        try:
            meta_resp = self._session.get(f"{ARCHIVE_META_URL}/{ident}", timeout=9)
            meta_resp.raise_for_status()
            meta = meta_resp.json()
        except Exception:
            return []

        metadata = meta.get("metadata") or {}
        album_title = str(doc.get("title") or metadata.get("title") or ident).strip()
        creator_raw = doc.get("creator") or metadata.get("creator") or "Internet Archive"
        if isinstance(creator_raw, list):
            default_artist = ", ".join(str(c) for c in creator_raw if c) or "Internet Archive"
        else:
            default_artist = str(creator_raw).strip() or "Internet Archive"

        subj_raw = doc.get("subject") or metadata.get("subject") or ""
        if isinstance(subj_raw, list):
            genre = str(subj_raw[0]) if subj_raw else ""
        else:
            genre = str(subj_raw).split(";")[0].strip()

        files = meta.get("files") or []
        mp3s = [
            f
            for f in files
            if str(f.get("name") or "").lower().endswith(".mp3")
            and str(f.get("source") or "").lower() in ("original", "derivative", "")
        ]
        mp3s.sort(key=lambda f: 0 if f.get("source") == "original" else 1)

        out: list[Track] = []
        cover_url = f"https://archive.org/services/img/{quote(ident)}"
        for f in mp3s[:max_per_item]:
            fname = str(f.get("name") or "").strip()
            if not fname:
                continue
            title = str(f.get("title") or fname.rsplit(".", 1)[0]).replace("_", " ").strip()
            artist = str(f.get("artist") or f.get("creator") or default_artist).strip()
            duration = _parse_duration_str(f.get("length"))
            stream_url = f"https://archive.org/download/{quote(ident)}/{quote(fname)}"
            track_id = f"archive:{ident}:{fname}"
            out.append(
                Track(
                    id=track_id,
                    title=title,
                    artist=artist,
                    album=album_title,
                    genre=genre[:40],
                    duration=duration,
                    source="archive",
                    remote_id=f"{ident}/{fname}",
                    stream_url=stream_url,
                    cover_url=cover_url,
                    is_live=False,
                )
            )
        return out

    def search_archive_music(self, query: str = "", limit: int = 18) -> list[Track]:
        base_q = (
            'mediatype:audio AND collection:(netlabels OR jamendo OR audio_music) '
            'AND format:"VBR MP3" AND NOT subject:(hentai OR adult OR porn OR erotica)'
        )
        safe_q = _sanitize_archive_query(query)
        if safe_q:
            full_q = f"{base_q} AND (title:({safe_q}) OR creator:({safe_q}))"
        else:
            full_q = base_q

        try:
            resp = self._session.get(
                ARCHIVE_SEARCH_URL,
                params={
                    "q": full_q,
                    "fl[]": ["identifier", "title", "creator", "subject"],
                    "sort[]": "downloads desc",
                    "rows": 8,
                    "output": "json",
                },
                timeout=12,
            )
            resp.raise_for_status()
            docs = resp.json().get("response", {}).get("docs", [])
        except Exception as exc:
            raise OnlineSourceError(f"Error al consultar Internet Archive: {exc}") from exc

        tracks: list[Track] = []
        if not docs:
            return tracks

        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(self._fetch_archive_item_tracks, doc, 3) for doc in docs]
            for fut in as_completed(futures):
                try:
                    tracks.extend(fut.result())
                except Exception:
                    continue

        return self.enrich_tracks(tracks[:limit])

    # --- Radio Browser ---

    def search_radios(self, query: str = "", tag: str = "", limit: int = 24) -> list[Track]:
        params: dict[str, object] = {
            "limit": limit,
            "hidebroken": "true",
            "order": "votes",
            "reverse": "true",
        }
        if query.strip():
            params["name"] = query.strip()
        if tag.strip() and tag != "Todas":
            params["tag"] = tag.strip().lower()

        last_exc: Optional[Exception] = None
        stations: Optional[list[dict]] = None
        for host in RADIO_HOSTS:
            try:
                resp = self._session.get(
                    f"{host}/json/stations/search", params=params, timeout=10
                )
                resp.raise_for_status()
                stations = resp.json()
                break
            except Exception as exc:
                last_exc = exc
                continue

        if stations is None:
            raise OnlineSourceError(
                f"No se pudieron cargar emisoras online: {last_exc}"
            )

        tracks: list[Track] = []
        for s in stations:
            uuid = str(s.get("stationuuid") or "").strip()
            stream_url = str(s.get("url_resolved") or s.get("url") or "").strip()
            name = str(s.get("name") or "").strip()
            if not uuid or not stream_url or not name:
                continue
            country = str(s.get("country") or "").strip()
            tags = str(s.get("tags") or "").strip()
            genre = tags.split(",")[0].strip() if tags else "Radio"
            tracks.append(
                Track(
                    id=f"radio:{uuid}",
                    title=name,
                    artist=country or "Radio Online",
                    album=f"{s.get('codec', '')} {s.get('bitrate', '')}kbps".strip(),
                    genre=genre,
                    duration=0.0,
                    source="radio",
                    remote_id=uuid,
                    stream_url=stream_url,
                    cover_url=str(s.get("favicon") or "").strip(),
                    is_live=True,
                )
            )
        return self.enrich_tracks(tracks)
