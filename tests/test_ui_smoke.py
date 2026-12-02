"""Prueba de humo, un solo clic, rendimiento y widgets minimos para la UI Liquid Glass."""

from pathlib import Path
import time
from types import SimpleNamespace
import pytest

import aura_player.database as db_mod
from aura_player.config import APP_ICON_ICO, APP_ICON_PNG, APP_MARK_PNG, APP_NAME
from aura_player.models import Track
from aura_player.ui.app_window import AuraMusicApp


def test_ui_smoke_single_click_and_lightweight(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    orig_init = db_mod.MusicDatabase.__init__

    def patched_init(self, db_path=None):
        orig_init(self, tmp_path / "ui_test.db")

    monkeypatch.setattr(db_mod.MusicDatabase, "__init__", patched_init)

    t0 = time.perf_counter()
    app = AuraMusicApp(start_ui_loop=False)
    try:
        for i in range(500):
            app.db.upsert_track(
                Track(
                    id=f"local:song_{i}",
                    title=f"Cancion Ligera {i}",
                    artist=f"Artista {i % 20}",
                    duration=180.0,
                    source="local",
                    is_favorite=(i % 3 == 0),
                    is_offline_saved=True,
                )
            )
        app.update_idletasks()
        assert len(app.winfo_children()) <= 6

        # Comprobar que un solo clic en los botones de una fila funciona a la primera!
        app._switch_view("favorites")
        app.update()
        assert app.track_list._hit_boxes, "Debe haber filas renderizadas con hit_boxes"
        _idx, _row_box, actions = app.track_list._hit_boxes[0]
        assert "play" in actions and "fav" in actions

        # Verificar que _hit_test prioriza acciones sobre 'row'
        px0, py0, px1, py1 = actions["play"]
        hit_idx, hit_act = app.track_list._hit_test((px0 + px1) // 2, (py0 + py1) // 2)
        assert hit_idx == 0 and hit_act == "play"

        fx0, fy0, fx1, fy1 = actions["fav"]
        hit_idx_f, hit_act_f = app.track_list._hit_test((fx0 + fx1) // 2, (fy0 + fy1) // 2)
        assert hit_idx_f == 0 and hit_act_f == "fav"

        # Simular 1 solo clic en Favorito -> quita de favoritas al primer clic
        before_favs = len(app.db.list_tracks(favorites_only=True))
        app.track_list._on_click(SimpleNamespace(x=(fx0 + fx1) // 2, y=(fy0 + fy1) // 2))
        after_favs = len(app.db.list_tracks(favorites_only=True))
        assert after_favs == before_favs - 1

        t_switch_start = time.perf_counter()
        app._switch_view("library")
        app._switch_view("recent")
        app._switch_view("queue")
        app._toggle_offline_mode()
        app._switch_view("explore")
        app._create_playlist("Liquid Chill")

        # Verificar cola continua desde busquedas anteriores + vista Ahora suena estilo Spotify/YTM
        prev_search = [
            Track(id="youtube:prev1", title="Prev Search 1", artist="Artist P1", source="youtube", stream_url="https://yt/1"),
            Track(id="youtube:prev2", title="Prev Search 2", artist="Artist P2", source="youtube", stream_url="https://yt/2"),
        ]
        cur_search = [
            Track(id="youtube:cur1", title="Current Song", artist="Artist C1", source="youtube", stream_url="https://yt/3"),
        ]
        app._remember_discovered_tracks(prev_search)
        app._offline_mode = False
        smart_q, start_idx = app._build_smart_queue(cur_search[0], cur_search)
        assert start_idx == 0
        assert [t.id for t in smart_q[:3]] == ["youtube:cur1", "youtube:prev1", "youtube:prev2"]

        app._queue = smart_q
        app._queue_index = 0
        app.engine._current_track = cur_search[0]
        app.engine._state = "playing"
        app._switch_view("now_playing")
        app.update_idletasks()

        for w, h in ((1180, 760), (960, 640)):
            for view in ("now_playing", "favorites"):
                app._switch_view(view)
                app._compose_scene(w, h)
                if view == "now_playing":
                    m_view = app._layout_metrics(w, h)
                    hg = app._hero_stage_geometry(m_view)
                    assert hg["spec_base_y"] - hg["spec_max_h"] >= hg["btn_y"] + 30 + 12, (
                        f"Hero spectrum demasiado cerca de botones en {w}x{h}"
                    )
                keys = list(app._canvas_buttons.keys())
                for i in range(len(keys)):
                    x0, y0, x1, y1 = app._canvas_buttons[keys[i]]["bbox"]
                    assert 0 <= x0 < x1 <= w, f"X out of bounds {view} {w}x{h}: {keys[i]}"
                    assert 0 <= y0 < y1 <= h, f"Y out of bounds {view} {w}x{h}: {keys[i]}"
                    for j in range(i + 1, len(keys)):
                        ax0, ay0, ax1, ay1 = app._canvas_buttons[keys[j]]["bbox"]
                        assert x1 <= ax0 or ax1 <= x0 or y1 <= ay0 or ay1 <= y0, (
                            f"Overlap {view} {w}x{h}: {keys[i]} vs {keys[j]}"
                        )

        # Comprobar popup de sugerencias al escribir + Autoplay en cola final
        app._suggestions = [
            {"kind": "song", "title": "Todo De Ti", "artist": "Rauw Alejandro", "sub": "Cancion · Rauw Alejandro", "query": "Todo De Ti Rauw Alejandro"},
            {"kind": "query", "title": "rauw alejandro mix", "artist": "", "sub": "Buscar en Nyxo", "query": "rauw alejandro mix"},
        ]
        app._render_suggestions_popup()
        assert app._suggest_visible is True
        app._move_suggest_selection(1)
        assert app._suggest_idx == 0
        app._hide_suggestions()
        assert app._suggest_visible is False

        # Comprobar Autoplay ON continuando automaticamente al terminar la cola actual
        app._autoplay = True
        app._offline_mode = False
        app._is_connected = True
        monkeypatch.setattr(app.engine, "play", lambda tr: setattr(app.engine, "_current_track", tr))
        next_auto = Track(id="youtube:auto_next", title="Auto Next Song", artist="Auto Artist", source="youtube", stream_url="https://yt/auto")
        monkeypatch.setattr(app.online_catalog, "get_autoplay_tracks", lambda seed, limit=8: [next_auto])
        app._queue = [cur_search[0]]
        app._queue_index = 0
        app._search_history_tracks.clear()
        app.play_next(auto_advance=True)
        deadline_ap = time.time() + 2.0
        while time.time() < deadline_ap:
            app.update()
            if any(t.id == "youtube:auto_next" for t in app._queue) and app.engine._current_track and app.engine._current_track.id == "youtube:auto_next":
                break
            time.sleep(0.03)
        assert app.engine._current_track is not None
        assert app.engine._current_track.id == "youtube:auto_next"

        t_switch_end = time.perf_counter()

        assert len(app.db.list_playlists()) == 1
        assert (t_switch_end - t_switch_start) < 3.5
        assert APP_NAME == "Nyxo"
        assert app.title().startswith("Nyxo")
        assert APP_ICON_ICO.is_file()
        assert APP_ICON_PNG.is_file()
        assert APP_MARK_PNG.is_file()
        assert app._brand_logo_photo is not None
        assert app._player_logo_photo is not None
        assert t0 is not None
    finally:
        app.on_closing()
