"""Pruebas de continuidad de reproduccion cuando se pierde la conexion a internet."""

from pathlib import Path
import time
import wave

import numpy as np
import pytest

import aura_player.database as db_mod
import aura_player.offline_manager as om_mod
import aura_player.ui.app_window as win_mod
from aura_player.audio_engine import AudioEngine
from aura_player.database import MusicDatabase
from aura_player.models import Track
from aura_player.offline_manager import OfflineManager
from aura_player.ui.app_window import AuraMusicApp


def _write_wav(path: Path, seconds: float = 1.2, sr: int = 22050) -> None:
    t = np.linspace(0, seconds, int(sr * seconds), endpoint=False)
    pcm = (0.005 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(np.repeat(pcm[:, None], 2, axis=1).tobytes())


class _FakeStreamResp:
    def __init__(self, data: bytes, ctype: str = "audio/wav") -> None:
        self._data = data
        self.url = "https://cdn.example.com/audio.wav"
        self.headers = {"Content-Type": ctype, "Content-Length": str(len(data))}

    def raise_for_status(self) -> None:
        return None

    def iter_content(self, chunk_size: int = 65536):
        for i in range(0, len(self._data), chunk_size):
            yield self._data[i : i + chunk_size]


def test_stream_cache_prefetch_and_offline_promotion(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    music_dir = tmp_path / "offline_music"
    cache_dir = tmp_path / "stream_cache"
    covers_dir = tmp_path / "covers"
    music_dir.mkdir()
    cache_dir.mkdir()
    covers_dir.mkdir()
    monkeypatch.setattr(om_mod, "OFFLINE_MUSIC_DIR", music_dir)
    monkeypatch.setattr(om_mod, "STREAM_CACHE_DIR", cache_dir)
    monkeypatch.setattr(om_mod, "COVERS_DIR", covers_dir)

    wav_file = tmp_path / "sample.wav"
    _write_wav(wav_file, seconds=0.6)
    wav_bytes = wav_file.read_bytes()

    monkeypatch.setattr(om_mod.requests, "get", lambda *a, **kw: _FakeStreamResp(wav_bytes))

    db = MusicDatabase(tmp_path / "lib.db")
    mgr = OfflineManager(db)
    track = Track(
        id="audius:cache_me",
        title="Cache Song",
        artist="Tester",
        source="audius",
        stream_url="https://example.com/song.wav",
    )

    mgr.prefetch_track(track, cover_also=False)
    deadline = time.time() + 4.0
    cached = None
    while time.time() < deadline:
        cached = mgr.get_stream_cache_path(track.id)
        if cached:
            break
        time.sleep(0.05)

    assert cached is not None and Path(cached).is_file()

    # Simular que ahora NO hay internet: download_track_offline debe promover desde stream_cache sin red!
    def fail_network(*args, **kwargs):
        raise ConnectionError("No internet")

    monkeypatch.setattr(om_mod.requests, "get", fail_network)
    saved = mgr.download_track_offline(track, mark_favorite=True)
    assert saved.is_favorite is True
    assert saved.is_playable_offline() is True
    assert Path(saved.local_path).parent == music_dir

    mgr.shutdown()
    db.close()


def test_audio_engine_cache_failover_when_http_unreachable(tmp_path: Path) -> None:
    wav_file = tmp_path / "cached_tone.wav"
    _write_wav(wav_file, seconds=1.0)

    errors: list[str] = []
    engine = AudioEngine(
        on_error=lambda _t, msg: errors.append(msg),
        cache_lookup=lambda t: str(wav_file) if t.id == "audius:dead_url" else None,
    )
    engine.set_volume(0.05)

    track = Track(
        id="audius:dead_url",
        title="Cached Song",
        artist="Artist",
        source="audius",
        stream_url="http://127.0.0.1:9/unreachable.mp3",
    )
    engine.play(track)

    deadline = time.time() + 4.0
    while time.time() < deadline:
        snap = engine.get_snapshot()
        if snap.state in ("playing", "error"):
            break
        time.sleep(0.05)

    snap = engine.get_snapshot()
    assert not errors
    assert snap.state == "playing"
    engine.stop(notify=False)


def test_ui_offline_failover_switches_to_cached_or_favorite(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    orig_init = db_mod.MusicDatabase.__init__
    monkeypatch.setattr(db_mod.MusicDatabase, "__init__", lambda self, db_path=None: orig_init(self, tmp_path / "failover.db"))
    monkeypatch.setattr(om_mod, "OFFLINE_MUSIC_DIR", tmp_path / "offline")
    monkeypatch.setattr(om_mod, "STREAM_CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(om_mod, "COVERS_DIR", tmp_path / "covers")
    monkeypatch.setattr(win_mod, "check_internet_available", lambda timeout=1.8: False)

    wav_fav = tmp_path / "fav.wav"
    _write_wav(wav_fav, seconds=0.8)

    app = AuraMusicApp(start_ui_loop=False)
    try:
        app.engine.set_volume(0.05)
        fav = Track(
            id="local:fav_backup",
            title="Backup Offline",
            artist="Yo",
            source="local",
            local_path=str(wav_fav),
            is_favorite=True,
            is_offline_saved=True,
        )
        app.db.upsert_track(fav)

        dead_online = Track(
            id="audius:no_cache",
            title="Lost Connection Song",
            artist="Remote",
            source="audius",
            stream_url="http://127.0.0.1:9/dead.mp3",
        )
        app._queue = [dead_online]
        app._queue_index = 0

        app._handle_network_failover(dead_online, "Sin conexion", online_ok=False)
        app.update_idletasks()

        assert app._is_connected is False
        assert app._queue[0].id == fav.id
        assert "offline" in app._toast_msg.lower()
    finally:
        app.on_closing()
