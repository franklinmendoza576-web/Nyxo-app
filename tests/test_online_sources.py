"""Pruebas de clientes de catalogos online con respuestas simuladas."""

from pathlib import Path

from aura_player.database import MusicDatabase
from aura_player.models import Track
from aura_player.online_sources import (
    OnlineCatalogService,
    _parse_youtube_title_artist,
    _resolve_audius_title_artist,
)


class _MockJsonResp:
    def __init__(self, payload, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        return None

    def json(self):
        return self._payload


def test_audius_artist_parsing_and_db_enrichment(tmp_path: Path, monkeypatch) -> None:
    title, artist = _resolve_audius_title_artist(
        "Shakira - Estoy Aqui (Brunne Remix)", "Brunne", is_verified=False
    )
    assert title == "Estoy Aqui (Brunne Remix)"
    assert artist == "Shakira (Remix: Brunne)"

    yt_title, yt_artist = _parse_youtube_title_artist(
        "Rauw Alejandro, Lyanno, Brray - LOKERA (Official Video)", "Rauw Alejandro"
    )
    assert yt_title == "LOKERA"
    assert yt_artist == "Rauw Alejandro, Lyanno, Brray"

    db = MusicDatabase(tmp_path / "lib.db")
    local_file = tmp_path / "cached.mp3"
    local_file.write_bytes(b"MP3" * 800)
    db.upsert_track(
        Track(
            id="audius:t1",
            title="Track Uno",
            artist="DJ Uno",
            source="audius",
            local_path=str(local_file),
            is_favorite=True,
            is_offline_saved=True,
        )
    )

    svc = OnlineCatalogService(db)

    def fake_get(url: str, **kwargs):
        return _MockJsonResp(
            {
                "data": [
                    {
                        "id": "t1",
                        "title": "Track Uno",
                        "duration": 140,
                        "genre": "Electronic",
                        "is_streamable": True,
                        "play_count": 500,
                        "user": {"name": "DJ Uno", "is_verified": True},
                        "artwork": {"480x480": "https://img.test/1.jpg"},
                    },
                    {
                        "id": "t2",
                        "title": "Blocked Track",
                        "is_streamable": False,
                        "user": {"name": "X"},
                    },
                ]
            }
        )

    monkeypatch.setattr(svc._session, "get", fake_get)
    results = svc.search_audius("electronic")

    assert len(results) == 1
    assert results[0].id == "audius:t1"
    assert results[0].is_favorite is True
    assert results[0].is_playable_offline() is True
    db.close()


def test_deezer_archive_and_radio_parsing(tmp_path: Path, monkeypatch) -> None:
    db = MusicDatabase(tmp_path / "lib.db")
    svc = OnlineCatalogService(db)

    def fake_get(url: str, **kwargs):
        if "api.deezer.com" in url:
            return _MockJsonResp(
                {
                    "data": [
                        {
                            "id": 999,
                            "title": "LOKERA",
                            "preview": "https://cdnt-preview.dzcdn.net/demo.mp3",
                            "artist": {"name": "Rauw Alejandro"},
                            "album": {
                                "title": "SATURNO",
                                "cover_big": "https://img.test/saturno.jpg",
                            },
                        }
                    ]
                }
            )
        if "advancedsearch.php" in url:
            return _MockJsonResp(
                {
                    "response": {
                        "docs": [
                            {
                                "identifier": "demo_album",
                                "title": "Demo Album",
                                "creator": "Band X",
                                "subject": ["jazz", "lo-fi"],
                            }
                        ]
                    }
                }
            )
        if "/metadata/demo_album" in url:
            return _MockJsonResp(
                {
                    "metadata": {"title": "Demo Album"},
                    "files": [
                        {
                            "name": "01_song.mp3",
                            "title": "Song One",
                            "length": "03:15",
                            "source": "original",
                        }
                    ],
                }
            )
        return _MockJsonResp(
            [
                {
                    "stationuuid": "rad-1",
                    "name": "Lofi Chill FM",
                    "url_resolved": "https://radio.test/stream.mp3",
                    "country": "Spain",
                    "tags": "lofi,chill",
                    "codec": "MP3",
                    "bitrate": 128,
                    "favicon": "",
                }
            ]
        )

    monkeypatch.setattr(svc._session, "get", fake_get)

    dz = svc.search_deezer("lokera")
    assert len(dz) == 1
    assert dz[0].title == "LOKERA"
    assert dz[0].artist == "Rauw Alejandro"
    assert dz[0].duration == 30.0

    arch = svc.search_archive_music("jazz")
    assert len(arch) == 1
    assert arch[0].duration == 195.0
    assert arch[0].source == "archive"

    radios = svc.search_radios(tag="lofi")
    assert len(radios) == 1
    assert radios[0].is_live is True
    assert radios[0].display_duration() == "EN VIVO"
    db.close()


class _MockHtmlResp:
    def __init__(self, text: str, status_code: int = 200) -> None:
        self.text = text
        self.status_code = status_code

    def raise_for_status(self) -> None:
        return None


def test_youtube_html_parser_and_live_suggestions(tmp_path: Path, monkeypatch) -> None:
    import json

    yt_data = {
        "contents": {
            "twoColumnSearchResultsRenderer": {
                "primaryContents": {
                    "sectionListRenderer": {
                        "contents": [
                            {
                                "itemSectionRenderer": {
                                    "contents": [
                                        {
                                            "videoRenderer": {
                                                "videoId": "vid_short_1",
                                                "title": {"runs": [{"text": "Artist - Short Clip"}]},
                                                "ownerText": {"runs": [{"text": "Artist"}]},
                                                "lengthText": {"simpleText": "0:15"},
                                                "thumbnail": {"thumbnails": [{"url": "https://img/short.jpg"}]},
                                            }
                                        },
                                        {
                                            "videoRenderer": {
                                                "videoId": "vid_full_1",
                                                "title": {"runs": [{"text": "Rauw Alejandro - Todo De Ti (Official Video)"}]},
                                                "ownerText": {"runs": [{"text": "Rauw Alejandro"}]},
                                                "lengthText": {"simpleText": "3:32"},
                                                "thumbnail": {"thumbnails": [{"url": "//i.ytimg.com/vi/vid_full_1/hqdefault.jpg"}]},
                                            }
                                        },
                                    ]
                                }
                            }
                        ]
                    }
                }
            }
        }
    }
    fake_html = f"<html><body><script>var ytInitialData = {json.dumps(yt_data)};</script></body></html>"

    db = MusicDatabase(tmp_path / "lib.db")
    svc = OnlineCatalogService(db)

    def fake_get(url: str, **kwargs):
        if "youtube.com/results" in url:
            return _MockHtmlResp(fake_html)
        if "suggestqueries.google.com" in url:
            return _MockJsonResp(["rauw", ["rauw alejandro todo de ti", "rauw alejandro lokera"]])
        return _MockJsonResp([])

    def fake_post(url: str, **kwargs):
        if "music/get_search_suggestions" in url:
            return _MockJsonResp(
                {
                    "contents": [
                        {
                            "searchSuggestionsSectionRenderer": {
                                "contents": [
                                    {
                                        "searchSuggestionRenderer": {
                                            "suggestion": {"runs": [{"text": "rauw alejandro mix"}]},
                                            "navigationEndpoint": {"searchEndpoint": {"query": "rauw alejandro mix"}},
                                        }
                                    }
                                ]
                            }
                        },
                        {
                            "searchSuggestionsSectionRenderer": {
                                "contents": [
                                    {
                                        "musicResponsiveListItemRenderer": {
                                            "overlay": {
                                                "musicItemThumbnailOverlayRenderer": {
                                                    "content": {
                                                        "musicPlayButtonRenderer": {
                                                            "playNavigationEndpoint": {
                                                                "watchEndpoint": {"videoId": "ytm_sug_1"}
                                                            }
                                                        }
                                                    }
                                                }
                                            },
                                            "thumbnail": {
                                                "musicThumbnailRenderer": {
                                                    "thumbnail": {
                                                        "thumbnails": [{"url": "https://img/sug=w120-h120-l90-rj"}]
                                                    }
                                                }
                                            },
                                            "flexColumns": [
                                                {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "Todo De Ti"}]}}},
                                                {
                                                    "musicResponsiveListItemFlexColumnRenderer": {
                                                        "text": {
                                                            "runs": [
                                                                {"text": "Canción"},
                                                                {"text": " • "},
                                                                {"text": "Rauw Alejandro"},
                                                                {"text": " • "},
                                                                {"text": "3:20"},
                                                            ]
                                                        }
                                                    }
                                                },
                                            ],
                                        }
                                    }
                                ]
                            }
                        },
                    ]
                }
            )
        if "youtubei/v1/search" in url:
            q_sent = str((kwargs.get("json") or {}).get("query") or "")
            if q_sent == "fallback html":
                return _MockJsonResp({})
            return _MockJsonResp(
                {
                    "contents": {
                        "item": {
                            "musicResponsiveListItemRenderer": {
                                "overlay": {
                                    "musicItemThumbnailOverlayRenderer": {
                                        "content": {
                                            "musicPlayButtonRenderer": {
                                                "playNavigationEndpoint": {"watchEndpoint": {"videoId": "ytm_song_1"}}
                                            }
                                        }
                                    }
                                },
                                "thumbnail": {
                                    "musicThumbnailRenderer": {
                                        "thumbnail": {"thumbnails": [{"url": "https://img/cover=w60-h60-l90-rj"}]}
                                    }
                                },
                                "flexColumns": [
                                    {"musicResponsiveListItemFlexColumnRenderer": {"text": {"runs": [{"text": "LOKERA"}]}}},
                                    {
                                        "musicResponsiveListItemFlexColumnRenderer": {
                                            "text": {
                                                "runs": [
                                                    {"text": "Rauw Alejandro"},
                                                    {"text": " • "},
                                                    {"text": "SATURNO", "navigationEndpoint": {"browseEndpoint": {"browseEndpointContextSupportedConfigs": {"browseEndpointContextMusicConfig": {"pageType": "MUSIC_PAGE_TYPE_ALBUM"}}}}},
                                                    {"text": " • "},
                                                    {"text": "3:27"},
                                                ]
                                            }
                                        }
                                    },
                                ],
                            }
                        }
                    }
                }
            )
        return _MockJsonResp({})

    monkeypatch.setattr(svc._session, "get", fake_get)
    monkeypatch.setattr(svc._session, "post", fake_post)

    # Ruta rapida WEB_REMIX
    ytm_tracks = svc.search_youtube_music("lokera", limit=10)
    assert len(ytm_tracks) == 1
    assert ytm_tracks[0].id == "youtube:ytm_song_1"
    assert ytm_tracks[0].title == "LOKERA"
    assert ytm_tracks[0].artist == "Rauw Alejandro"
    assert ytm_tracks[0].album == "SATURNO"
    assert ytm_tracks[0].duration == 207.0
    assert "=w480-h480" in ytm_tracks[0].cover_url

    # Fallback HTML ytInitialData cuando WEB_REMIX devuelve vacio
    yt_tracks = svc.search_youtube_music("fallback html", limit=10)
    assert len(yt_tracks) == 1
    assert yt_tracks[0].id == "youtube:vid_full_1"
    assert yt_tracks[0].title == "Todo De Ti"
    assert yt_tracks[0].artist == "Rauw Alejandro"
    assert yt_tracks[0].duration == 212.0
    assert yt_tracks[0].cover_url.startswith("https://")

    local_track = Track(
        id="local:rauw_fav",
        title="DESPERADOS",
        artist="Rauw Alejandro",
        source="local",
        is_offline_saved=True,
    )
    suggestions = svc.get_live_suggestions("rauw", local_tracks=[local_track], offline_mode=False, limit=6)
    kinds = [s["kind"] for s in suggestions]
    assert "local" in kinds
    assert "song" in kinds
    assert "query" in kinds
    assert suggestions[0]["kind"] == "local"
    assert suggestions[0]["track"].id == "local:rauw_fav"
    song_hit = next(s for s in suggestions if s["kind"] == "song")
    assert song_hit["track"].id == "youtube:ytm_sug_1"
    db.close()
