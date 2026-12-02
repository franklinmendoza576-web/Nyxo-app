"""Pruebas para el motor de reproduccion AudioEngine."""

from pathlib import Path
import time
import wave

import numpy as np

from aura_player.audio_engine import AudioEngine
from aura_player.models import Track


def _write_test_wav(path: Path, seconds: float = 1.2, sr: int = 44100) -> None:
    t = np.linspace(0, seconds, int(sr * seconds), endpoint=False)
    # Volumen muy bajo para no incomodar durante la prueba en Windows
    pcm = (0.005 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(np.repeat(pcm[:, None], 2, axis=1).tobytes())


def test_audio_engine_play_pause_seek_stop(tmp_path: Path) -> None:
    wav_path = tmp_path / "tone.wav"
    _write_test_wav(wav_path, seconds=1.5)

    errors: list[tuple[Track, str]] = []
    engine = AudioEngine(on_error=lambda t, m: errors.append((t, m)))
    engine.set_volume(0.1)

    track = Track(
        id="local:tone",
        title="Test Tone",
        artist="Tester",
        source="local",
        local_path=str(wav_path),
        is_offline_saved=True,
    )
    engine.play(track)

    deadline = time.time() + 4.0
    while time.time() < deadline:
        snap = engine.get_snapshot()
        if snap.state in ("playing", "error"):
            break
        time.sleep(0.05)

    snap = engine.get_snapshot()
    assert not errors, f"Error inesperado de audio: {errors}"
    assert snap.state == "playing"
    assert snap.duration > 1.0

    time.sleep(0.2)
    engine.seek(0.8)
    snap_seek = engine.get_snapshot()
    assert snap_seek.position >= 0.75

    engine.pause()
    assert engine.get_snapshot().state == "paused"

    engine.resume()
    assert engine.get_snapshot().state == "playing"

    engine.stop(notify=False)
    assert engine.get_snapshot().state == "stopped"

    # Cambio rapido al segundo track reutilizando el OutputStream persistente
    engine.play(track)
    deadline = time.time() + 3.0
    while time.time() < deadline:
        if engine.get_snapshot().state == "playing":
            break
        time.sleep(0.03)
    assert engine.get_snapshot().state == "playing"
    engine.shutdown()


def test_audio_engine_natural_eof_fires_on_track_end(tmp_path: Path) -> None:
    wav_path = tmp_path / "short_eof.wav"
    _write_test_wav(wav_path, seconds=0.4)

    ended_ids: list[str] = []
    errors: list[tuple[Track, str]] = []
    engine = AudioEngine(
        on_track_end=lambda t: ended_ids.append(t.id),
        on_error=lambda t, m: errors.append((t, m)),
    )
    engine.set_volume(0.05)

    track = Track(
        id="local:short_eof",
        title="Short EOF",
        artist="Tester",
        source="local",
        local_path=str(wav_path),
        is_offline_saved=True,
    )
    engine.play(track)

    deadline = time.time() + 3.0
    while time.time() < deadline:
        if ended_ids:
            break
        time.sleep(0.04)

    assert not errors, f"Error inesperado de audio: {errors}"
    assert ended_ids == ["local:short_eof"]
    time.sleep(0.05)
    assert engine.get_snapshot().state == "stopped"
    engine.shutdown()
