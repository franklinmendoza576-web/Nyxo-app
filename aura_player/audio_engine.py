"""Motor de reproduccion universal basado en PyAV (FFmpeg) y sounddevice sin callbacks CFFI."""

from __future__ import annotations

import threading
import time
from typing import Callable, Optional

import av
import numpy as np
import sounddevice as sd

from .models import PlaybackSnapshot, Track

_BLOCK_FRAMES = 1024
_TARGET_SAMPLE_RATE = 48000


class AudioEngine:
    """Reproductor multi-formato con stream persistente de baja latencia."""

    def __init__(
        self,
        on_track_end: Optional[Callable[[Track], None]] = None,
        on_error: Optional[Callable[[Track, str], None]] = None,
        stream_resolver: Optional[Callable[[Track], tuple[str, dict[str, str]]]] = None,
        cache_lookup: Optional[Callable[[Track], Optional[str]]] = None,
    ) -> None:
        self._on_track_end = on_track_end
        self._on_error = on_error
        self._stream_resolver = stream_resolver
        self._cache_lookup = cache_lookup

        self._lock = threading.RLock()
        self._device_lock = threading.Lock()
        self._pause_cond = threading.Condition(self._lock)
        self._persistent_stream: Optional[sd.OutputStream] = None

        self._current_track: Optional[Track] = None
        self._state: str = "stopped"  # stopped | loading | playing | paused | error
        self._error_message: str = ""
        self._sample_rate: int = _TARGET_SAMPLE_RATE
        self._duration: float = 0.0
        self._played_frames: int = 0
        self._volume: float = 0.85
        self._muted: bool = False

        self._seek_target: Optional[float] = None
        self._session_id: int = 0
        self._cancel_event = threading.Event()
        self._worker_thread: Optional[threading.Thread] = None

        self._latest_mono: Optional[np.ndarray] = None
        self._level: float = 0.0

    def set_callbacks(
        self,
        on_track_end: Optional[Callable[[Track], None]] = None,
        on_error: Optional[Callable[[Track, str], None]] = None,
    ) -> None:
        with self._lock:
            self._on_track_end = on_track_end
            self._on_error = on_error

    def play(self, track: Track) -> None:
        """Inicia la reproduccion de una pista local o streaming online sin bloquear la UI."""
        uri = track.playable_uri()
        if not uri:
            err = "No hay archivo local ni URL de streaming disponible para esta pista."
            with self._lock:
                self._current_track = track
                self._state = "error"
                self._error_message = err
            if self._on_error:
                self._on_error(track, err)
            return

        self.stop(notify=False)

        with self._lock:
            self._session_id += 1
            session_id = self._session_id
            cancel_event = threading.Event()
            self._cancel_event = cancel_event
            self._current_track = track
            self._state = "loading"
            self._error_message = ""
            self._duration = max(0.0, float(track.duration or 0.0))
            self._played_frames = 0
            self._seek_target = None
            self._latest_mono = None
            self._level = 0.0

        thread = threading.Thread(
            target=self._playback_worker,
            args=(session_id, cancel_event, track, uri),
            daemon=True,
            name=f"aura-audio-{session_id}",
        )
        with self._lock:
            self._worker_thread = thread
        thread.start()

    def pause(self) -> None:
        with self._lock:
            if self._state == "playing":
                self._state = "paused"
                self._level = 0.0
                self._pause_cond.notify_all()

    def resume(self) -> None:
        with self._lock:
            if self._state == "paused":
                self._state = "playing"
                self._pause_cond.notify_all()

    def toggle_pause(self) -> None:
        with self._lock:
            if self._state == "playing":
                self.pause()
            elif self._state == "paused":
                self.resume()

    def stop(self, notify: bool = False) -> None:
        with self._lock:
            self._session_id += 1
            self._cancel_event.set()
            self._state = "stopped"
            self._played_frames = 0
            self._seek_target = None
            self._latest_mono = None
            self._level = 0.0
            self._pause_cond.notify_all()
            track_snapshot = self._current_track

        if notify and track_snapshot and self._on_track_end:
            self._on_track_end(track_snapshot)

    def shutdown(self) -> None:
        """Detiene la reproduccion y libera el dispositivo de audio al cerrar la app."""
        self.stop(notify=False)
        with self._device_lock:
            if self._persistent_stream is not None:
                try:
                    self._persistent_stream.stop()
                except Exception:
                    pass
                try:
                    self._persistent_stream.close()
                except Exception:
                    pass
                self._persistent_stream = None

    def seek(self, seconds: float) -> None:
        with self._lock:
            if not self._current_track or self._current_track.is_live:
                return
            if self._state not in ("playing", "paused", "loading"):
                return
            target = max(0.0, float(seconds))
            if self._duration > 0:
                target = min(target, max(0.0, self._duration - 0.1))
            self._seek_target = target
            self._played_frames = int(target * self._sample_rate)
            self._pause_cond.notify_all()

    def set_volume(self, volume: float) -> None:
        with self._lock:
            self._volume = max(0.0, min(1.0, float(volume)))

    def set_muted(self, muted: bool) -> None:
        with self._lock:
            self._muted = bool(muted)

    def get_snapshot(self) -> PlaybackSnapshot:
        with self._lock:
            sr = max(1, self._sample_rate)
            pos = self._played_frames / sr
            if self._duration > 0:
                pos = min(pos, self._duration)
            mono = self._latest_mono if self._state == "playing" else None
            spectrum = self._compute_spectrum(mono) if mono is not None else ()
            return PlaybackSnapshot(
                track=self._current_track,
                state=self._state,
                position=pos,
                duration=self._duration,
                volume=self._volume,
                muted=self._muted,
                level=self._level if self._state == "playing" else 0.0,
                error_message=self._error_message,
                spectrum=spectrum,
            )

    @staticmethod
    def _compute_spectrum(mono: np.ndarray, bands: int = 16) -> tuple[float, ...]:
        if mono is None or len(mono) < 64:
            return tuple(0.0 for _ in range(bands))
        try:
            windowed = mono[-512:] * np.hanning(min(512, len(mono)))
            fft_mag = np.abs(np.fft.rfft(windowed))
            if len(fft_mag) < bands:
                return tuple(0.0 for _ in range(bands))
            edges = np.geomspace(1, len(fft_mag), bands + 1, dtype=int)
            out: list[float] = []
            for i in range(bands):
                lo, hi = int(edges[i]), int(max(edges[i] + 1, edges[i + 1]))
                val = float(np.mean(fft_mag[lo:hi]))
                scaled = min(1.0, np.log1p(val * 2.5) / 3.2)
                out.append(scaled)
            return tuple(out)
        except Exception:
            return tuple(0.0 for _ in range(bands))

    def _ensure_output_stream(self, sample_rate: int = _TARGET_SAMPLE_RATE) -> sd.OutputStream:
        if self._persistent_stream is not None and self._persistent_stream.active:
            return self._persistent_stream
        if self._persistent_stream is not None:
            try:
                self._persistent_stream.close()
            except Exception:
                pass
            self._persistent_stream = None
        self._persistent_stream = self._open_blocking_stream(sample_rate)
        return self._persistent_stream

    def _reopen_output_stream(self, sample_rate: int = _TARGET_SAMPLE_RATE) -> sd.OutputStream:
        if self._persistent_stream is not None:
            try:
                self._persistent_stream.stop()
            except Exception:
                pass
            try:
                self._persistent_stream.close()
            except Exception:
                pass
            self._persistent_stream = None
        self._persistent_stream = self._open_blocking_stream(sample_rate)
        return self._persistent_stream

    @staticmethod
    def _open_blocking_stream(sample_rate: int) -> sd.OutputStream:
        try:
            stream = sd.OutputStream(
                samplerate=sample_rate,
                channels=2,
                dtype="float32",
                blocksize=_BLOCK_FRAMES,
            )
            stream.start()
            return stream
        except Exception:
            for idx, dev in enumerate(sd.query_devices()):
                if dev.get("max_output_channels", 0) >= 2:
                    stream = sd.OutputStream(
                        device=idx,
                        samplerate=sample_rate,
                        channels=2,
                        dtype="float32",
                        blocksize=_BLOCK_FRAMES,
                    )
                    stream.start()
                    return stream
            raise RuntimeError("No se encontro un dispositivo de salida de audio disponible.")

    def _wait_if_paused(self, session_id: int, cancel_event: threading.Event) -> bool:
        """Espera limpiamente si esta en pausa. Retorna False si se cancelo la sesion."""
        with self._lock:
            while (
                self._state == "paused"
                and session_id == self._session_id
                and not cancel_event.is_set()
                and self._seek_target is None
            ):
                self._pause_cond.wait(timeout=0.08)
            return session_id == self._session_id and not cancel_event.is_set()

    def _write_audio_block(
        self,
        stream_out: sd.OutputStream,
        session_id: int,
        cancel_event: threading.Event,
        pcm: np.ndarray,
    ) -> bool:
        """Escribe audio en bloques pequenos para respuesta rapida a pausa/volumen/seek."""
        offset = 0
        total = len(pcm)
        while offset < total:
            if not self._wait_if_paused(session_id, cancel_event):
                return False
            with self._lock:
                if session_id != self._session_id or cancel_event.is_set():
                    return False
                if self._seek_target is not None:
                    return True
                gain = 0.0 if self._muted else (self._volume ** 1.4)

            end = min(total, offset + _BLOCK_FRAMES)
            block = np.ascontiguousarray(pcm[offset:end] * gain, dtype=np.float32)
            try:
                stream_out.write(block)
            except sd.PortAudioError:
                stream_out = self._reopen_output_stream(_TARGET_SAMPLE_RATE)
                stream_out.write(block)
            written = len(block)

            mono = 0.5 * (block[:, 0] + block[:, 1])
            rms = float(min(1.0, np.sqrt(np.mean(mono * mono)) * 3.0))
            with self._lock:
                if session_id != self._session_id or cancel_event.is_set():
                    return False
                self._played_frames += written
                self._latest_mono = mono
                self._level = rms

            offset = end
        return True

    @staticmethod
    def _open_input_container(uri: str, extra_headers: dict[str, str]) -> av.container.InputContainer:
        options: dict[str, str] = {}
        if uri.startswith(("http://", "https://")):
            options = {
                "reconnect": "1",
                "reconnect_streamed": "1",
                "reconnect_at_eof": "1",
                "reconnect_delay_max": "4",
            }
            if extra_headers:
                options["headers"] = (
                    "\r\n".join(f"{k}: {v}" for k, v in extra_headers.items()) + "\r\n"
                )
        return av.open(uri, options=options or None, timeout=12.0)

    def _playback_worker(
        self,
        session_id: int,
        cancel_event: threading.Event,
        track: Track,
        uri: str,
    ) -> None:
        container: Optional[av.container.InputContainer] = None
        stream_out: Optional[sd.OutputStream] = None
        finished_naturally = False

        try:
            extra_headers: dict[str, str] = {}
            is_http = False

            if not track.has_local_file():
                cached_local = self._cache_lookup(track) if self._cache_lookup else None
                if cached_local:
                    uri = cached_local
                else:
                    try:
                        if self._stream_resolver is not None:
                            uri, extra_headers = self._stream_resolver(track)
                    except Exception:
                        cached_retry = self._cache_lookup(track) if self._cache_lookup else None
                        if cached_retry:
                            uri = cached_retry
                            extra_headers = {}
                        else:
                            raise
                    with self._lock:
                        if session_id != self._session_id or cancel_event.is_set():
                            return

            is_http = uri.startswith(("http://", "https://"))
            try:
                container = self._open_input_container(uri, extra_headers)
            except Exception:
                cached_retry = self._cache_lookup(track) if (is_http and self._cache_lookup) else None
                if cached_retry:
                    uri = cached_retry
                    is_http = False
                    container = self._open_input_container(uri, {})
                else:
                    raise

            with self._lock:
                if session_id != self._session_id or cancel_event.is_set():
                    return

            audio_stream = next((s for s in container.streams if s.type == "audio"), None)
            if audio_stream is None:
                raise RuntimeError("El archivo o enlace no contiene una pista de audio valida.")

            target_sr = _TARGET_SAMPLE_RATE

            duration = float(track.duration or 0.0)
            if not track.is_live:
                if audio_stream.duration and audio_stream.time_base:
                    duration = max(duration, float(audio_stream.duration * audio_stream.time_base))
                elif container.duration:
                    duration = max(duration, float(container.duration / av.time_base))

            resampler = av.AudioResampler(format="fltp", layout="stereo", rate=target_sr)

            with self._device_lock:
                if session_id != self._session_id or cancel_event.is_set():
                    return
                stream_out = self._ensure_output_stream(target_sr)

                with self._lock:
                    if session_id != self._session_id or cancel_event.is_set():
                        return
                    self._sample_rate = target_sr
                    self._duration = duration
                    self._state = "playing"

                skip_until: Optional[float] = None
                pending_chunks: list[np.ndarray] = []
                pending_frames = 0
                demux_iter = container.demux(audio_stream)

                while True:
                    with self._lock:
                        if session_id != self._session_id or cancel_event.is_set():
                            return
                        seek_to = self._seek_target
                        self._seek_target = None

                    if seek_to is not None:
                        pending_chunks.clear()
                        pending_frames = 0
                        try:
                            container.seek(int(seek_to * av.time_base), any_frame=False, backward=True)
                            resampler = av.AudioResampler(format="fltp", layout="stereo", rate=target_sr)
                            demux_iter = container.demux(audio_stream)
                            skip_until = seek_to
                        except Exception:
                            skip_until = None

                    try:
                        packet = next(demux_iter)
                    except StopIteration:
                        for out_frame in resampler.resample(None):
                            arr = out_frame.to_ndarray().T.astype(np.float32, copy=False)
                            if len(arr) > 0:
                                pending_chunks.append(arr)
                                pending_frames += len(arr)
                        if pending_frames > 0:
                            merged = np.concatenate(pending_chunks, axis=0)
                            pending_chunks.clear()
                            pending_frames = 0
                            if not self._write_audio_block(stream_out, session_id, cancel_event, merged):
                                return

                        with self._lock:
                            if session_id == self._session_id and self._seek_target is not None:
                                continue
                            if session_id == self._session_id and not cancel_event.is_set():
                                self._state = "stopped"
                                self._level = 0.0
                                finished_naturally = True
                        break
                    except Exception:
                        # Si se corto el internet a mitad de cancion pero ya existe en cache local, continuar sin cortar
                        cached_now = (
                            self._cache_lookup(track)
                            if (is_http and not track.is_live and self._cache_lookup)
                            else None
                        )
                        if not cached_now:
                            raise
                        with self._lock:
                            resume_sec = self._played_frames / max(1, target_sr)
                        try:
                            container.close()
                        except Exception:
                            pass
                        container = av.open(cached_now)
                        new_stream = next((s for s in container.streams if s.type == "audio"), None)
                        if new_stream is None:
                            raise
                        audio_stream = new_stream
                        resampler = av.AudioResampler(format="fltp", layout="stereo", rate=target_sr)
                        demux_iter = container.demux(audio_stream)
                        pending_chunks.clear()
                        pending_frames = 0
                        try:
                            container.seek(int(resume_sec * av.time_base), any_frame=False, backward=True)
                            skip_until = resume_sec
                        except Exception:
                            skip_until = None
                        is_http = False
                        continue

                    if packet.dts is None and packet.pts is None and packet.size == 0:
                        continue

                    for frame in packet.decode():
                        with self._lock:
                            if session_id != self._session_id or cancel_event.is_set():
                                return
                            if self._seek_target is not None:
                                break

                        if skip_until is not None and frame.pts is not None and frame.time_base is not None:
                            frame_sec = float(frame.pts * frame.time_base)
                            if frame_sec + 0.05 < skip_until:
                                continue
                            skip_until = None

                        for out_frame in resampler.resample(frame):
                            arr = out_frame.to_ndarray().T.astype(np.float32, copy=False)
                            if len(arr) == 0:
                                continue
                            pending_chunks.append(arr)
                            pending_frames += len(arr)
                            if pending_frames >= _BLOCK_FRAMES:
                                merged = np.concatenate(pending_chunks, axis=0)
                                pending_chunks.clear()
                                pending_frames = 0
                                if not self._write_audio_block(stream_out, session_id, cancel_event, merged):
                                    return
                                with self._lock:
                                    if self._seek_target is not None:
                                        break
                        with self._lock:
                            if self._seek_target is not None:
                                break

        except Exception as exc:
            err_msg = self._friendly_error(exc)
            with self._lock:
                if session_id != self._session_id or cancel_event.is_set():
                    return
                self._state = "error"
                self._error_message = err_msg
                self._level = 0.0
            if self._on_error:
                self._on_error(track, err_msg)
        finally:
            if container is not None:
                try:
                    container.close()
                except Exception:
                    pass

        if finished_naturally and self._on_track_end:
            self._on_track_end(track)

    @staticmethod
    def _friendly_error(exc: Exception) -> str:
        msg = str(exc)
        low = msg.lower()
        if "no such file" in low or "cannot open" in low:
            return "No se pudo abrir el archivo de audio."
        if "timed out" in low or "resolve" in low or "connection" in low or "http" in low:
            return "Sin conexion o servidor de audio no disponible."
        return msg or "Error al reproducir la pista."
