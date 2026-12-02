"""Pruebas unitarias para la base de datos SQLite de Aura Music."""

from pathlib import Path

from aura_player.database import MusicDatabase
from aura_player.models import Track


def test_upsert_preserves_favorite_and_offline_paths(tmp_path: Path) -> None:
    db = MusicDatabase(tmp_path / "lib.db")
    local_audio = tmp_path / "song.mp3"
    local_audio.write_bytes(b"ID3" + b"\x00" * 2048)

    t1 = Track(
        id="audius:123",
        title="Original Title",
        artist="Artist A",
        duration=180.0,
        source="audius",
        stream_url="https://example.com/stream",
        local_path=str(local_audio),
        is_favorite=True,
        is_offline_saved=True,
    )
    db.upsert_track(t1)

    # Re-upsert desde resultado online sin estado local/favorito
    t_remote = Track(
        id="audius:123",
        title="Updated Title",
        artist="Artist A",
        duration=180.0,
        source="audius",
        stream_url="https://example.com/stream-new",
        is_favorite=False,
        is_offline_saved=False,
    )
    merged = db.upsert_track(t_remote, preserve_user_state=True)
    assert merged.title == "Updated Title"
    assert merged.is_favorite is True
    assert merged.is_offline_saved is True
    assert merged.local_path == str(local_audio)
    assert merged.is_playable_offline() is True
    db.close()


def test_playlists_and_settings(tmp_path: Path) -> None:
    db = MusicDatabase(tmp_path / "lib.db")
    audio = tmp_path / "track.wav"
    audio.write_bytes(b"RIFF" + b"\x00" * 2048)

    t = Track(
        id="local:abc",
        title="Mi Tema",
        artist="Yo",
        local_path=str(audio),
        is_offline_saved=True,
    )
    db.upsert_track(t)

    pl = db.create_playlist("Viaje")
    db.add_track_to_playlist(pl.id, t.id)
    tracks = db.get_playlist_tracks(pl.id)
    assert len(tracks) == 1
    assert tracks[0].id == t.id

    db.rename_playlist(pl.id, "Viaje Largo")
    pls = db.list_playlists()
    assert pls[0].name == "Viaje Largo"
    assert pls[0].track_count == 1

    db.set_setting("offline_mode", "1")
    assert db.get_setting("offline_mode", "0") == "1"

    db.remove_track_from_playlist(pl.id, t.id)
    assert db.get_playlist_tracks(pl.id) == []
    db.close()
