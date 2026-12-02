"""Pruebas para importacion local y descargas offline."""

from io import BytesIO
from pathlib import Path
import wave

import numpy as np
from PIL import Image
import pytest

import aura_player.offline_manager as om_mod
from aura_player.database import MusicDatabase
from aura_player.models import Track
from aura_player.offline_manager import OfflineManager


def _make_wav(path: Path, seconds: float = 0.5, sr: int = 22050) -> None:
    t = np.linspace(0, seconds, int(sr * seconds), endpoint=False)
    samples = (0.3 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(samples.tobytes())


class _FakeResponse:
    def __init__(self, content: bytes, content_type: str = "audio/mpeg", url: str = "") -> None:
        self.content = content
        self.headers = {
            "Content-Type": content_type,
            "Content-Length": str(len(content)),
        }
        self.url = url

    def raise_for_status(self) -> None:
        return None

    def iter_content(self, chunk_size: int = 65536):
        for i in range(0, len(self.content), chunk_size):
            yield self.content[i : i + chunk_size]


def test_import_local_folder_and_copy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    music_dir = tmp_path / "managed_music"
    covers_dir = tmp_path / "managed_covers"
    music_dir.mkdir()
    covers_dir.mkdir()
    monkeypatch.setattr(om_mod, "OFFLINE_MUSIC_DIR", music_dir)
    monkeypatch.setattr(om_mod, "COVERS_DIR", covers_dir)

    src_folder = tmp_path / "user_folder"
    src_folder.mkdir()
    wav_path = src_folder / "prueba_tono.wav"
    _make_wav(wav_path, seconds=0.6)

    db = MusicDatabase(tmp_path / "lib.db")
    mgr = OfflineManager(db)
    imported = mgr.import_local_folder(src_folder, copy_to_library=True)

    assert len(imported) == 1
    track = imported[0]
    assert track.is_playable_offline() is True
    assert track.duration == pytest.approx(0.6, abs=0.1)
    assert Path(track.local_path).parent == music_dir
    db.close()


def test_download_track_offline_and_cover(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    music_dir = tmp_path / "managed_music"
    covers_dir = tmp_path / "managed_covers"
    music_dir.mkdir()
    covers_dir.mkdir()
    monkeypatch.setattr(om_mod, "OFFLINE_MUSIC_DIR", music_dir)
    monkeypatch.setattr(om_mod, "COVERS_DIR", covers_dir)

    wav_src = tmp_path / "remote_audio.wav"
    _make_wav(wav_src, seconds=0.4)
    audio_bytes = wav_src.read_bytes()

    img_buf = BytesIO()
    Image.new("RGB", (64, 64), (120, 80, 220)).save(img_buf, format="PNG")
    img_bytes = img_buf.getvalue()

    def fake_get(url: str, **kwargs):
        if "cover" in url:
            return _FakeResponse(img_bytes, content_type="image/png", url=url)
        return _FakeResponse(audio_bytes, content_type="audio/wav", url=url)

    monkeypatch.setattr(om_mod.requests, "get", fake_get)

    db = MusicDatabase(tmp_path / "lib.db")
    mgr = OfflineManager(db)
    remote_track = Track(
        id="audius:test1",
        title="Pista Remota",
        artist="Artista Demo",
        source="audius",
        stream_url="https://example.com/audio.wav",
        cover_url="https://example.com/cover.png",
    )

    progress_events = []
    saved = mgr.download_track_offline(
        remote_track, progress_cb=progress_events.append, mark_favorite=True
    )

    assert saved.is_favorite is True
    assert saved.is_offline_saved is True
    assert saved.is_playable_offline() is True
    assert Path(saved.local_path).is_file()
    assert Path(saved.cover_path).is_file()
    assert any(p.status == "completed" for p in progress_events)
    db.close()
