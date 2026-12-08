import { NyxoDB, inferAudioMime } from "./db.js";
import { NyxoCatalogService, downloadBlobWithFallback, normalizeCoverUrl } from "./sources.js";

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("No se pudo leer el audio local"));
    reader.readAsDataURL(blob);
  });
}

const EXPLORE_SOURCES = [
  { key: "mix", label: "Todo Online" },
  { key: "audius", label: "Audius" },
  { key: "archive", label: "Internet Archive" },
  { key: "radio", label: "Radios en vivo" },
];
const AUDIUS_GENRES = ["Todos", "Electronic", "Hip-Hop/Rap", "Pop", "Rock", "Ambient", "Jazz", "Latin"];
const RADIO_TAGS = ["Todas", "Lo-Fi", "Pop", "Rock", "Jazz", "Latin", "Electronic", "Chillout"];

function nyxoGradientColors(count) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = i / Math.max(1, count - 1);
    const r = Math.round(116 * (1 - t) + 181 * t);
    const g = Math.round(232 * (1 - t) + 164 * t);
    const b = Math.round(245 * (1 - t) + 248 * t);
    out.push(`rgb(${r}, ${g}, ${b})`);
  }
  return out;
}

function syncRangeFill(el) {
  if (!el) return;
  const max = Math.max(0.0001, Number(el.max || 100));
  const val = Math.max(0, Math.min(max, Number(el.value || 0)));
  const pct = (val / max) * 100;
  el.style.setProperty("--nyxo-range-pct", `${pct.toFixed(2)}%`);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "00:00";
  const tot = Math.floor(sec);
  const s = tot % 60;
  const m = Math.floor(tot / 60) % 60;
  const h = Math.floor(tot / 3600);
  const pad = (x) => String(x).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fmtBytes(bytes) {
  if (!bytes || bytes < 1024 * 1024) return `${Math.max(0, Math.floor((bytes || 0) / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function escapeHtml(str) {
  return String(str || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

class NyxoApp {
  constructor() {
    this.db = new NyxoDB();
    this.catalog = new NyxoCatalogService(this.db);
    this.audio = document.getElementById("audioEl");

    this.currentView = "favorites";
    this.previousView = "favorites";
    this.libraryFilter = "all";
    this.exploreSource = "mix";
    this.exploreGenre = "Todos";
    this.onlineResults = [];
    this.historyTracks = [];
    this.onlineLoading = false;
    this.onlineError = "";

    this.offlineMode = false;
    this.autoplay = true;
    this.shuffle = false;
    this.repeatMode = "off";
    this.muted = false;
    this.volume = 0.85;

    this.queue = [];
    this.queueIndex = -1;
    this.currentTrack = null;
    this.activeObjectUrl = null;
    this.activeBlobRef = null;
    this.blobFallbackUsed = false;
    this.isBuffering = false;
    this.isPreparingTrack = false;
    this.isResolvingTrack = false;
    this.usingNativeExo = false;
    this.nativeCurrentPosSec = 0;
    this.lastPlayErrorReason = "";
    this.shouldPlay = false;
    this.desiredPlaying = false;
    this.hasLoadedMetadataForCurrentTrack = false;
    this.consecutivePlayErrors = 0;
    this.suggestLoading = false;
    this.recentQueries = [];
    this.playRequestId = 0;
    this._queueUidSeq = 0;
    this.blobWatchdog = null;
    this.stalledWatchdog = null;
    this._pendingReadyCleanup = null;
    this._awaitingCanPlayReqId = 0;
    this._hasStartedPlayingReqId = 0;
    this._recoveringReqId = 0;
    this.audioCtx = null;
    this.downloadingIds = new Set();
    this.isSeeking = false;
    this.autoplayFetching = false;
    this.autoplayPendingPlay = false;

    this.suggestTimer = null;
    this.suggestAbortCtrl = null;
    this.suggestSeq = 0;
    this.suggestions = [];
    this.suggestIdx = -1;
    this.toastTimer = null;
    this._ghostTimer = null;
    this._modalCloseTimer = null;
    this.coverObjectUrls = new Map();
    this.specInterval = null;
    this.fadeRaf = null;
    this.fadeToken = 0;
    this.prefetchTimer = null;
    this.searchPrefetchTimer = null;
    this.prefetchAbortCtrl = null;
    this.notifRequested = false;
    this._lastNativePosSync = 0;
    this._lastNativeStateKey = "";
    this.coverDataUrls = new Map();
  }

  async init() {
    const isAndroidOrCap = Boolean(
      globalThis.Capacitor?.isNativePlatform?.() ||
        /android|aftb|bravia|googletv|shield|smart-tv|smarttv/i.test(navigator.userAgent || "")
    );
    if (isAndroidOrCap) document.documentElement.classList.add("android-lite");

    await this.db.init();
    const [offSet, autoSet, shufSet, repSet, volSet] = await Promise.all([
      this.db.getSetting("offlineMode", !navigator.onLine ? "1" : "0"),
      this.db.getSetting("autoplay", "1"),
      this.db.getSetting("shuffle", "0"),
      this.db.getSetting("repeatMode", "off"),
      this.db.getSetting("volume", "0.85"),
    ]);
    this.offlineMode = offSet === "1";
    this.autoplay = autoSet === "1";
    this.shuffle = shufSet === "1";
    this.repeatMode = repSet || "off";
    this.volume = Math.max(0, Math.min(1, Number(volSet) || 0.85));
    try {
      this.historyTracks = await this.db.listRecentTracks(40);
    } catch (_) {
      this.historyTracks = [];
    }
    // Mantener <audio> sin crossOrigin="anonymous" ni MediaElementSource para evitar silencio CORS en Android WebView
    this.audio.removeAttribute("crossorigin");
    this.audio.preload = "auto";
    this.audio.defaultMuted = false;
    this.audio.muted = false;
    this.audio.volume = this.volume;
    const volRangeEl = document.getElementById("volRange");
    volRangeEl.value = String(this.volume);
    syncRangeFill(volRangeEl);

    this.initSpectrumBars();
    this.bindUi();
    this.bindScrollCompactTitle();
    this.bindNowPlayingSheetDrag();
    this.bindAudio();
    this.bindNetwork();
    this.bindBackButton();
    this.bindNativeMediaControls();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && (this.currentView === "now_playing" || this.currentView === "queue")) {
        void this.renderCurrentView();
        this.updateChrome();
      }
    });

    await Promise.all([this.renderSidebar(), this.renderCurrentView()]);
    this.updateMobileDockIndicator(this.currentView);
    this.updateChrome();
    this.ensureNotificationPermission();
    if (!this.offlineMode && navigator.onLine) {
      this.catalog.warmUpPools();
    }
  }

  initSpectrumBars() {
    const mini = document.getElementById("miniSpectrum");
    const hero = document.getElementById("heroSpectrum");
    const miniCols = nyxoGradientColors(10);
    const heroCols = nyxoGradientColors(16);
    mini.innerHTML = miniCols.map((c) => `<span class="spec-bar" style="background:${c}"></span>`).join("");
    hero.innerHTML = heroCols.map((c) => `<span class="spec-bar" style="background:${c};width:5px"></span>`).join("");
  }

  bindUi() {
    document.querySelectorAll(".nav-btn, .m-nav-btn[data-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const view = btn.dataset.view;
        if (view) this.switchView(view);
      });
    });

    document.getElementById("btnOpenNowFromLogo").addEventListener("click", () => this.switchView("now_playing"));
    document.getElementById("miniPlayerOpenArea").addEventListener("click", () => this.switchView("now_playing"));
    document.getElementById("btnNpBack").addEventListener("click", () => {
      this.switchView(this.previousView && this.previousView !== "now_playing" ? this.previousView : "favorites");
    });

    document.getElementById("btnTopQueue").addEventListener("click", () => this.switchView("queue"));
    document.getElementById("btnOfflineLock").addEventListener("click", () => this.toggleOfflineMode());
    document.getElementById("btnWifiExplore").addEventListener("click", () => this.onWifiClick());

    document.getElementById("btnPlayPause").addEventListener("click", () => this.togglePlayPause());
    document.getElementById("btnNpPlay").addEventListener("click", () => this.togglePlayPause());
    document.getElementById("btnPrev").addEventListener("click", () => this.playPrevious());
    document.getElementById("btnNpPrev").addEventListener("click", () => this.playPrevious());
    document.getElementById("btnNext").addEventListener("click", () => this.playNext(false));
    document.getElementById("btnNpNext").addEventListener("click", () => this.playNext(false));
    document.getElementById("btnShuffle").addEventListener("click", () => this.toggleShuffle());
    document.getElementById("btnNpShuffle").addEventListener("click", () => this.toggleShuffle());
    document.getElementById("btnRepeat").addEventListener("click", () => this.cycleRepeat());
    document.getElementById("btnNpRepeat").addEventListener("click", () => this.cycleRepeat());
    document.getElementById("btnMiniFav").addEventListener("click", () => this.toggleCurrentFav());
    document.getElementById("btnHeroFav").addEventListener("click", () => this.toggleCurrentFav());
    document.getElementById("btnHeroOffline").addEventListener("click", () => {
      if (this.currentTrack) this.downloadOrVerifyOffline(this.currentTrack);
    });
    document.getElementById("btnHeroPlaylist").addEventListener("click", () => {
      if (this.currentTrack) this.openAddToPlaylistModal(this.currentTrack);
    });

    document.getElementById("btnAutoplayToggle").addEventListener("click", () => this.toggleAutoplay());
    document.getElementById("btnClearQueue").addEventListener("click", () => {
      this.queue = [];
      this.queueIndex = -1;
      this.renderCurrentView();
      this.updateChrome();
    });

    const seekEl = document.getElementById("seekRange");
    const npSeekEl = document.getElementById("npSeekRange");
    [seekEl, npSeekEl].forEach((el) => {
      el.addEventListener("input", () => {
        this.isSeeking = true;
        const pos = Number(el.value);
        syncRangeFill(el);
        document.getElementById("posTime").textContent = fmtTime(pos);
        document.getElementById("npPosTime").textContent = fmtTime(pos);
      });
      el.addEventListener("change", () => {
        this.isSeeking = false;
        const targetSec = Number(el.value);
        if (this.usingNativeExo && this.currentTrack && !this.currentTrack.isLive) {
          this.nativeCurrentPosSec = targetSec;
          const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
          if (media?.seekTo) Promise.resolve(media.seekTo({ ms: Math.round(targetSec * 1000) })).catch(() => {});
        } else if (this.currentTrack && !this.currentTrack.isLive && Number.isFinite(this.audio.duration)) {
          this.audio.currentTime = targetSec;
          this.syncNativePosition(true);
        }
      });
    });

    document.getElementById("volRange").addEventListener("input", (e) => {
      this.cancelFade();
      this.volume = Number(e.target.value);
      this.muted = this.volume === 0;
      this.audio.volume = this.volume;
      this.syncNativeVolume(this.muted ? 0 : this.volume);
      syncRangeFill(e.target);
      this.db.setSetting("volume", String(this.volume));
      this.updateChrome();
    });
    document.getElementById("btnMute").addEventListener("click", () => {
      this.cancelFade();
      this.muted = !this.muted;
      this.audio.muted = this.muted;
      const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
      if (!this.muted) this.audio.volume = targetVol;
      this.syncNativeVolume(targetVol);
      this.updateChrome();
    });

    // Search + live suggestions
    const searchInput = document.getElementById("searchInput");
    const btnClear = document.getElementById("btnClearSearch");
    searchInput.addEventListener("input", () => this.onSearchInput());
    searchInput.addEventListener("keydown", (e) => this.onSearchKeyDown(e));
    searchInput.addEventListener("blur", () => setTimeout(() => this.hideSuggestions(), 240));
    btnClear.addEventListener("click", () => {
      searchInput.value = "";
      btnClear.classList.add("hidden");
      this.hideSuggestions();
      this.onSearchSubmit();
    });

    // Importacion local -> IndexedDB
    document.getElementById("fileImportInput").addEventListener("change", (e) => this.importLocalFiles(e.target.files));
    document.getElementById("btnNewPlaylistSide").addEventListener("click", () => this.openCreatePlaylistModal());
    document.getElementById("btnMobileMore").addEventListener("click", () => this.openMobileMoreMenu());
    document.getElementById("btnCloseModal").addEventListener("click", () => this.closeModal());
    document.getElementById("modalOverlay").addEventListener("click", (e) => {
      if (e.target.id === "modalOverlay") this.closeModal();
    });
  }

  cancelFade() {
    this.fadeToken++;
    if (this.fadeRaf) {
      cancelAnimationFrame(this.fadeRaf);
      this.fadeRaf = null;
    }
  }

  fadeVolume(targetVol, durationMs = 280) {
    this.cancelFade();
    const token = this.fadeToken;
    const clampedTarget = this.muted ? 0 : Math.max(0, Math.min(1, Number(targetVol)));
    const startVol = Math.max(0, Math.min(1, Number(this.audio.volume) || 0));
    if (
      this.muted ||
      document.hidden ||
      durationMs <= 16 ||
      Math.abs(startVol - clampedTarget) < 0.01
    ) {
      this.audio.volume = clampedTarget;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const t0 = performance.now();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(safetyTimer);
        if (this.fadeRaf) {
          cancelAnimationFrame(this.fadeRaf);
          this.fadeRaf = null;
        }
        if (token === this.fadeToken) {
          this.audio.volume = clampedTarget;
        }
        resolve();
      };
      // Respaldo si WebView congela requestAnimationFrame al apagar pantalla
      const safetyTimer = setTimeout(finish, durationMs + 70);
      const step = (now) => {
        if (token !== this.fadeToken || done) {
          finish();
          return;
        }
        const p = Math.min(1, (now - t0) / durationMs);
        const eased = p * (2 - p);
        this.audio.volume = Math.max(0, Math.min(1, startVol + (clampedTarget - startVol) * eased));
        if (p < 1) {
          this.fadeRaf = requestAnimationFrame(step);
        } else {
          finish();
        }
      };
      this.fadeRaf = requestAnimationFrame(step);
    });
  }

  unlockAudio(preserveVolume = false) {
    // Reanudar Web Audio AudioContext de forma sincrona dentro del gesto de usuario en Android WebView
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        if (!this.audioCtx) this.audioCtx = new AC();
        if (this.audioCtx.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
        const buf = this.audioCtx.createBuffer(1, 1, 22050);
        const src = this.audioCtx.createBufferSource();
        src.buffer = buf;
        src.connect(this.audioCtx.destination);
        src.start(0);
      }
    } catch (_) {}
    this.audio.removeAttribute("crossorigin");
    this.audio.preload = "auto";
    this.audio.defaultMuted = false;
    this.audio.muted = Boolean(this.muted);
    if (!preserveVolume) {
      this.audio.volume = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
    }
  }

  hasNativeExo() {
    const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
    return Boolean(media && globalThis.Capacitor?.isNativePlatform?.() && typeof media.loadAndPlay === "function");
  }

  shouldUseNativeExo(track, audioBlob = null) {
    if (!this.hasNativeExo() || !track) return false;
    if (audioBlob || track.hasOfflineBlob) return false;
    const u = String(track.streamUrl || "");
    if (u.startsWith("blob:") || u.startsWith("data:")) return false;
    return true;
  }

  syncNativeVolume(vol) {
    if (!this.usingNativeExo) return;
    const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
    if (media?.setVolume) {
      Promise.resolve(media.setVolume({ volume: Math.max(0, Math.min(1, Number(vol))) })).catch(() => {});
    }
  }

  syncTimeUi(cur, dur) {
    document.getElementById("posTime").textContent = fmtTime(cur);
    document.getElementById("npPosTime").textContent = fmtTime(cur);
    document.getElementById("durTime").textContent = fmtTime(dur);
    document.getElementById("npDurTime").textContent = fmtTime(dur);
    const max = Math.max(1, dur);
    const seekRangeEl = document.getElementById("seekRange");
    const npSeekRangeEl = document.getElementById("npSeekRange");
    seekRangeEl.max = String(max);
    seekRangeEl.value = String(Math.min(max, cur));
    npSeekRangeEl.max = String(max);
    npSeekRangeEl.value = String(Math.min(max, cur));
    syncRangeFill(seekRangeEl);
    syncRangeFill(npSeekRangeEl);
  }

  syncTrackDurationUi(dur) {
    if (!Number.isFinite(dur) || dur <= 0) return;
    document.getElementById("durTime").textContent = fmtTime(dur);
    document.getElementById("npDurTime").textContent = fmtTime(dur);
    const curPos = this.usingNativeExo ? this.nativeCurrentPosSec : Number(this.audio.currentTime || 0);
    const max = Math.max(1, dur);
    const seekRangeEl = document.getElementById("seekRange");
    const npSeekRangeEl = document.getElementById("npSeekRange");
    seekRangeEl.max = String(max);
    npSeekRangeEl.max = String(max);
    seekRangeEl.value = String(Math.min(max, curPos));
    npSeekRangeEl.value = String(Math.min(max, curPos));
    syncRangeFill(seekRangeEl);
    syncRangeFill(npSeekRangeEl);
  }

  cleanupPendingPlaybackWaiters() {
    if (this._pendingReadyCleanup) {
      try {
        this._pendingReadyCleanup();
      } catch (_) {}
      this._pendingReadyCleanup = null;
    }
    this._awaitingCanPlayReqId = 0;
    this.clearStalledWatchdog();
    if (this.blobWatchdog) {
      clearTimeout(this.blobWatchdog);
      this.blobWatchdog = null;
    }
  }

  async executeSingleAudioPlay(reqId, targetVol, fadeIn = false) {
    if (reqId !== this.playRequestId || !this.shouldPlay || this.usingNativeExo) return;
    try {
      this.audio.volume = fadeIn && !this.muted ? 0.04 : targetVol;
      await this.audio.play();
      if (reqId !== this.playRequestId || !this.shouldPlay || this.usingNativeExo) return;
      if (fadeIn && !this.muted) {
        this.fadeVolume(targetVol, 300);
      } else {
        this.audio.volume = targetVol;
      }
    } catch (err) {
      if (reqId !== this.playRequestId || this.usingNativeExo) return;
      if (this.activeBlobRef && !this.blobFallbackUsed) {
        await this.retryLocalBlobAsDataUrl(reqId);
      } else if (err?.name !== "AbortError") {
        this.audio.volume = targetVol;
        if (!this.audio.error && this.shouldPlay) {
          this.isBuffering = true;
          this.updateChrome();
          void this.syncNativePlaybackState("buffering", reqId);
          this.armStalledWatchdog(reqId);
        }
      }
    }
  }

  async armPlaybackStart(reqId, targetVol, fadeIn = false) {
    this.cleanupPendingPlaybackWaiters();
    this.audio.preload = "auto";
    if (reqId !== this.playRequestId || !this.shouldPlay || this.usingNativeExo) return;
    this.isBuffering = this.audio.readyState < 3;
    this.updateChrome();
    void this.syncNativePlaybackState(this.isBuffering ? "buffering" : "playing", reqId);
    // Iniciar audio.play() de inmediato sin bloqueos por espera de canplay/readyState
    await this.executeSingleAudioPlay(reqId, targetVol, fadeIn);
  }

  bindAudio() {
    this.audio.addEventListener("loadstart", () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      if (this.shouldPlay) {
        this.isBuffering = true;
        this.updateChrome();
        this.syncNativePlaybackState("buffering", reqId);
      }
    });

    this.audio.addEventListener("loadedmetadata", async () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      if (!this.currentTrack || this.currentTrack.isLive) return;
      const dur = this.audio.duration;
      if (Number.isFinite(dur) && dur > 0 && dur <= 43200) {
        const refDur = Number(this.currentTrack.catalogDuration || 0);
        if (
          refDur >= 60 &&
          !this.currentTrack.hasOfflineBlob &&
          !this.currentTrack._retriedDurationMismatch &&
          Math.abs(dur - refDur) > 15
        ) {
          // Duracion real del audio difiere >15s del catalogo: invalidar cache y buscar alternativa
          this.catalog.invalidateStreamCache(this.currentTrack);
          const badVid = this.currentTrack.videoId || "";
          const excluded = [...new Set([...(this.currentTrack._excludeVideoIds || []), ...(badVid ? [badVid] : [])])];
          const retryTrack = {
            ...this.currentTrack,
            _retriedDurationMismatch: true,
            _verifyFormats: true,
            _excludeVideoIds: excluded,
            streamUrl: "",
            videoId: "",
          };
          this.isPreparingTrack = true;
          this.isResolvingTrack = true;
          this.isBuffering = true;
          this.hasLoadedMetadataForCurrentTrack = false;
          try {
            this.audio.pause();
            this.audio.removeAttribute("src");
            this.audio.load();
          } catch (_) {}
          this.updateChrome();
          void this.syncNativePlaybackState("buffering", reqId, retryTrack);
          const alt = await this.catalog.resolveFullTrack(retryTrack).catch(() => null);
          if (reqId !== this.playRequestId) return;
          this.isResolvingTrack = false;
          if (alt?.streamUrl) {
            this.currentTrack = {
              ...retryTrack,
              ...alt,
              title: retryTrack.title,
              artist: retryTrack.artist,
              coverUrl: retryTrack.coverUrl || alt.coverUrl,
              catalogDuration: refDur,
            };
            const qSlot = this.findQueueIndexByUid(retryTrack.queueUid);
            if (qSlot >= 0) this.queue[qSlot] = this.currentTrack;
            this.audio.dataset.requestId = String(reqId);
            this.audio.volume = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
            this.audio.src = this.currentTrack.streamUrl;
            this.audio.load();
            this.isPreparingTrack = false;
            this.updateMediaSession(this.currentTrack, this.shouldPlay ? "buffering" : "paused");
            if (this.shouldPlay) {
              void this.armPlaybackStart(reqId, this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85), false);
            }
            return;
          }
          this.isPreparingTrack = false;
          await this.advanceAfterPlaybackError();
          return;
        }
        this.hasLoadedMetadataForCurrentTrack = true;
        this.currentTrack.duration = dur;
        const slot = this.findQueueIndexByUid(this.currentTrack.queueUid);
        if (slot >= 0) this.queue[slot].duration = dur;
        document.getElementById("durTime").textContent = fmtTime(dur);
        document.getElementById("npDurTime").textContent = fmtTime(dur);
        const holdBuffering = this.isBuffering || (this.shouldPlay && (this.audio.paused || this.audio.readyState < 3));
        this.syncNativePlaybackState(holdBuffering ? "buffering" : null, this.playRequestId);
      }
    });

    this.audio.addEventListener("seeked", () => {
      if (this.audio.dataset.requestId !== String(this.playRequestId)) return;
      this.syncNativePosition(true);
    });

    this.audio.addEventListener("timeupdate", () => {
      if (this.usingNativeExo || this.audio.dataset.requestId !== String(this.playRequestId)) return;
      if (this.stalledWatchdog && Number(this.audio.readyState || 0) >= 3) {
        this.clearStalledWatchdog();
      }
      if (this.isSeeking || !this.currentTrack || this.currentTrack.isLive) return;
      const cur = Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0;
      const audioDur =
        this.hasLoadedMetadataForCurrentTrack && Number.isFinite(this.audio.duration) && this.audio.duration > 0 && this.audio.duration <= 43200
          ? this.audio.duration
          : 0;
      const dur = audioDur || Number(this.currentTrack.catalogDuration || this.currentTrack.duration || 0);
      this.syncTimeUi(cur, dur);
      this.syncNativePosition(false);
    });

    const onWaitingOrStalled = () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      if (!this.shouldPlay && this.audio.paused && !this.isPreparingTrack) return;
      // Si ya esta en reproduccion, reportar STATE_BUFFERING sin forzar pause() ni play() manuales en bucle
      if (!this.isBuffering) {
        this.isBuffering = true;
        this.updateChrome();
        this.syncNativePlaybackState("buffering", reqId);
      }
      this.armStalledWatchdog(reqId);
    };
    this.audio.addEventListener("waiting", onWaitingOrStalled);
    this.audio.addEventListener("stalled", onWaitingOrStalled);
    this.audio.addEventListener("canplay", () => {
      if (Number(this.audio.dataset.requestId || 0) === this.playRequestId) {
        this.clearStalledWatchdog();
      }
    });

    this.audio.addEventListener("playing", () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      this.clearStalledWatchdog();
      this._recoveringReqId = 0;
      this._awaitingCanPlayReqId = 0;
      this._hasStartedPlayingReqId = reqId;
      this.consecutivePlayErrors = 0;
      this.isBuffering = false;
      this.isResolvingTrack = false;
      this.isPreparingTrack = false;
      if (this.blobWatchdog) {
        clearTimeout(this.blobWatchdog);
        this.blobWatchdog = null;
      }
      if (!this.muted && !this.fadeRaf && this.audio.volume < 0.05) {
        this.audio.volume = Math.max(0.05, Number(this.volume) || 0.85);
      }
      const t = this.currentTrack;
      if (t) {
        this.rememberTracks([t]);
        this.db.upsertTrack(t).then(() => this.db.recordPlay(t.id)).catch(() => {});
      }
      this.updateChrome();
      this.syncNativePlaybackState("playing", reqId);
      if (this.currentView === "now_playing" || this.currentView === "queue") {
        void this.renderCurrentView();
      }
      this.startSpectrum();
      this.cancelActivePrefetch();
      if (t && !t.isLive && !this.offlineMode && navigator.onLine) {
        // Tras 3s de reproduccion estable, pre-resolver index+1 en segundo plano y luego cachear offline
        this.prefetchTimer = setTimeout(async () => {
          if (reqId !== this.playRequestId || this.audio.paused || this.currentTrack?.id !== t.id) return;
          const ctrl = new AbortController();
          this.prefetchAbortCtrl = ctrl;
          try {
            await this.preResolveNextInQueue(t.queueUid, reqId, ctrl.signal);
            if (!ctrl.signal.aborted && !t.hasOfflineBlob && t.streamUrl && reqId === this.playRequestId && !this.audio.paused && this.currentTrack?.id === t.id) {
              this.prefetchOfflineSilent(t);
            }
          } catch (_) {}
        }, 3000);
      }
    });
    this.audio.addEventListener("play", () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      if (this.audio.readyState >= 3) {
        this.clearStalledWatchdog();
        this.isBuffering = false;
        this.isResolvingTrack = false;
        this.updateChrome();
        this.syncNativePlaybackState("playing", reqId);
        this.startSpectrum();
      } else {
        // Mantener MediaSession en STATE_BUFFERING hasta que 'playing' confirme reproduccion real
        this.isBuffering = true;
        this.updateChrome();
        this.syncNativePlaybackState("buffering", reqId);
        this.armStalledWatchdog(reqId);
      }
    });
    this.audio.addEventListener("pause", () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId || this.isPreparingTrack) return;
      // Nunca reportar STATE_PAUSED ni apagar shouldPlay por eventos de buffering/carga inicial
      if (
        this.audio.seeking ||
        (this.shouldPlay && (this.isBuffering || this.isResolvingTrack || this._awaitingCanPlayReqId === reqId || this._hasStartedPlayingReqId !== reqId))
      ) {
        if (!this.isBuffering) {
          this.isBuffering = true;
          this.updateChrome();
          this.syncNativePlaybackState("buffering", reqId);
        }
        return;
      }
      this.clearStalledWatchdog();
      this.shouldPlay = false;
      this.desiredPlaying = false;
      this.isBuffering = false;
      this.isResolvingTrack = false;
      this.updateChrome();
      this.syncNativePlaybackState("paused", reqId);
      this.stopSpectrum();
    });
    this.audio.addEventListener("ended", () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (reqId !== this.playRequestId) return;
      this.clearStalledWatchdog();
      this.stopSpectrum();
      this.shouldPlay = true;
      this.desiredPlaying = true;
      this.playNext(true);
    });
    this.audio.addEventListener("error", async () => {
      const reqId = Number(this.audio.dataset.requestId || 0);
      if (!reqId || reqId !== this.playRequestId || !this.audio.getAttribute("src")) return;
      this.clearStalledWatchdog();
      this.stopSpectrum();
      this.cancelFade();
      if (this.blobWatchdog) {
        clearTimeout(this.blobWatchdog);
        this.blobWatchdog = null;
      }
      // Si Android WebView falla leyendo blob:, reintentar automaticamente con dataURL Base64
      if (this.currentTrack && this.activeBlobRef && !this.blobFallbackUsed) {
        await this.retryLocalBlobAsDataUrl(reqId);
        return;
      }
      if (this.currentTrack && this.currentTrack.hasOfflineBlob) {
        this.isBuffering = false;
        this.isResolvingTrack = false;
        this.isPreparingTrack = false;
        this.updateChrome();
        this.syncNativePlaybackState("paused", reqId);
        this.showToast(`No se pudo decodificar '${this.currentTrack.title}'.`, true);
        await this.advanceAfterPlaybackError();
        return;
      }
      if (!navigator.onLine) {
        await this.fallbackOfflineLibrary();
      } else {
        await this.tryRecoverAudioPlayback(reqId, "error");
      }
    });
  }

  clearStalledWatchdog() {
    if (this.stalledWatchdog) {
      clearTimeout(this.stalledWatchdog);
      this.stalledWatchdog = null;
    }
  }

  armStalledWatchdog(reqId) {
    if (this.stalledWatchdog) return;
    if (!reqId || reqId !== this.playRequestId || !this.shouldPlay) return;
    if (!this.currentTrack || this.currentTrack.isLive || this.currentTrack.hasOfflineBlob) return;
    if (this.offlineMode || !navigator.onLine || this.isPreparingTrack || this.isResolvingTrack) return;

    const snapTime = Number(this.audio.currentTime || 0);
    const snapSrc = String(this.audio.currentSrc || this.audio.src || "");
    if (!snapSrc) return;

    this.stalledWatchdog = setTimeout(() => {
      this.stalledWatchdog = null;
      if (reqId !== this.playRequestId || !this.shouldPlay || this.audio.paused) return;
      if (this.isPreparingTrack || this.isResolvingTrack || this.offlineMode || !navigator.onLine) return;
      const curTime = Number(this.audio.currentTime || 0);
      const curSrc = String(this.audio.currentSrc || this.audio.src || "");
      if (curSrc !== snapSrc) return;
      if (this.audio.readyState < 3 && Math.abs(curTime - snapTime) < 0.25) {
        void this.tryRecoverAudioPlayback(reqId, "stalled");
      }
    }, 9000);
  }

  async tryRecoverAudioPlayback(reqId, reason = "error") {
    if (!reqId || reqId !== this.playRequestId || !this.currentTrack || this.currentTrack.isLive || this.currentTrack.hasOfflineBlob) {
      return;
    }
    if (!navigator.onLine) {
      await this.fallbackOfflineLibrary();
      return;
    }
    if (this._recoveringReqId === reqId) return;
    this._recoveringReqId = reqId;

    const applyStreamAndPlay = async (nextTrack, nextSrc) => {
      if (reqId !== this.playRequestId) return;
      const merged = {
        ...nextTrack,
        title: this.currentTrack?.title || nextTrack.title,
        artist: this.currentTrack?.artist || nextTrack.artist,
        coverUrl: this.currentTrack?.coverUrl || nextTrack.coverUrl,
        catalogDuration: this.currentTrack?.catalogDuration || nextTrack.catalogDuration || nextTrack.duration,
      };
      this.hasLoadedMetadataForCurrentTrack = false;
      this.currentTrack = merged;
      const qSlot = this.findQueueIndexByUid(merged.queueUid);
      if (qSlot >= 0) this.queue[qSlot] = merged;
      this.isResolvingTrack = false;
      const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
      // Liberar el candado antes de cargar la URL alternativa para permitir avanzar si vuelve a fallar
      this._recoveringReqId = 0;

      if (this.shouldUseNativeExo(merged, null)) {
        this.usingNativeExo = true;
        this.audio.dataset.requestId = "";
        const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
        this.isBuffering = Boolean(this.shouldPlay);
        this.updateChrome();
        this.syncNativeVolume(targetVol);
        await media.loadAndPlay({
          url: nextSrc,
          userAgent: merged.streamUserAgent || "",
          title: merged.title || "VynCloud",
          artist: merged.artist || "Offline & Online",
          album: merged.album || "VynCloud",
          artworkUrl: await this.resolveNativeArtworkUrl(merged),
          duration: this.getSafeNativeDurationSec(merged),
          mediaId: this.getNativeMediaId(merged),
          requestId: String(reqId),
          isLive: Boolean(merged.isLive),
          autoPlay: Boolean(this.shouldPlay),
        });
        return;
      }

      this.usingNativeExo = false;
      this.isPreparingTrack = true;
      this.audio.preload = "auto";
      this.audio.volume = targetVol;
      this.audio.dataset.requestId = String(reqId);
      this.audio.src = nextSrc;
      this.audio.load();
      this.isPreparingTrack = false;
      this.syncNativePlaybackState("buffering", reqId, merged);
      if (this.shouldPlay) {
        await this.armPlaybackStart(reqId, targetVol, false);
      }
    };

    try {
      if (reason && reason !== "error" && reason !== "stalled") {
        this.lastPlayErrorReason = String(reason);
      }
      const cur = this.currentTrack;
      const triedUrls = new Set([...(cur._triedUrls || []), cur.streamUrl].filter(Boolean));
      const excludeHosts = [...new Set([...(cur._excludeHosts || []), ...(cur.streamHost ? [cur.streamHost] : [])])];

      // 1. Probar siguiente URL compatible / proxy disponible antes de buscar otros servidores
      const remainingAlts = (cur._altUrls || []).filter((u) => u && !triedUrls.has(u));
      if (remainingAlts.length) {
        const nextUrl = remainingAlts[0];
        await applyStreamAndPlay(
          {
            ...cur,
            streamUrl: nextUrl,
            _altUrls: remainingAlts.slice(1),
            _triedUrls: [...triedUrls, nextUrl],
          },
          nextUrl
        );
        return;
      }

      // 2. Si el stream fallido venia de cache/prefetch expirado, invalidar cache y re-resolver una vez antes de gastar rescate
      if (cur._usedCachedStream && !cur._cacheRefreshedOnce) {
        this.catalog.invalidateStreamCache(cur);
        this.isResolvingTrack = true;
        this.isBuffering = true;
        this.updateChrome();
        const fresh = await this.catalog.resolveFullTrack({
          ...cur,
          _usedCachedStream: false,
          _cacheRefreshedOnce: true,
          _verifyFormats: true,
          _allowRescue: false,
          _excludeHosts: [],
          streamUrl: "",
        });
        if (reqId !== this.playRequestId) return;
        this.isResolvingTrack = false;
        if (fresh?.streamUrl && !triedUrls.has(fresh.streamUrl)) {
          await applyStreamAndPlay(
            {
              ...cur,
              ...fresh,
              streamUserAgent: fresh.streamUserAgent || "",
              _usedCachedStream: false,
              _cacheRefreshedOnce: true,
              _triedUrls: [...triedUrls, fresh.streamUrl],
            },
            fresh.streamUrl
          );
          return;
        }
        if (this.catalog._lastResolveError) this.lastPlayErrorReason = this.catalog._lastResolveError;
      }

      // 3. Reintentar el mismo videoId en servidores de respaldo (Piped/Invidious) excluyendo cliente fallido
      if (!cur._sameVidServerRetried && (cur.videoId || String(cur.id || "").startsWith("yt:"))) {
        this.catalog.invalidateStreamCache(cur);
        this.isResolvingTrack = true;
        this.isBuffering = true;
        this.updateChrome();
        const sameVidAlt = await this.catalog.resolveFullTrack({
          ...cur,
          _sameVidServerRetried: true,
          _verifyFormats: true,
          _allowRescue: false,
          _excludeHosts: excludeHosts,
          streamUrl: "",
        });
        if (reqId !== this.playRequestId) return;
        this.isResolvingTrack = false;
        if (sameVidAlt?.streamUrl && !triedUrls.has(sameVidAlt.streamUrl)) {
          await applyStreamAndPlay(
            {
              ...cur,
              ...sameVidAlt,
              streamUserAgent: sameVidAlt.streamUserAgent || "",
              _sameVidServerRetried: true,
              _excludeHosts: excludeHosts,
              _triedUrls: [...triedUrls, sameVidAlt.streamUrl],
            },
            sameVidAlt.streamUrl
          );
          return;
        }
        if (this.catalog._lastResolveError) this.lastPlayErrorReason = this.catalog._lastResolveError;
      }

      // 4. Busqueda de rescate con videoId alternativo (hasta 2 intentos respetando anti-remix y +-15s)
      const rescueCount = Number(cur._rescueCount || 0);
      if (rescueCount < 2) {
        const excludedVids = [...new Set([...(cur._excludeVideoIds || []), ...(cur.videoId ? [cur.videoId] : [])])];
        this.catalog.invalidateStreamCache(cur);
        this.isResolvingTrack = true;
        this.isBuffering = true;
        this.updateChrome();
        const rescued = await this.catalog.resolveFullTrack({
          ...cur,
          _verifyFormats: true,
          _allowRescue: true,
          _rescueCount: rescueCount + 1,
          _excludeVideoIds: excludedVids,
          _excludeHosts: [],
          streamUrl: "",
        });
        if (reqId !== this.playRequestId) return;
        this.isResolvingTrack = false;
        if (rescued?.streamUrl && !triedUrls.has(rescued.streamUrl)) {
          await applyStreamAndPlay(
            {
              ...cur,
              ...rescued,
              streamUserAgent: rescued.streamUserAgent || "",
              _rescueCount: rescueCount + 1,
              _excludeVideoIds: excludedVids,
              _triedUrls: [...triedUrls, rescued.streamUrl],
            },
            rescued.streamUrl
          );
          return;
        }
        if (this.catalog._lastResolveError) this.lastPlayErrorReason = this.catalog._lastResolveError;
      }

      // 5. Respaldo final con descarga directa en blob si el error no fue 403/404 ni stall
      if (!cur._blobBackupTried && cur.streamUrl && reason !== "stalled" && !/403|404/.test(String(this.lastPlayErrorReason || ""))) {
        this.currentTrack = { ...cur, _blobBackupTried: true };
        try {
          const { blob, mimeType } = await downloadBlobWithFallback(cur.streamUrl, 12000);
          if (reqId === this.playRequestId && blob?.size > 4000) {
            const safeBlob = new Blob([await blob.arrayBuffer()], { type: inferAudioMime(cur.streamUrl, mimeType) });
            if (reqId !== this.playRequestId) return;
            this.usingNativeExo = false;
            this.activeBlobRef = safeBlob;
            this.blobFallbackUsed = false;
            this.hasLoadedMetadataForCurrentTrack = false;
            if (this.activeObjectUrl) URL.revokeObjectURL(this.activeObjectUrl);
            this.activeObjectUrl = URL.createObjectURL(safeBlob);
            this.isPreparingTrack = true;
            const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
            this.audio.preload = "auto";
            this.audio.volume = targetVol;
            this._recoveringReqId = 0;
            this.audio.dataset.requestId = String(reqId);
            this.audio.src = this.activeObjectUrl;
            this.audio.load();
            this.isPreparingTrack = false;
            this.syncNativePlaybackState("buffering", reqId, this.currentTrack);
            if (this.shouldPlay) {
              await this.armPlaybackStart(reqId, targetVol, false);
            }
            return;
          }
        } catch (_) {}
      }

      if (reqId === this.playRequestId) {
        await this.advanceAfterPlaybackError();
      }
    } catch (_) {
      if (reqId === this.playRequestId) {
        this.isResolvingTrack = false;
        await this.advanceAfterPlaybackError();
      }
    } finally {
      if (this._recoveringReqId === reqId) this._recoveringReqId = 0;
    }
  }

  async retryLocalBlobAsDataUrl(expectedRequestId) {
    if (!this.activeBlobRef || this.blobFallbackUsed || expectedRequestId !== this.playRequestId) return;
    if (this.activeBlobRef.size > 24 * 1024 * 1024) {
      this.showToast("El archivo local supera 24 MB para respaldo Base64.", true);
      return;
    }
    this.blobFallbackUsed = true;
    try {
      const dataUrl = await blobToDataUrl(this.activeBlobRef);
      if (expectedRequestId !== this.playRequestId || !dataUrl) return;
      this.isPreparingTrack = true;
      this.audio.src = dataUrl;
      this.audio.load();
      this.isPreparingTrack = false;
      await this.audio.play();
    } catch (err) {
      this.isBuffering = false;
      this.isPreparingTrack = false;
      this.isResolvingTrack = false;
      this.updateChrome();
      this.syncNativePlaybackState("paused", expectedRequestId);
      this.showToast(`Error al reproducir audio local: ${err?.message || "formato no soportado"}`, true);
    }
  }

  bindNetwork() {
    window.addEventListener("online", () => {
      this.showToast("Conexion restaurada.");
      this.updateChrome();
    });
    window.addEventListener("offline", async () => {
      this.offlineMode = true;
      this.updateChrome();
      if (this.currentTrack && !this.currentTrack.hasOfflineBlob) {
        await this.fallbackOfflineLibrary();
      } else {
        this.showToast("Sin internet · Siguiendo con tu musica offline en IndexedDB.");
      }
    });
  }

  bindBackButton() {
    window.Capacitor?.Plugins?.App?.addListener?.("backButton", () => {
      const modalEl = document.getElementById("modalOverlay");
      if (modalEl && !modalEl.classList.contains("hidden") && modalEl.classList.contains("is-modal-open")) {
        this.closeModal();
        return;
      }
      if (this.currentView === "now_playing") {
        this.switchView(this.previousView && this.previousView !== "now_playing" ? this.previousView : "favorites");
      }
    });
  }

  startSpectrum() {
    this.stopSpectrum();
    const miniBars = Array.from(document.querySelectorAll("#miniSpectrum .spec-bar"));
    const heroBars = Array.from(document.querySelectorAll("#heroSpectrum .spec-bar"));
    this.specInterval = setInterval(() => {
      const now = Date.now();
      for (let i = 0; i < miniBars.length; i++) {
        const s = 0.18 + (Math.sin(now / 130 + i * 0.8) * 0.5 + 0.5) * 0.72 + Math.random() * 0.1;
        miniBars[i].style.transform = `scaleY(${Math.min(1, s).toFixed(3)})`;
      }
      if (this.currentView === "now_playing") {
        for (let i = 0; i < heroBars.length; i++) {
          const s = 0.2 + (Math.cos(now / 140 + i * 0.65) * 0.5 + 0.5) * 0.72 + Math.random() * 0.08;
          heroBars[i].style.transform = `scaleY(${Math.min(1, s).toFixed(3)})`;
        }
      }
    }, 95);
  }

  stopSpectrum() {
    if (this.specInterval) {
      clearInterval(this.specInterval);
      this.specInterval = null;
    }
    document.querySelectorAll(".spec-bar").forEach((b) => {
      b.style.transform = "scaleY(0.22)";
    });
  }

  // --- Navegacion iOS 27 (GPU transform/opacity + píldora deslizante + sheet gestual) ---

  getMobileNavIndex(viewKey) {
    if (viewKey === "favorites") return 0;
    if (viewKey === "library") return 1;
    if (viewKey === "explore") return 2;
    if (viewKey === "now_playing") return 3;
    return 4;
  }

  updateMobileDockIndicator(viewKey, overrideIdx = null) {
    const idx = overrideIdx != null ? overrideIdx : this.getMobileNavIndex(viewKey);
    const indicator = document.getElementById("mobileNavIndicator");
    if (indicator) {
      indicator.style.transform = `translate3d(${idx * 100}%, 0, 0)`;
    }
    const btns = document.querySelectorAll(".mobile-bottom-nav .m-nav-btn");
    btns.forEach((btn, i) => {
      btn.classList.toggle("active", i === idx);
    });
  }

  bindScrollCompactTitle() {
    const listBox = document.getElementById("trackListContainer");
    if (!listBox) return;
    let scrolledState = false;
    listBox.addEventListener(
      "scroll",
      () => {
        const next = listBox.scrollTop > 18;
        if (next === scrolledState) return;
        scrolledState = next;
        const header = document.querySelector("#listViewSection .view-header");
        if (header) header.classList.toggle("is-scrolled", next);
      },
      { passive: true }
    );
  }

  bindNowPlayingSheetDrag() {
    const npSec = document.getElementById("nowPlayingSection");
    const shell = document.getElementById("appShell");
    const handle = document.getElementById("npSheetHandle");
    const topBar = npSec?.querySelector(".np-top-bar");
    const topbar = document.querySelector(".topbar");
    const listSec = document.getElementById("listViewSection");
    if (!npSec || !shell) return;

    let dragging = false;
    let startY = 0;
    let startTime = 0;
    let lastDy = 0;

    const resetInlineSheetStyles = () => {
      npSec.classList.remove("is-sheet-dragging");
      shell.classList.remove("is-sheet-dragging");
      npSec.style.transform = "";
      if (topbar) {
        topbar.style.transform = "";
        topbar.style.opacity = "";
      }
      if (listSec) {
        listSec.style.transform = "";
        listSec.style.opacity = "";
      }
    };

    const onStart = (y, target) => {
      const isHorizontalTvOrPc = Boolean(
        window.matchMedia?.("(min-width: 768px), (orientation: landscape) and (max-height: 640px)")?.matches
      );
      if (isHorizontalTvOrPc || this.currentView !== "now_playing") return;
      if (target?.closest?.("button")) return;
      dragging = true;
      startY = y;
      startTime = Date.now();
      lastDy = 0;
      npSec.classList.add("is-sheet-dragging");
      shell.classList.add("is-sheet-dragging");
    };

    const onMove = (y, ev) => {
      if (!dragging) return;
      const dy = Math.max(0, y - startY);
      lastDy = dy;
      if (dy > 4 && ev?.cancelable) ev.preventDefault();
      npSec.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
      const p = Math.min(1, dy / 320);
      const bgScale = (0.94 + p * 0.06).toFixed(4);
      const bgOpacity = (0.65 + p * 0.35).toFixed(3);
      if (topbar) {
        topbar.style.transform = `scale(${bgScale})`;
        topbar.style.opacity = bgOpacity;
      }
      if (listSec) {
        listSec.style.transform = `scale(${bgScale})`;
        listSec.style.opacity = bgOpacity;
      }
    };

    const onEnd = () => {
      if (!dragging) return;
      dragging = false;
      const elapsed = Math.max(1, Date.now() - startTime);
      const vy = lastDy / elapsed;
      resetInlineSheetStyles();
      if (lastDy > 90 || (lastDy > 30 && vy > 0.45)) {
        const backTarget = this.previousView && this.previousView !== "now_playing" ? this.previousView : "favorites";
        void this.switchView(backTarget);
      }
    };

    [handle, topBar].forEach((zone) => {
      if (!zone) return;
      zone.addEventListener("touchstart", (e) => onStart(e.touches[0].clientY, e.target), { passive: true });
      zone.addEventListener("touchmove", (e) => onMove(e.touches[0].clientY, e), { passive: false });
      zone.addEventListener("touchend", onEnd, { passive: true });
      zone.addEventListener("touchcancel", onEnd, { passive: true });
    });
  }

  clearListTransitionArtifacts() {
    if (this._ghostTimer) {
      clearTimeout(this._ghostTimer);
      this._ghostTimer = null;
    }
    const panel = document.getElementById("contentPanel");
    if (panel) {
      panel.querySelectorAll(".view-ghost").forEach((g) => g.remove());
    }
    const listSec = document.getElementById("listViewSection");
    if (listSec) {
      listSec.classList.remove("view-entering", "view-tab-next", "view-tab-prev", "view-push-in", "view-pop-under");
    }
  }

  async switchView(viewKey) {
    this.hideSuggestions();
    const oldView = this.currentView;
    const isNp = viewKey === "now_playing";
    const mainTabs = ["favorites", "library", "explore"];
    const isSecondary = (v) => Boolean(v && v !== "now_playing" && !mainTabs.includes(v));

    if (!isNp) this.previousView = viewKey;
    else if (oldView !== "now_playing") this.previousView = oldView;
    this.currentView = viewKey;

    document.querySelectorAll(".nav-btn[data-view]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewKey);
    });
    this.updateMobileDockIndicator(viewKey);

    const panel = document.getElementById("contentPanel");
    const listSec = document.getElementById("listViewSection");
    const npSec = document.getElementById("nowPlayingSection");
    const shell = document.getElementById("appShell");

    this.clearListTransitionArtifacts();

    const reducedMotion = Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    const sameView = viewKey === oldView;
    const wasNp = oldView === "now_playing";

    const oldTabIdx = mainTabs.indexOf(oldView);
    const newTabIdx = mainTabs.indexOf(viewKey);
    const isTabSwitch = !sameView && oldTabIdx !== -1 && newTabIdx !== -1;
    const isPush = !sameView && !isNp && !wasNp && isSecondary(viewKey);
    const isPop = !sameView && !isNp && !wasNp && isSecondary(oldView) && mainTabs.includes(viewKey);

    let ghost = null;
    if ((isPush || isPop) && panel && listSec && !reducedMotion) {
      const oldListBox = document.getElementById("trackListContainer");
      const oldScrollTop = oldListBox ? oldListBox.scrollTop : 0;
      ghost = listSec.cloneNode(true);
      ghost.removeAttribute("id");
      ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
      ghost.classList.remove("desktop-hidden", "view-entering", "view-tab-next", "view-tab-prev", "view-push-in", "view-pop-under");
      ghost.classList.add("view-ghost", isPush ? "is-push-under" : "is-pop-out");
      panel.appendChild(ghost);
      const ghostList = ghost.querySelector(".track-list");
      if (ghostList) ghostList.scrollTop = oldScrollTop;
    }

    if (listSec) listSec.classList.toggle("desktop-hidden", isNp);
    if (npSec) {
      npSec.classList.toggle("desktop-hidden", !isNp);
      npSec.classList.toggle("is-sheet-open", isNp);
    }
    if (shell) shell.classList.toggle("is-now-playing", isNp);

    await this.renderCurrentView();
    this.updateChrome();

    if (!isNp && listSec) {
      const header = listSec.querySelector(".view-header");
      const listBox = document.getElementById("trackListContainer");
      if (header) header.classList.remove("is-scrolled");
      if (listBox && viewKey !== "queue" && !sameView && !wasNp) {
        listBox.scrollTop = 0;
      }

      if (!reducedMotion && !sameView && !wasNp) {
        if (isPush) {
          listSec.classList.add("view-push-in");
          this._ghostTimer = setTimeout(() => this.clearListTransitionArtifacts(), 340);
        } else if (isPop) {
          listSec.classList.add("view-pop-under");
          this._ghostTimer = setTimeout(() => this.clearListTransitionArtifacts(), 340);
        } else if (isTabSwitch) {
          void listSec.offsetWidth;
          listSec.classList.add(newTabIdx > oldTabIdx ? "view-tab-next" : "view-tab-prev");
          this._ghostTimer = setTimeout(() => this.clearListTransitionArtifacts(), 280);
        }
      }
    }

    if (viewKey === "explore" && !this.offlineMode && !this.onlineResults.length && !this.onlineLoading) {
      this.loadOnlineCatalog(this.getSearchQuery());
    }
  }

  getSearchQuery() {
    return (document.getElementById("searchInput").value || "").trim();
  }

  abortSuggestions() {
    if (this.suggestAbortCtrl) {
      try {
        this.suggestAbortCtrl.abort();
      } catch (_) {}
      this.suggestAbortCtrl = null;
    }
  }

  updateSearchLoadingUi() {
    const busy = Boolean(this.onlineLoading || this.suggestLoading);
    const spinner = document.getElementById("searchSpinner");
    const pill = spinner?.closest(".search-pill");
    if (spinner) spinner.classList.toggle("hidden", !busy);
    if (pill) pill.classList.toggle("is-searching", busy);
  }

  onSearchInput() {
    const q = this.getSearchQuery();
    document.getElementById("btnClearSearch").classList.toggle("hidden", !q);
    if (this.suggestTimer) clearTimeout(this.suggestTimer);
    this.abortSuggestions();

    if (!q) {
      this.suggestSeq++;
      this.suggestLoading = false;
      this.updateSearchLoadingUi();
      this.hideSuggestions();
      if (this.currentView !== "explore") this.renderCurrentView();
      return;
    }

    this.suggestTimer = setTimeout(() => this.fetchSuggestions(q), 200);
    if (this.currentView !== "explore") this.renderCurrentView();
  }

  onSearchKeyDown(e) {
    const dd = document.getElementById("suggestDropdown");
    const open = !dd.classList.contains("hidden") && this.suggestions.length > 0;
    if (e.key === "ArrowDown" && open) {
      e.preventDefault();
      this.suggestIdx = (this.suggestIdx + 1) % this.suggestions.length;
      this.renderSuggestions();
    } else if (e.key === "ArrowUp" && open) {
      e.preventDefault();
      this.suggestIdx = (this.suggestIdx - 1 + this.suggestions.length) % this.suggestions.length;
      this.renderSuggestions();
    } else if (e.key === "Escape") {
      this.hideSuggestions();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (open && this.suggestIdx >= 0 && this.suggestIdx < this.suggestions.length) {
        this.activateSuggestion(this.suggestions[this.suggestIdx]);
      } else {
        this.hideSuggestions();
        this.onSearchSubmit();
      }
    }
  }

  async fetchSuggestions(query) {
    const seq = ++this.suggestSeq;
    this.abortSuggestions();
    const ctrl = new AbortController();
    this.suggestAbortCtrl = ctrl;

    const local = await this.db.listTracks();
    const instant = await this.catalog.getLiveSuggestions(query, local, this.historyTracks, true, 4);
    if (seq === this.suggestSeq && instant.length) {
      this.suggestions = instant;
      this.suggestIdx = -1;
      this.renderSuggestions();
    }
    if (this.offlineMode || query.length < 2 || ctrl.signal.aborted) return;
    this.suggestLoading = true;
    this.updateSearchLoadingUi();
    try {
      const full = await this.catalog.getLiveSuggestions(query, local, this.historyTracks, false, 7, {
        signal: ctrl.signal,
      });
      if (seq !== this.suggestSeq || ctrl.signal.aborted || this.getSearchQuery() !== query) return;
      this.suggestions = full;
      this.suggestIdx = -1;
      this.renderSuggestions();
    } catch (err) {
      if (err?.name !== "AbortError") throw err;
    } finally {
      if (seq === this.suggestSeq) {
        this.suggestLoading = false;
        this.updateSearchLoadingUi();
      }
    }
  }

  renderSuggestions() {
    const dd = document.getElementById("suggestDropdown");
    if (!this.suggestions.length) {
      this.hideSuggestions();
      return;
    }
    dd.innerHTML = this.suggestions
      .map((s, idx) => {
        const isLocal = s.kind === "local";
        const lead = isLocal ? "●" : s.kind === "song" ? "♫" : "↗";
        const label = s.artist ? `${s.title} · ${s.artist}` : s.title;
        return `<div class="suggest-row ${idx === this.suggestIdx ? "active" : ""}" data-sidx="${idx}">
          <span class="suggest-lead ${isLocal ? "local" : ""}">${lead}</span>
          <span class="suggest-text">${escapeHtml(label)}</span>
          <span class="suggest-badge ${isLocal ? "local" : ""}">${escapeHtml(s.sub)}</span>
        </div>`;
      })
      .join("");
    dd.querySelectorAll(".suggest-row").forEach((el) => {
      let triggered = false;
      const runActivate = (ev) => {
        if (triggered) return;
        triggered = true;
        ev.preventDefault();
        const item = this.suggestions[Number(el.dataset.sidx)];
        if (item) void this.activateSuggestion(item);
      };
      el.addEventListener("mousedown", (ev) => {
        if (ev.button === 0) runActivate(ev);
      });
      el.addEventListener("click", (ev) => runActivate(ev));
    });
    dd.classList.remove("hidden");
  }

  hideSuggestions() {
    this.abortSuggestions();
    this.suggestLoading = false;
    this.updateSearchLoadingUi();
    document.getElementById("suggestDropdown").classList.add("hidden");
    this.suggestIdx = -1;
  }

  rememberSubmittedQuery(query) {
    const clean = String(query || "").trim();
    if (!clean) return;
    const norm = clean.toLowerCase();
    this.recentQueries = [clean, ...this.recentQueries.filter((q) => q.toLowerCase() !== norm)].slice(0, 20);
  }

  async activateSuggestion(item) {
    this.hideSuggestions();
    if (item.track && (item.kind === "local" || item.kind === "song")) {
      document.getElementById("searchInput").value = item.track.title;
      document.getElementById("btnClearSearch").classList.remove("hidden");
      this.rememberSubmittedQuery(item.track.title);
      await this.playFromList(item.track, [item.track]);
      return;
    }
    document.getElementById("searchInput").value = item.query;
    document.getElementById("btnClearSearch").classList.remove("hidden");
    this.rememberSubmittedQuery(item.query);
    if (!this.offlineMode) {
      await this.switchView("explore");
      this.loadOnlineCatalog(item.query);
    } else {
      await this.renderCurrentView();
    }
  }

  async onSearchSubmit() {
    const q = this.getSearchQuery();
    if (q) this.rememberSubmittedQuery(q);
    if (this.currentView === "explore") {
      if (!this.offlineMode) this.loadOnlineCatalog(q);
      return;
    }
    await this.renderCurrentView();
    if (q && !this.offlineMode) {
      await this.switchView("explore");
      this.loadOnlineCatalog(q);
    }
  }

  cancelActivePrefetch() {
    if (this.prefetchTimer) {
      clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
    if (this.searchPrefetchTimer) {
      clearTimeout(this.searchPrefetchTimer);
      this.searchPrefetchTimer = null;
    }
    if (this.prefetchAbortCtrl) {
      try {
        this.prefetchAbortCtrl.abort();
      } catch (_) {}
      this.prefetchAbortCtrl = null;
    }
  }

  scheduleSearchPrefetch(items) {
    if (!Array.isArray(items) || !items.length || this.offlineMode || !navigator.onLine) return;
    if (this.isResolvingTrack || this.isPreparingTrack) return;
    if (this.searchPrefetchTimer) {
      clearTimeout(this.searchPrefetchTimer);
      this.searchPrefetchTimer = null;
    }
    if (this.prefetchAbortCtrl) {
      try {
        this.prefetchAbortCtrl.abort();
      } catch (_) {}
      this.prefetchAbortCtrl = null;
    }
    // Pre-resolver en silencio el audio del resultado #1 apenas lleguen resultados de busqueda
    const targets = items.slice(0, 1);
    const ctrl = new AbortController();
    this.prefetchAbortCtrl = ctrl;
    this.searchPrefetchTimer = setTimeout(async () => {
      this.searchPrefetchTimer = null;
      for (const candidate of targets) {
        if (ctrl.signal.aborted || this.offlineMode || !navigator.onLine) return;
        if (this.isResolvingTrack || this.isPreparingTrack) return;
        try {
          const resolved = await this.catalog.preResolveTrack(candidate, { signal: ctrl.signal });
          if (ctrl.signal.aborted) return;
          if (resolved?.streamUrl) {
            const idx = this.onlineResults.findIndex((r) => r.id === candidate.id);
            if (idx >= 0) {
              const cur = this.onlineResults[idx];
              this.onlineResults[idx] = {
                ...cur,
                ...resolved,
                title: cur.title,
                artist: cur.artist,
                coverUrl: normalizeCoverUrl(cur.coverUrl || resolved.coverUrl, cur.videoId),
              };
            }
          }
        } catch (_) {}
      }
    }, 20);
  }

  async loadOnlineCatalog(query = "") {
    if (this.offlineMode) return;
    this.onlineLoading = true;
    this.onlineError = "";
    this.updateSearchLoadingUi();
    if (navigator.onLine) this.catalog.warmUpPools();
    await this.renderCurrentView();
    try {
      let items = [];
      if (this.exploreSource === "mix") {
        items = await this.catalog.searchMix(query, this.exploreGenre, 24);
      } else if (this.exploreSource === "audius") {
        items = await this.catalog.searchAudius(query, this.exploreGenre, 25);
      } else if (this.exploreSource === "archive") {
        items = await this.catalog.searchArchiveMusic(query, 18);
      } else {
        items = await this.catalog.searchRadios(query, this.exploreGenre, 24);
      }
      this.onlineResults = items;
      if (items.length && !this.offlineMode && navigator.onLine) {
        this.catalog.warmUpPools();
        if (!this.isResolvingTrack && !this.isPreparingTrack) {
          this.scheduleSearchPrefetch(items);
        }
      }
    } catch (err) {
      this.onlineError = err?.message || "No se pudo conectar al catalogo online.";
    } finally {
      this.onlineLoading = false;
      this.updateSearchLoadingUi();
      if (this.currentView === "explore") await this.renderCurrentView();
    }
  }

  rememberTracks(items) {
    const seen = new Set(this.historyTracks.map((t) => t.id));
    const fresh = (items || []).filter((t) => t && !t.isLive && !seen.has(t.id));
    if (!fresh.length) return;
    this.historyTracks = [...fresh, ...this.historyTracks].slice(0, 80);
  }

  // --- Render Vistas ---

  async renderSidebar() {
    const pls = await this.db.listPlaylists();
    const box = document.getElementById("sidebarPlaylists");
    box.innerHTML = pls.length
      ? pls
          .map(
            (p) =>
              `<button class="nav-btn ${this.currentView === `playlist:${p.id}` ? "active" : ""}" data-view="playlist:${p.id}">
                <span class="ico">♫</span><span>${escapeHtml(p.name)} (${p.trackCount})</span>
              </button>`
          )
          .join("")
      : `<div style="font-size:12px;color:var(--text-muted);padding:6px 10px">Sin playlists aun</div>`;

    box.querySelectorAll("[data-view]").forEach((b) =>
      b.addEventListener("click", () => this.switchView(b.dataset.view))
    );

    const stats = await this.db.getStats();
    document.getElementById("libraryStats").textContent = `${stats.offlineTracks} offline · ${stats.favoriteTracks} favoritas · ${fmtBytes(
      stats.cacheBytes
    )}`;
  }

  scrollActiveRowIntoView(container) {
    if (!container) return;
    const activeRow = container.querySelector(".track-row.active");
    if (!activeRow) return;
    requestAnimationFrame(() => {
      try {
        activeRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (_) {
        activeRow.scrollIntoView();
      }
    });
  }

  async renderCurrentView() {
    const q = this.getSearchQuery();
    if (this.currentView === "now_playing") {
      const npBox = document.getElementById("npQueueList");
      if (!this.queue.length) {
        npBox.innerHTML = `<div class="empty-state" style="padding:18px 8px"><p>${
          this.currentTrack
            ? "Sin canciones en la cola. Activa Autoplay o busca mas musica."
            : "Elige una cancion para ver aqui la cola."
        }</p></div>`;
      } else {
        this.renderTrackList(npBox, this.queue, { onRemoveQueue: true, isQueueList: true });
        this.scrollActiveRowIntoView(npBox);
      }
      return;
    }

    let title = "VynCloud";
    let sub = "";
    let tracks = [];
    let chips = [];
    const actions = [];

    if (this.currentView === "favorites") {
      tracks = await this.db.listTracks({ favoritesOnly: true, query: q });
      const offCount = tracks.filter((t) => t.hasOfflineBlob).length;
      title = "♥ Mis Favoritas";
      sub = `${tracks.length} favoritas · ${offCount} offline en IndexedDB`;
      actions.push({ label: "▶ Reproducir", primary: true, fn: () => this.playList(tracks) });
      actions.push({ label: "Aleatorio", fn: () => this.playList(tracks, true) });
    } else if (this.currentView === "library") {
      tracks = await this.db.listTracks({ offlineOnly: true, query: q });
      if (this.libraryFilter === "downloaded") tracks = tracks.filter((t) => t.source !== "local");
      if (this.libraryFilter === "local") tracks = tracks.filter((t) => t.source === "local");
      title = "Biblioteca Offline (IndexedDB)";
      sub = `${tracks.length} pistas disponibles sin internet`;
      actions.push({ label: "▶ Reproducir", primary: true, fn: () => this.playList(tracks) });
      chips = [
        { label: "Todas", active: this.libraryFilter === "all", fn: () => ((this.libraryFilter = "all"), this.renderCurrentView()) },
        { label: "Descargadas", active: this.libraryFilter === "downloaded", fn: () => ((this.libraryFilter = "downloaded"), this.renderCurrentView()) },
        { label: "Importadas", active: this.libraryFilter === "local", fn: () => ((this.libraryFilter = "local"), this.renderCurrentView()) },
      ];
    } else if (this.currentView === "explore") {
      title = "Explorar Musica Online";
      sub = this.offlineMode
        ? "Modo Offline activado · toca el candado para volver a internet"
        : this.onlineLoading
        ? "Buscando en catalogos..."
        : `${this.onlineResults.length} resultados listos para reproducir o guardar`;
      tracks = this.offlineMode ? [] : this.onlineResults;
      if (!this.offlineMode && tracks.length) {
        actions.push({ label: "▶ Reproducir #1", primary: true, fn: () => this.playFromList(tracks[0], tracks) });
      }
      actions.push({ label: "Actualizar", fn: () => this.loadOnlineCatalog(q) });
      chips = EXPLORE_SOURCES.map((s) => ({
        label: s.label,
        active: this.exploreSource === s.key,
        fn: () => {
          this.exploreSource = s.key;
          this.exploreGenre = s.key === "radio" ? "Todas" : "Todos";
          this.loadOnlineCatalog(this.getSearchQuery());
        },
      }));
      if (this.exploreSource === "audius") {
        AUDIUS_GENRES.forEach((g) =>
          chips.push({
            label: g,
            active: this.exploreGenre === g,
            fn: () => {
              this.exploreGenre = g;
              this.loadOnlineCatalog(this.getSearchQuery());
            },
          })
        );
      } else if (this.exploreSource === "radio") {
        RADIO_TAGS.forEach((g) =>
          chips.push({
            label: g,
            active: this.exploreGenre === g,
            fn: () => {
              this.exploreGenre = g;
              this.loadOnlineCatalog(this.getSearchQuery());
            },
          })
        );
      }
    } else if (this.currentView === "recent") {
      tracks = await this.db.listRecentTracks(40);
      title = "Recientes";
      sub = `${tracks.length} canciones reproducidas recientemente`;
      actions.push({ label: "▶ Reproducir", primary: true, fn: () => this.playList(tracks) });
    } else if (this.currentView === "queue") {
      tracks = this.queue;
      title = "Cola de Reproduccion";
      sub = `${tracks.length} canciones en cola`;
      if (tracks.length) {
        actions.push({ label: "Limpiar cola", fn: () => ((this.queue = []), (this.queueIndex = -1), this.renderCurrentView()) });
      }
    } else if (this.currentView.startsWith("playlist:")) {
      const pid = Number(this.currentView.split(":")[1]);
      const pls = await this.db.listPlaylists();
      const pl = pls.find((p) => p.id === pid);
      if (pl) {
        tracks = await this.db.getPlaylistTracks(pid);
        title = pl.name;
        sub = `${tracks.length} canciones en playlist`;
        actions.push({ label: "▶ Reproducir", primary: true, fn: () => this.playList(tracks) });
        actions.push({ label: "Eliminar", fn: async () => (await this.db.deletePlaylist(pid), await this.renderSidebar(), this.switchView("favorites")) });
      }
    }

    document.getElementById("viewTitle").textContent = title;
    document.getElementById("viewSubtitle").textContent = sub;

    const actionsEl = document.getElementById("viewHeaderActions");
    actionsEl.innerHTML = "";
    actions.forEach((a) => {
      const b = document.createElement("button");
      b.className = `pill-btn sm ${a.primary ? "primary" : ""}`;
      b.textContent = a.label;
      b.addEventListener("click", a.fn);
      actionsEl.appendChild(b);
    });

    const chipsEl = document.getElementById("subChipsBar");
    chipsEl.innerHTML = "";
    chipsEl.classList.toggle("hidden", !chips.length);
    chips.forEach((c) => {
      const b = document.createElement("button");
      b.className = `pill-btn sm ${c.active ? "active-cyan" : ""}`;
      b.textContent = c.label;
      b.addEventListener("click", c.fn);
      chipsEl.appendChild(b);
    });

    const emptyBox = document.getElementById("emptyStateBox");
    const listBox = document.getElementById("trackListContainer");
    if (!tracks.length) {
      listBox.innerHTML = "";
      emptyBox.classList.remove("hidden");
      emptyBox.innerHTML =
        this.currentView === "explore" && this.onlineError
          ? `<p>${escapeHtml(this.onlineError)}</p>`
          : `<p>${
              this.currentView === "explore" && this.onlineLoading
                ? "Cargando catalogos musicales..."
                : "Sin canciones aqui aun. Explora Online o importa tus MP3."
            }</p>`;
    } else {
      emptyBox.classList.add("hidden");
      const isQueueView = this.currentView === "queue";
      this.renderTrackList(listBox, tracks, {
        onRemovePlaylist: this.currentView.startsWith("playlist:"),
        onRemoveQueue: isQueueView,
        isQueueList: isQueueView,
        showQuickPlayFirst: this.currentView === "explore" && !this.offlineMode,
      });
      if (isQueueView) this.scrollActiveRowIntoView(listBox);
    }
  }

  renderTrackList(container, tracks, opts = {}) {
    container.innerHTML = tracks
      .map((t, idx) => {
        const isActive = opts.isQueueList
          ? Boolean(this.currentTrack) &&
            (idx === this.queueIndex ||
              (t.queueUid && this.currentTrack.queueUid && t.queueUid === this.currentTrack.queueUid))
          : Boolean(this.currentTrack) &&
            (t.queueUid && this.currentTrack.queueUid
              ? t.queueUid === this.currentTrack.queueUid
              : this.currentTrack.id === t.id);
        const isPlay =
          isActive &&
          (this.usingNativeExo
            ? this.shouldPlay && !this.isBuffering && !this.isResolvingTrack
            : !this.audio.paused && !this.isBuffering && !this.isResolvingTrack);
        const isDl = this.downloadingIds.has(t.id);
        const statusClass = t.isLive ? "live" : t.hasOfflineBlob ? "offline" : "online";
        const statusTxt = t.isLive ? "En vivo" : t.hasOfflineBlob ? "● Offline" : "Online";
        const cover = this.coverObjectUrls.get(t.id) || t.coverUrl || "./assets/vyncloud_icon.png";
        return `<div class="track-row ${isActive ? "active" : ""} ${t.hasOfflineBlob ? "offline-track" : ""}" data-idx="${idx}">
          <span class="row-idx">${isActive ? (isPlay ? "❚❚" : "▶") : idx + 1}</span>
          <img class="row-cover" src="${escapeHtml(cover)}" alt="" loading="lazy" />
          <div class="row-meta">
            <div class="row-title">${escapeHtml(t.title)}</div>
            <div class="row-sub">${escapeHtml(t.artist)}${t.album ? " · " + escapeHtml(t.album) : ""}</div>
          </div>
          <span class="row-status ${statusClass}">${statusTxt}</span>
          <span class="row-dur">${t.isLive ? "VIVO" : fmtTime(t.duration)}</span>
          <div class="row-actions">
            ${
              opts.showQuickPlayFirst && idx === 0 && !t.isLive
                ? `<button class="row-icon-btn quick-play-btn" data-act="play" title="Reproducir #1">▶</button>`
                : ""
            }
            <button class="row-icon-btn ${t.isFavorite ? "fav-on" : ""}" data-act="fav" title="Favorita">${t.isFavorite ? "♥" : "♡"}</button>
            ${
              !t.isLive
                ? `<button class="row-icon-btn ${t.hasOfflineBlob ? "saved-on" : ""}" data-act="dl" title="Guardar offline">${
                    isDl ? "…" : t.hasOfflineBlob ? "✓" : "⬇"
                  }</button>
                   <button class="row-icon-btn" data-act="pl" title="Agregar a playlist">+</button>`
                : ""
            }
            ${opts.onRemoveQueue || opts.onRemovePlaylist ? `<button class="row-icon-btn" data-act="rm" title="Quitar">✕</button>` : ""}
          </div>
        </div>`;
      })
      .join("");

    container.querySelectorAll(".track-row").forEach((row) => {
      const idx = Number(row.dataset.idx);
      const track = tracks[idx];
      row.addEventListener("click", (e) => {
        const actBtn = e.target.closest("[data-act]");
        if (actBtn) {
          e.stopPropagation();
          const act = actBtn.dataset.act;
          if (act === "play") this.playFromList(track, tracks);
          else if (act === "fav") this.toggleFavorite(track);
          else if (act === "dl") this.downloadOrVerifyOffline(track);
          else if (act === "pl") this.openAddToPlaylistModal(track);
          else if (act === "rm") {
            if (opts.onRemoveQueue) {
              const rmIdx = track?.queueUid ? this.findQueueIndexByUid(track.queueUid) : idx;
              if (rmIdx >= 0) this.queue.splice(rmIdx, 1);
              if (this.currentTrack?.queueUid) {
                this.queueIndex = this.findQueueIndexByUid(this.currentTrack.queueUid);
              }
              this.renderCurrentView();
              this.updateChrome();
            } else if (this.currentView.startsWith("playlist:")) {
              const pid = Number(this.currentView.split(":")[1]);
              this.db.removeTrackFromPlaylist(pid, track.id).then(() => {
                this.renderSidebar();
                this.renderCurrentView();
              });
            }
          }
          return;
        }
        if (opts.isQueueList) {
          const qIdx = track?.queueUid ? this.findQueueIndexByUid(track.queueUid) : idx;
          if (qIdx >= 0) {
            this.playQueueIndex(qIdx, { autoPlay: true });
            return;
          }
        }
        this.playFromList(track, tracks);
      });
    });
  }

  // --- Reproduccion, Cola & Autoplay ---

  assignQueueUid(track) {
    const queueUid = track?.queueUid || `q_${Date.now()}_${++this._queueUidSeq}`;
    return { ...track, queueUid };
  }

  findQueueIndexByUid(queueUid) {
    if (!queueUid) return -1;
    return this.queue.findIndex((t) => t.queueUid === queueUid);
  }

  async playFromList(track, listTracks) {
    this.unlockAudio();
    if (this.currentTrack && this.currentTrack.id === track.id && (this.usingNativeExo || this.audio.src)) {
      await this.togglePlayPause();
      return;
    }
    this.consecutivePlayErrors = 0;
    const rawBase = listTracks?.length ? [...listTracks] : [track];
    let base = rawBase.map((t) => this.assignQueueUid({ ...t, queueUid: undefined }));
    let idx = base.findIndex((t) => t.id === track.id);
    if (idx < 0) {
      base.unshift(this.assignQueueUid({ ...track, queueUid: undefined }));
      idx = 0;
    }
    const seen = new Set(base.map((t) => t.id));
    if (this.autoplay && !this.offlineMode) {
      for (const c of this.historyTracks) {
        if (base.length >= 25) break;
        if (!c.isLive && !seen.has(c.id)) {
          seen.add(c.id);
          base.push(this.assignQueueUid({ ...c, queueUid: undefined }));
        }
      }
    }
    this.queue = base;
    await this.playQueueIndex(idx, { autoPlay: true });
    await this.switchView("now_playing");
  }

  async playList(tracks, shuffle = false) {
    const offOnly = this.offlineMode || !navigator.onLine;
    const pool = offOnly ? tracks.filter((t) => t.hasOfflineBlob) : [...tracks];
    if (!pool.length) {
      this.showToast("No hay pistas reproducibles aqui.", true);
      return;
    }
    if (shuffle) this.shuffle = true;
    const idx = shuffle ? Math.floor(Math.random() * pool.length) : 0;
    await this.playFromList(pool[idx], pool);
  }

  async advanceAfterPlaybackError() {
    this.consecutivePlayErrors += 1;
    this.isBuffering = false;
    this.isResolvingTrack = false;
    this.isPreparingTrack = false;
    const failedTitle = this.currentTrack?.title || "pista";
    const why = this.lastPlayErrorReason || this.catalog?._lastResolveError || "Sin stream";
    console.warn("[VynCloud] Error al cargar pista:", failedTitle, why);
    const maxErrors = Math.min(3, Math.max(1, this.queue.length));
    const offOnly = this.offlineMode || !navigator.onLine;
    let nextIdx = this.queueIndex + 1;
    while (nextIdx < this.queue.length && offOnly && !this.queue[nextIdx]?.hasOfflineBlob) {
      nextIdx++;
    }
    if (this.consecutivePlayErrors < maxErrors && nextIdx >= 0 && nextIdx < this.queue.length) {
      this.showToast(`No se pudo cargar '${failedTitle}' (${why}); saltando a la siguiente.`, true);
      await this.playQueueIndex(nextIdx, { autoPlay: true });
      return;
    }
    this.shouldPlay = false;
    this.desiredPlaying = false;
    this.cleanupPendingPlaybackWaiters();
    this.updateChrome();
    if (this.usingNativeExo) {
      const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
      if (media?.pause) Promise.resolve(media.pause()).catch(() => {});
    } else {
      void this.syncNativePlaybackState("paused", this.playRequestId, this.currentTrack);
    }
    this.showToast(`No se pudo cargar '${failedTitle}' (${why}). Elige otra cancion.`, true);
  }

  async playQueueIndex(idx, opts = { autoPlay: true }) {
    if (!this.queue.length || idx < 0 || idx >= this.queue.length) return;
    const autoPlay = opts?.autoPlay !== undefined ? Boolean(opts.autoPlay) : true;
    const wasPlaying = this.usingNativeExo ? this.shouldPlay : (!this.audio.paused && Boolean(this.audio.src));
    this.unlockAudio(wasPlaying);
    const playRequestId = ++this.playRequestId;
    this.cleanupPendingPlaybackWaiters();
    this.shouldPlay = autoPlay;
    this.desiredPlaying = autoPlay;
    this.nativeCurrentPosSec = 0;
    this.lastPlayErrorReason = "";
    this._recoveringReqId = 0;
    this._hasStartedPlayingReqId = 0;
    this.cancelActivePrefetch();

    let track = this.assignQueueUid(this.queue[idx]);
    this.queue[idx] = track;
    this.queueIndex = idx;
    const expectedQueueUid = track.queueUid;

    const initialCatalogDur =
      !track.isLive && Number.isFinite(Number(track.catalogDuration)) && Number(track.catalogDuration) >= 60
        ? Number(track.catalogDuration)
        : !track.isLive && !track.isPreview && Number.isFinite(Number(track.duration)) && Number(track.duration) >= 60
        ? Number(track.duration)
        : 0;
    track = {
      ...track,
      catalogDuration: initialCatalogDur,
      duration: initialCatalogDur,
    };
    this.queue[idx] = track;

    this.hasLoadedMetadataForCurrentTrack = false;
    this.isPreparingTrack = true;
    this.isBuffering = autoPlay;
    this.isResolvingTrack = false;
    this.currentTrack = track;

    // Limpiar audio anterior inmediatamente para nunca arrastrar su duracion ni disparar error atrasado
    this.audio.dataset.requestId = "";
    if (this.audio.src || this.audio.getAttribute("src")) {
      try {
        this.audio.pause();
        this.audio.removeAttribute("src");
        this.audio.load();
      } catch (_) {}
    }

    document.getElementById("posTime").textContent = "00:00";
    document.getElementById("npPosTime").textContent = "00:00";
    document.getElementById("durTime").textContent = initialCatalogDur > 0 ? fmtTime(initialCatalogDur) : "00:00";
    document.getElementById("npDurTime").textContent = initialCatalogDur > 0 ? fmtTime(initialCatalogDur) : "00:00";
    const seekRangeReset = document.getElementById("seekRange");
    const npSeekRangeReset = document.getElementById("npSeekRange");
    seekRangeReset.value = "0";
    npSeekRangeReset.value = "0";
    syncRangeFill(seekRangeReset);
    syncRangeFill(npSeekRangeReset);

    // Requisito While-In-Use Android 14-17: iniciar/promover ForegroundService de inmediato al pulsar Play
    void this.syncNativePlaybackState(autoPlay ? "buffering" : "paused", playRequestId, track);
    this.updateChrome();
    if (this.currentView === "now_playing" || this.currentView === "queue") {
      void this.renderCurrentView();
    }

    const fadeOutPromise = wasPlaying && !this.muted ? this.fadeVolume(0.03, 280) : Promise.resolve();
    const [saved, audioBlob] = await Promise.all([
      this.db.getTrack(track.id),
      this.db.getAudioBlob(track.id),
    ]);
    if (playRequestId !== this.playRequestId) return;

    // Preservar titulo, artista, caratula y duracion oficial del resultado sin arrastrar duraciones corruptas
    const mergedDur = audioBlob
      ? (Number(saved?.duration) > 0 ? Number(saved.duration) : initialCatalogDur)
      : initialCatalogDur;
    track = {
      ...(saved || {}),
      ...track,
      title: track.title || saved?.title || "Sin titulo",
      artist: track.artist || saved?.artist || "Artista",
      coverUrl: track.coverUrl || saved?.coverUrl || "",
      album: track.album || saved?.album || "",
      catalogDuration: initialCatalogDur,
      duration: mergedDur,
      isFavorite: Boolean(track.isFavorite || saved?.isFavorite),
      isOfflineSaved: Boolean(audioBlob || saved?.isOfflineSaved),
      hasOfflineBlob: Boolean(audioBlob),
      queueUid: expectedQueueUid,
    };
    const slotAfterDb = this.findQueueIndexByUid(expectedQueueUid);
    if (slotAfterDb >= 0) {
      this.queue[slotAfterDb] = track;
      this.queueIndex = slotAfterDb;
    } else {
      this.queueIndex = idx;
    }

    const offOnly = this.offlineMode || !navigator.onLine;
    if (offOnly && !audioBlob) {
      this.cancelFade();
      this.shouldPlay = false;
      this.desiredPlaying = false;
      this.isBuffering = false;
      this.isPreparingTrack = false;
      this.isResolvingTrack = false;
      this.updateChrome();
      void this.syncNativePlaybackState("paused", playRequestId, track);
      this.showToast(`'${track.title}' requiere internet.`, true);
      return;
    }

    this.autoplayPendingPlay = false;
    this.currentTrack = track;
    this.activeBlobRef = audioBlob || null;
    this.blobFallbackUsed = false;
    this.audio.dataset.trackId = String(track.id);

    if (this.activeObjectUrl) {
      URL.revokeObjectURL(this.activeObjectUrl);
      this.activeObjectUrl = null;
    }
    this.audio.removeAttribute("crossorigin");
    this.audio.preload = "auto";
    this.audio.defaultMuted = false;
    this.audio.muted = Boolean(this.muted);
    const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);

    if (audioBlob) {
      this.usingNativeExo = false;
      await fadeOutPromise;
      if (playRequestId !== this.playRequestId) return;
      this.isPreparingTrack = true;
      this.audio.dataset.requestId = String(playRequestId);
      this.audio.volume = wasPlaying && !this.muted ? 0.04 : targetVol;
      this.activeObjectUrl = URL.createObjectURL(audioBlob);
      this.audio.src = this.activeObjectUrl;
      this.audio.load();
      this.isPreparingTrack = false;
      this.blobWatchdog = setTimeout(() => {
        if (playRequestId === this.playRequestId && !this.blobFallbackUsed && this.audio.readyState < 2 && this.audio.currentTime === 0) {
          this.retryLocalBlobAsDataUrl(playRequestId);
        }
      }, 2000);
    } else {
      const cachedReady = this.catalog.getCachedFullTrack(track);
      if (cachedReady?.streamUrl) {
        track = {
          ...track,
          ...cachedReady,
          title: track.title,
          artist: track.artist,
          coverUrl: track.coverUrl || cachedReady.coverUrl,
          album: track.album || cachedReady.album,
          catalogDuration: initialCatalogDur || cachedReady.duration || 0,
          duration: Number(cachedReady.duration || initialCatalogDur || 0),
          queueUid: expectedQueueUid,
          isPreview: false,
          isFullTrack: true,
        };
        const slotCached = this.findQueueIndexByUid(expectedQueueUid);
        if (slotCached >= 0) {
          this.queue[slotCached] = track;
          this.queueIndex = slotCached;
        }
        this.currentTrack = track;
      }

      const needsResolve =
        !track.isLive &&
        (!track.streamUrl ||
          track.isPreview ||
          track.source === "itunes" ||
          track.source === "deezer" ||
          (Number(track.duration || 0) > 0 && Number(track.duration || 0) < 60));

      if (needsResolve) {
        this.isResolvingTrack = true;
        this.updateMediaSession(track, autoPlay ? "buffering" : "paused");
        this.updateChrome();
        document.getElementById("durTime").textContent = initialCatalogDur > 0 ? fmtTime(initialCatalogDur) : "…";
        document.getElementById("npDurTime").textContent = initialCatalogDur > 0 ? fmtTime(initialCatalogDur) : "Conectando…";
        let [resolved] = await Promise.all([this.catalog.resolveFullTrack(track), fadeOutPromise]);
        if (playRequestId !== this.playRequestId) return;
        // Rescate automatico con videoId alternativo SOLO si el videoId directo fallo en todos los servidores
        if ((!resolved || !resolved.streamUrl) && (track.videoId || String(track.id || "").startsWith("yt:"))) {
          resolved = await this.catalog.resolveFullTrack({
            ...track,
            _allowRescue: true,
            _excludeVideoIds: track.videoId ? [track.videoId] : [],
          });
          if (playRequestId !== this.playRequestId) return;
        }
        this.isResolvingTrack = false;
        if (!resolved || !resolved.streamUrl) {
          if (this.catalog._lastResolveError) this.lastPlayErrorReason = this.catalog._lastResolveError;
          this.cancelFade();
          await this.advanceAfterPlaybackError();
          return;
        }
        track = {
          ...track,
          ...resolved,
          title: track.title,
          artist: track.artist,
          coverUrl: normalizeCoverUrl(track.coverUrl || resolved.coverUrl || "", track.videoId),
          album: track.album || resolved.album,
          catalogDuration: initialCatalogDur || resolved.duration || 0,
          duration: Number(resolved.duration || initialCatalogDur || 0),
          queueUid: expectedQueueUid,
          isPreview: false,
          isFullTrack: true,
          _usedCachedStream: Boolean(resolved._usedCachedStream),
        };
        const slotAfterResolve = this.findQueueIndexByUid(expectedQueueUid);
        if (slotAfterResolve >= 0) {
          this.queue[slotAfterResolve] = track;
          this.queueIndex = slotAfterResolve;
        }
        this.currentTrack = track;
      } else {
        track = { ...track, _usedCachedStream: Boolean(track._usedCachedStream || cachedReady?.streamUrl) };
        this.currentTrack = track;
        await fadeOutPromise;
        if (playRequestId !== this.playRequestId) return;
      }

      if (this.shouldUseNativeExo(track, null)) {
        // Reproduccion online / file:// nativa en Media3 ExoPlayer sin proxy HTTP ni bloqueo WebView
        this.usingNativeExo = true;
        this.audio.dataset.requestId = "";
        this.isPreparingTrack = false;
        this.updateChrome();
        if (this.currentView === "now_playing" || this.currentView === "queue") await this.renderCurrentView();
        if (playRequestId !== this.playRequestId) return;
        const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
        this.syncNativeVolume(targetVol);
        try {
          await media.loadAndPlay({
            url: track.streamUrl,
            userAgent: track.streamUserAgent || "",
            title: track.title || "VynCloud",
            artist: track.artist || "Offline & Online",
            album: track.album || "VynCloud",
            artworkUrl: await this.resolveNativeArtworkUrl(track),
            duration: this.getSafeNativeDurationSec(track),
            mediaId: this.getNativeMediaId(track),
            requestId: String(playRequestId),
            isLive: Boolean(track.isLive),
            autoPlay: Boolean(autoPlay && this.shouldPlay),
          });
        } catch (exoErr) {
          this.lastPlayErrorReason = String(exoErr?.message || "Error ExoPlayer");
          await this.tryRecoverAudioPlayback(playRequestId, this.lastPlayErrorReason);
          return;
        }
        if (this.autoplay && !this.offlineMode && !track.isLive && this.queue.length - Math.max(0, this.queueIndex) <= 3) {
          this.fetchAutoplayMore(track);
        }
        return;
      }

      // Modo HTML5 <audio> para navegador Web de PC o respaldos Web
      this.usingNativeExo = false;
      this.isPreparingTrack = true;
      this.audio.dataset.requestId = String(playRequestId);
      this.audio.volume = wasPlaying && !this.muted ? 0.04 : targetVol;
      this.audio.src = track.streamUrl;
      this.audio.load();
      this.isPreparingTrack = false;
    }

    this.updateMediaSession(track, autoPlay ? "buffering" : "paused");
    this.updateChrome();
    if (this.currentView === "now_playing" || this.currentView === "queue") await this.renderCurrentView();
    if (playRequestId !== this.playRequestId) return;

    if (autoPlay && this.shouldPlay) {
      await this.armPlaybackStart(playRequestId, targetVol, wasPlaying);
    }

    if (this.autoplay && !this.offlineMode && !track.isLive && this.queue.length - Math.max(0, this.queueIndex) <= 3) {
      this.fetchAutoplayMore(track);
    }
  }

  async preResolveNextInQueue(currentQueueUid, expectedRequestId, signal = null) {
    if (this.offlineMode || !navigator.onLine || !this.queue.length || this.repeatMode === "one") return;
    if (signal?.aborted || expectedRequestId !== this.playRequestId) return;
    const curIdx = this.findQueueIndexByUid(currentQueueUid);
    if (curIdx < 0) return;
    let nextIdx = curIdx + 1;
    if (nextIdx >= this.queue.length) {
      if (this.repeatMode === "all" && this.queue.length > 1) nextIdx = 0;
      else return;
    }
    const nextTrack = this.queue[nextIdx];
    if (!nextTrack || nextTrack.isLive || nextTrack.hasOfflineBlob || nextTrack.source === "local") return;
    if (nextTrack.streamUrl && !nextTrack.isPreview && Number(nextTrack.duration || 0) >= 60) return;
    const nextUid = nextTrack.queueUid;

    try {
      if (await this.db.hasAudioBlob(nextTrack.id)) return;
      if (signal?.aborted || expectedRequestId !== this.playRequestId || this.offlineMode || !navigator.onLine) return;
      const resolved = await this.catalog.preResolveTrack(nextTrack, { signal });
      if (signal?.aborted || expectedRequestId !== this.playRequestId) return;
      const targetIdx = this.findQueueIndexByUid(nextUid);
      if (resolved?.streamUrl && targetIdx >= 0) {
        const cur = this.queue[targetIdx];
        this.queue[targetIdx] = {
          ...cur,
          ...resolved,
          title: cur.title,
          artist: cur.artist,
          coverUrl: normalizeCoverUrl(cur.coverUrl || resolved.coverUrl || "", cur.videoId),
          album: cur.album || resolved.album,
          catalogDuration: cur.catalogDuration || cur.duration || resolved.duration || 0,
          queueUid: nextUid,
          isPreview: false,
          isFullTrack: true,
        };
      }
    } catch (_) {}
  }

  async prefetchOfflineSilent(track) {
    if (this.downloadingIds.has(track.id) || (await this.db.hasAudioBlob(track.id))) return;
    try {
      const { blob, mimeType } = await downloadBlobWithFallback(track.streamUrl, 25000);
      if (blob.size > 8000 && blob.size < 25 * 1024 * 1024) {
        await this.db.saveOfflineAudio(track, blob, mimeType);
        await this.renderSidebar();
        this.updateChrome();
      }
    } catch (_) {}
  }

  async fetchAutoplayMore(seedTrack) {
    if (this.autoplayFetching || !this.autoplay || this.offlineMode || !navigator.onLine || seedTrack.isLive) return;
    this.autoplayFetching = true;
    try {
      const recs = await this.catalog.getAutoplayTracks(seedTrack, 8);
      const seen = new Set(this.queue.map((t) => t.id));
      let added = 0;
      const firstNew = this.queue.length;
      for (const r of recs) {
        if (!seen.has(r.id) && this.queue.length < 40) {
          seen.add(r.id);
          this.queue.push(this.assignQueueUid({ ...r, queueUid: undefined }));
          added++;
        }
      }
      if (added > 0 && this.autoplayPendingPlay) {
        this.autoplayPendingPlay = false;
        await this.playQueueIndex(firstNew, { autoPlay: true });
      } else if (this.autoplayPendingPlay) {
        this.autoplayPendingPlay = false;
        if (this.repeatMode === "all" && this.queue.length) {
          await this.playQueueIndex(0, { autoPlay: true });
        } else {
          this.shouldPlay = false;
          this.desiredPlaying = false;
          this.isBuffering = false;
          this.updateChrome();
          void this.syncNativePlaybackState("paused", this.playRequestId, this.currentTrack);
        }
      }
      if (this.currentView === "now_playing" || this.currentView === "queue") {
        await this.renderCurrentView();
      }
      this.updateChrome();
      if (this.currentTrack?.queueUid) {
        this.preResolveNextInQueue(this.currentTrack.queueUid, this.playRequestId);
      }
    } finally {
      this.autoplayFetching = false;
    }
  }

  async togglePlayPause() {
    this.cancelFade();
    this.unlockAudio();
    if (!this.currentTrack) {
      const favs = await this.db.listTracks({ favoritesOnly: true });
      const off = favs.length ? favs : await this.db.listTracks({ offlineOnly: true });
      if (off.length) await this.playList(off);
      else await this.switchView("explore");
      return;
    }
    if (this.usingNativeExo) {
      const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
      const activeNow = Boolean(this.shouldPlay || this.isBuffering || this.isResolvingTrack);
      if (activeNow) {
        this.shouldPlay = false;
        this.desiredPlaying = false;
        this.isBuffering = false;
        this.isResolvingTrack = false;
        this.updateChrome();
        if (media?.pause) Promise.resolve(media.pause()).catch(() => {});
      } else {
        this.shouldPlay = true;
        this.desiredPlaying = true;
        this.isBuffering = true;
        this.updateChrome();
        if (media?.play) Promise.resolve(media.play()).catch(() => {});
      }
      return;
    }

    const isActivelyLoading = this.shouldPlay && (this.isResolvingTrack || this.isBuffering);
    if (this.audio.paused && !isActivelyLoading) {
      this.shouldPlay = true;
      this.desiredPlaying = true;
      const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
      await this.armPlaybackStart(this.playRequestId, targetVol, false);
    } else {
      this.shouldPlay = false;
      this.desiredPlaying = false;
      this.isBuffering = false;
      this.isResolvingTrack = false;
      this.cleanupPendingPlaybackWaiters();
      if (!this.audio.paused) this.audio.pause();
      void this.syncNativePlaybackState("paused", this.playRequestId);
    }
    this.updateChrome();
  }

  async playPrevious() {
    this.unlockAudio();
    const curSec = this.usingNativeExo ? Number(this.nativeCurrentPosSec || 0) : Number(this.audio.currentTime || 0);
    if (this.currentTrack && !this.currentTrack.isLive && curSec > 3) {
      if (this.usingNativeExo) {
        this.nativeCurrentPosSec = 0;
        const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
        if (media?.seekTo) Promise.resolve(media.seekTo({ ms: 0 })).catch(() => {});
        if (!this.shouldPlay) {
          this.shouldPlay = true;
          this.desiredPlaying = true;
          if (media?.play) Promise.resolve(media.play()).catch(() => {});
        }
      } else {
        this.audio.currentTime = 0;
        if (this.audio.paused) {
          this.shouldPlay = true;
          this.desiredPlaying = true;
          const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
          await this.armPlaybackStart(this.playRequestId, targetVol, false);
        }
        this.syncNativePosition(true);
      }
      return;
    }
    if (!this.queue.length) return;
    this.consecutivePlayErrors = 0;
    let prev = this.queueIndex - 1;
    if (prev < 0) prev = this.repeatMode === "all" ? this.queue.length - 1 : 0;
    await this.playQueueIndex(prev, { autoPlay: true });
  }

  async playNext(autoAdvance = false) {
    if (!autoAdvance) {
      this.unlockAudio();
      this.consecutivePlayErrors = 0;
    }
    if (!this.queue.length) return;
    if (autoAdvance && this.repeatMode === "one") {
      await this.playQueueIndex(this.queueIndex, { autoPlay: true });
      return;
    }
    const offOnly = this.offlineMode || !navigator.onLine;
    let candidates = this.queue.map((_, i) => i);
    if (offOnly) candidates = candidates.filter((i) => this.queue[i].hasOfflineBlob);
    if (!candidates.length) {
      if (offOnly && autoAdvance && (await this.fallbackOfflineLibrary())) return;
      this.shouldPlay = false;
      this.desiredPlaying = false;
      this.cleanupPendingPlaybackWaiters();
      if (this.usingNativeExo) {
        Promise.resolve(globalThis.Capacitor?.Plugins?.NyxoMedia?.pause?.()).catch(() => {});
      }
      this.audio.pause();
      this.updateChrome();
      return;
    }
    if (this.shuffle && candidates.length > 1) {
      const others = candidates.filter((i) => i !== this.queueIndex);
      await this.playQueueIndex(others[Math.floor(Math.random() * others.length)], { autoPlay: true });
      return;
    }

    let nextIdx = this.queueIndex + 1;
    while (nextIdx < this.queue.length && offOnly && !this.queue[nextIdx].hasOfflineBlob) nextIdx++;

    if (nextIdx >= this.queue.length) {
      if (this.repeatMode === "all" || !autoAdvance) {
        nextIdx = candidates[0];
      } else if (this.autoplay && !offOnly) {
        const seed = this.currentTrack || this.queue[this.queue.length - 1];
        const existing = new Set(this.queue.map((t) => t.id));
        const extra = this.historyTracks.filter((t) => !t.isLive && !existing.has(t.id)).slice(0, 8);
        if (extra.length) {
          nextIdx = this.queue.length;
          this.queue.push(...extra.map((t) => this.assignQueueUid({ ...t, queueUid: undefined })));
        } else {
          this.autoplayPendingPlay = true;
          this.showToast("Autoplay · Buscando siguiente cancion...");
          await this.fetchAutoplayMore(seed);
          return;
        }
      } else if (this.autoplay && offOnly) {
        nextIdx = candidates[0];
      } else {
        this.shouldPlay = false;
        this.desiredPlaying = false;
        this.cleanupPendingPlaybackWaiters();
        if (this.usingNativeExo) {
          Promise.resolve(globalThis.Capacitor?.Plugins?.NyxoMedia?.pause?.()).catch(() => {});
        }
        this.audio.pause();
        this.updateChrome();
        return;
      }
    }
    await this.playQueueIndex(nextIdx, { autoPlay: true });
  }

  async fallbackOfflineLibrary() {
    const list = (await this.db.listTracks({ favoritesOnly: true })).filter((t) => t.hasOfflineBlob);
    const off = list.length ? list : await this.db.listTracks({ offlineOnly: true });
    if (!off.length) return false;
    this.queue = off.map((t) => this.assignQueueUid({ ...t, queueUid: undefined }));
    await this.playQueueIndex(0, { autoPlay: true });
    this.showToast("Sin internet · Reproduciendo musica offline de IndexedDB.");
    return true;
  }

  // --- Favoritas, Descarga IndexedDB e Importacion ---

  async toggleFavorite(track) {
    const nextFav = !track.isFavorite;
    await this.db.upsertTrack(track);
    await this.db.setFavorite(track.id, nextFav);
    track.isFavorite = nextFav;
    if (this.currentTrack && this.currentTrack.id === track.id) this.currentTrack.isFavorite = nextFav;
    if (nextFav && !track.isLive && !track.hasOfflineBlob && !this.offlineMode) {
      this.downloadOrVerifyOffline(track);
    }
    await this.renderSidebar();
    await this.renderCurrentView();
    this.updateChrome();
  }

  async toggleCurrentFav() {
    if (this.currentTrack) await this.toggleFavorite(this.currentTrack);
  }

  async downloadOrVerifyOffline(track) {
    if (track.isLive) return;
    if (await this.db.hasAudioBlob(track.id)) {
      this.showToast(`'${track.title}' ya esta guardada en IndexedDB.`);
      return;
    }
    if (this.offlineMode || !navigator.onLine) {
      this.showToast("Desactiva el modo offline para descargar.", true);
      return;
    }
    this.downloadingIds.add(track.id);
    await this.renderCurrentView();
    this.showToast(`Descargando '${track.title}' a IndexedDB...`);
    try {
      const needsResolve =
        !track.streamUrl ||
        track.isPreview ||
        track.source === "itunes" ||
        track.source === "deezer" ||
        (Number(track.duration || 0) > 0 && Number(track.duration || 0) < 60);
      if (needsResolve) {
        const resolved = await this.catalog.resolveFullTrack(track);
        if (!resolved?.streamUrl) throw new Error("Sin pista completa");
        track = {
          ...track,
          ...resolved,
          title: track.title,
          artist: track.artist,
          coverUrl: normalizeCoverUrl(track.coverUrl || resolved.coverUrl || "", track.videoId),
          album: track.album || resolved.album,
        };
      }
      const { blob, mimeType } = await downloadBlobWithFallback(track.streamUrl, 45000);
      let covBlob = null;
      if (track.coverUrl) {
        try {
          covBlob = (await downloadBlobWithFallback(track.coverUrl, 12000)).blob;
        } catch (_) {}
      }
      await this.db.saveOfflineAudio(track, blob, mimeType, covBlob);
      track.hasOfflineBlob = true;
      track.isOfflineSaved = true;
      if (this.currentTrack && this.currentTrack.id === track.id) this.currentTrack.hasOfflineBlob = true;
      this.showToast(`'${track.title}' guardada para escuchar sin internet.`);
    } catch (_) {
      this.showToast(`No se pudo descargar '${track.title}'.`, true);
    } finally {
      this.downloadingIds.delete(track.id);
      await this.renderSidebar();
      await this.renderCurrentView();
      this.updateChrome();
    }
  }

  async importLocalFiles(fileList) {
    if (!fileList || !fileList.length) return;
    let imported = 0;
    let skipped = 0;
    for (const file of fileList) {
      try {
        const cleanName = file.name.replace(/\.[^.]+$/, "");
        let title = cleanName;
        let artist = "Archivo local";
        if (cleanName.includes(" - ")) {
          const [a, ...rest] = cleanName.split(" - ");
          artist = a.trim() || artist;
          title = rest.join(" - ").trim() || title;
        }
        const safeMime = inferAudioMime(file.name, file.type);
        const rawBuf = await file.arrayBuffer();
        const detachedBlob = new Blob([rawBuf], { type: safeMime });
        if (!detachedBlob.size) {
          skipped++;
          continue;
        }
        const id = `local:${file.name}:${detachedBlob.size}`;
        const tr = {
          id,
          title,
          artist,
          album: "Importada en celular",
          genre: "Local",
          duration: 0,
          source: "local",
          isFavorite: false,
          isOfflineSaved: true,
          isLive: false,
        };
        await this.db.saveOfflineAudio(tr, detachedBlob, safeMime);
        imported++;
      } catch (_) {
        skipped++;
      }
    }
    document.getElementById("fileImportInput").value = "";
    if (imported > 0) {
      this.showToast(`${imported} cancion(es) guardadas en IndexedDB.`);
    } else {
      this.showToast("No se pudo leer el archivo seleccionado.", true);
    }
    await this.renderSidebar();
    await this.switchView("library");
  }

  // --- Ajustes y Modales ---

  toggleOfflineMode() {
    this.offlineMode = !this.offlineMode;
    this.db.setSetting("offlineMode", this.offlineMode ? "1" : "0");
    this.showToast(this.offlineMode ? "Modo sin internet activado." : "Conectado al catalogo online.");
    this.renderCurrentView();
    this.updateChrome();
  }

  onWifiClick() {
    if (this.offlineMode) {
      this.offlineMode = false;
      this.db.setSetting("offlineMode", "0");
    }
    this.switchView("explore");
    this.loadOnlineCatalog(this.getSearchQuery());
  }

  async toggleAutoplay() {
    this.autoplay = !this.autoplay;
    this.db.setSetting("autoplay", this.autoplay ? "1" : "0");
    if (this.autoplay && this.currentTrack && !this.currentTrack.isLive && !this.offlineMode) {
      if (!this.queue.length) {
        this.queue = [this.currentTrack];
        this.queueIndex = 0;
      }
      this.fetchAutoplayMore(this.currentTrack);
      this.showToast("Autoplay activado · Agregando canciones relacionadas.");
    } else {
      this.showToast(this.autoplay ? "Autoplay activado." : "Autoplay desactivado.");
    }
    this.updateChrome();
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    this.db.setSetting("shuffle", this.shuffle ? "1" : "0");
    this.updateChrome();
  }

  cycleRepeat() {
    const order = ["off", "all", "one"];
    this.repeatMode = order[(order.indexOf(this.repeatMode) + 1) % order.length];
    this.db.setSetting("repeatMode", this.repeatMode);
    this.updateChrome();
  }

  openCreatePlaylistModal() {
    this.openModal("Nueva Playlist", `<input id="newPlInput" class="modal-input" placeholder="Nombre de la playlist" /><button id="btnConfirmPl" class="pill-btn primary full">Crear Playlist</button>`);
    document.getElementById("btnConfirmPl").addEventListener("click", async () => {
      const val = document.getElementById("newPlInput").value.trim();
      if (!val) return;
      const pl = await this.db.createPlaylist(val);
      this.closeModal();
      await this.renderSidebar();
      this.switchView(`playlist:${pl.id}`);
    });
  }

  async openAddToPlaylistModal(track) {
    const pls = await this.db.listPlaylists();
    const listHtml = pls
      .map((p) => `<button class="pill-btn full" data-addpl="${p.id}">+ ${escapeHtml(p.name)} (${p.trackCount})</button>`)
      .join("");
    this.openModal(
      `Agregar: ${track.title}`,
      `${listHtml || '<div style="font-size:13px;color:var(--text-secondary)">Sin playlists aun</div>'}
       <input id="quickPlInput" class="modal-input" placeholder="O crea nueva playlist..." />
       <button id="btnQuickPlAdd" class="pill-btn primary full">Crear y agregar</button>`
    );
    document.querySelectorAll("[data-addpl]").forEach((b) =>
      b.addEventListener("click", async () => {
        await this.db.addTrackToPlaylist(Number(b.dataset.addpl), track);
        this.closeModal();
        await this.renderSidebar();
        this.showToast(`'${track.title}' agregada.`);
      })
    );
    document.getElementById("btnQuickPlAdd").addEventListener("click", async () => {
      const val = document.getElementById("quickPlInput").value.trim();
      if (!val) return;
      const pl = await this.db.createPlaylist(val);
      await this.db.addTrackToPlaylist(pl.id, track);
      this.closeModal();
      await this.renderSidebar();
      this.showToast(`Agregada a '${pl.name}'.`);
    });
  }

  openMobileMoreMenu() {
    this.updateMobileDockIndicator(this.currentView, 4);
    this.openModal(
      "Biblioteca y Playlists",
      `<button class="pill-btn full" id="mBtnRecent">◔ Recientes</button>
       <button class="pill-btn full" id="mBtnQueue">≡ Cola actual (${this.queue.length})</button>
       <button class="pill-btn full" id="mBtnImport">+ Importar MP3 / Audio</button>
       <button class="pill-btn primary full" id="mBtnNewPl">+ Nueva Playlist</button>`
    );
    document.getElementById("mBtnRecent").onclick = () => (this.closeModal(), this.switchView("recent"));
    document.getElementById("mBtnQueue").onclick = () => (this.closeModal(), this.switchView("queue"));
    document.getElementById("mBtnImport").onclick = () => (this.closeModal(), document.getElementById("fileImportInput").click());
    document.getElementById("mBtnNewPl").onclick = () => this.openCreatePlaylistModal();
  }

  openModal(title, html) {
    if (this._modalCloseTimer) {
      clearTimeout(this._modalCloseTimer);
      this._modalCloseTimer = null;
    }
    const overlay = document.getElementById("modalOverlay");
    document.getElementById("modalTitle").textContent = title;
    document.getElementById("modalBody").innerHTML = html;
    overlay.classList.remove("hidden");
    requestAnimationFrame(() => overlay.classList.add("is-modal-open"));
  }

  closeModal() {
    const overlay = document.getElementById("modalOverlay");
    overlay.classList.remove("is-modal-open");
    this.updateMobileDockIndicator(this.currentView);
    if (this._modalCloseTimer) clearTimeout(this._modalCloseTimer);
    this._modalCloseTimer = setTimeout(() => {
      if (!overlay.classList.contains("is-modal-open")) {
        overlay.classList.add("hidden");
      }
      this._modalCloseTimer = null;
    }, 200);
  }

  showToast(msg, isErr = false) {
    const el = document.getElementById("toastBanner");
    el.textContent = msg;
    el.style.color = isErr ? "var(--danger-red)" : "var(--nyxo-cyan)";
    el.classList.remove("hidden");
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
  }

  ensureNotificationPermission() {
    if (this.notifRequested) return;
    const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
    if (!media || !globalThis.Capacitor?.isNativePlatform?.()) return;
    this.notifRequested = true;
    try {
      Promise.resolve(media.requestNotificationPermission()).catch(() => {});
    } catch (_) {}
  }

  bindNativeMediaControls() {
    try {
      const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
      if (!media || !globalThis.Capacitor?.isNativePlatform?.()) return;
      const addListener =
        typeof media.addListener === "function"
          ? media.addListener.bind(media)
          : (evt, cb) => globalThis.Capacitor?.addListener?.("NyxoMedia", evt, cb);
      if (!addListener) return;

      addListener("playerEvent", async (ev) => {
        try {
          const reqId = Number(ev?.requestId || 0);
          if (!this.usingNativeExo || !reqId || reqId !== this.playRequestId) return;
          const type = ev?.type;
          if (type === "buffering") {
            this.isBuffering = true;
            this.isResolvingTrack = false;
            this.updateChrome();
          } else if (type === "playing") {
            this._hasStartedPlayingReqId = reqId;
            this.consecutivePlayErrors = 0;
            this.isBuffering = false;
            this.isResolvingTrack = false;
            this.isPreparingTrack = false;
            this.shouldPlay = true;
            this.desiredPlaying = true;
            const evDur = Number(ev?.duration || 0);
            if (Number.isFinite(evDur) && evDur > 0 && evDur <= 43200 && this.currentTrack && !this.currentTrack.isLive) {
              this.hasLoadedMetadataForCurrentTrack = true;
              this.currentTrack.duration = evDur;
              const qSlot = this.findQueueIndexByUid(this.currentTrack.queueUid);
              if (qSlot >= 0) this.queue[qSlot].duration = evDur;
              this.syncTrackDurationUi(evDur);
            }
            const t = this.currentTrack;
            if (t) {
              this.rememberTracks([t]);
              this.db.upsertTrack(t).then(() => this.db.recordPlay(t.id)).catch(() => {});
            }
            this.updateChrome();
            if (this.currentView === "now_playing" || this.currentView === "queue") void this.renderCurrentView();
            this.startSpectrum();
            if (t && !t.isLive && !this.offlineMode && navigator.onLine && !this.prefetchTimer) {
              this.prefetchTimer = setTimeout(async () => {
                if (reqId !== this.playRequestId || !this.shouldPlay || this.currentTrack?.id !== t.id) return;
                const ctrl = new AbortController();
                this.prefetchAbortCtrl = ctrl;
                try {
                  await this.preResolveNextInQueue(t.queueUid, reqId, ctrl.signal);
                  if (!ctrl.signal.aborted && !t.hasOfflineBlob && t.streamUrl && reqId === this.playRequestId && this.shouldPlay && this.currentTrack?.id === t.id) {
                    this.prefetchOfflineSilent(t);
                  }
                } catch (_) {}
              }, 3000);
            }
          } else if (type === "paused") {
            this.shouldPlay = false;
            this.desiredPlaying = false;
            this.isBuffering = false;
            this.isResolvingTrack = false;
            this.stopSpectrum();
            this.updateChrome();
          } else if (type === "timeupdate") {
            if (!this.isSeeking && this.currentTrack && !this.currentTrack.isLive) {
              const cur = Number.isFinite(Number(ev?.position)) ? Number(ev.position) : 0;
              const evDur = Number.isFinite(Number(ev?.duration)) && Number(ev.duration) > 0 ? Number(ev.duration) : 0;
              this.nativeCurrentPosSec = cur;
              if (evDur > 0 && evDur <= 43200) {
                this.hasLoadedMetadataForCurrentTrack = true;
                this.currentTrack.duration = evDur;
              }
              const dur = evDur || Number(this.currentTrack.catalogDuration || this.currentTrack.duration || 0);
              this.syncTimeUi(cur, dur);
            }
          } else if (type === "ended") {
            this.stopSpectrum();
            this.shouldPlay = true;
            this.desiredPlaying = true;
            this.playNext(true);
          } else if (type === "error") {
            this.stopSpectrum();
            const reasonStr = String(ev?.reason || (ev?.statusCode ? `Error ${ev.statusCode}` : "Error ExoPlayer"));
            this.lastPlayErrorReason = reasonStr;
            console.warn("[VynCloud] ExoPlayer error:", reasonStr);
            await this.tryRecoverAudioPlayback(reqId, reasonStr);
          }
        } catch (_) {}
      });

      addListener("mediaAction", async (ev) => {
        try {
          const action = ev?.action;
          if (!action) return;
          if (action === "play") {
            this.cancelFade();
            this.unlockAudio();
            this.shouldPlay = true;
            this.desiredPlaying = true;
            if (this.usingNativeExo) {
              this.isBuffering = true;
              this.updateChrome();
              Promise.resolve(media.play?.()).catch(() => {});
            } else if (this.currentTrack && this.audio.paused) {
              const targetVol = this.muted ? 0 : Math.max(0.05, Number(this.volume) || 0.85);
              await this.armPlaybackStart(this.playRequestId, targetVol, false);
            } else if (!this.currentTrack) {
              await this.togglePlayPause();
            }
          } else if (action === "pause") {
            this.cancelFade();
            this.shouldPlay = false;
            this.desiredPlaying = false;
            this.isBuffering = false;
            this.isResolvingTrack = false;
            this.cleanupPendingPlaybackWaiters();
            if (this.usingNativeExo) {
              Promise.resolve(media.pause?.()).catch(() => {});
            } else {
              if (!this.audio.paused) this.audio.pause();
              void this.syncNativePlaybackState("paused", this.playRequestId);
            }
            this.updateChrome();
          } else if (action === "next") {
            this.shouldPlay = true;
            this.desiredPlaying = true;
            await this.playNext(false);
          } else if (action === "previous") {
            this.shouldPlay = true;
            this.desiredPlaying = true;
            await this.playPrevious();
          } else if (action === "seek" && Number.isFinite(Number(ev.position))) {
            if (this.currentTrack && !this.currentTrack.isLive && Number.isFinite(this.audio.duration)) {
              this.audio.currentTime = Math.max(0, Math.min(this.audio.duration, Number(ev.position)));
              this.syncNativePosition(true);
            }
          }
        } catch (_) {}
      });
    } catch (_) {}
  }

  async resolveNativeArtworkUrl(track) {
    if (!track) return "";
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    if (track.coverUrl && !String(track.coverUrl).startsWith("blob:") && !String(track.coverUrl).startsWith("./")) {
      return normalizeCoverUrl(track.coverUrl, vid);
    }
    if (this.coverDataUrls.has(track.id)) {
      return this.coverDataUrls.get(track.id);
    }
    if (track.hasOfflineBlob) {
      try {
        const covBlob = await this.db.getCoverBlob(track.id);
        if (covBlob && covBlob.size > 0 && covBlob.size <= 512 * 1024) {
          const dUrl = await blobToDataUrl(covBlob);
          if (this.coverDataUrls.size > 20) this.coverDataUrls.clear();
          this.coverDataUrls.set(track.id, dUrl);
          return dUrl;
        }
      } catch (_) {}
    }
    if (vid) {
      return normalizeCoverUrl("", vid);
    }
    return "";
  }

  getNativeMediaId(track) {
    if (!track) return "none";
    const base = String(track.queueUid || track.id || "none");
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    return vid && !base.includes(`yt:${vid}`) ? `${base}|yt:${vid}` : base;
  }

  getSafeNativeDurationSec(track) {
    if (!track || track.isLive) return 0;
    if (
      this.hasLoadedMetadataForCurrentTrack &&
      track === this.currentTrack &&
      Number.isFinite(this.audio.duration) &&
      this.audio.duration > 0 &&
      this.audio.duration <= 43200
    ) {
      return this.audio.duration;
    }
    const cand = Number(track.catalogDuration || track.duration || 0);
    return Number.isFinite(cand) && cand > 0 && cand <= 43200 ? cand : 0;
  }

  async syncNativePlaybackState(forceState = null, expectedRequestId = this.playRequestId, overrideTrack = null) {
    try {
      const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
      if (!media || !globalThis.Capacitor?.isNativePlatform?.()) return;
      if (expectedRequestId !== this.playRequestId) return;
      const t = overrideTrack || this.currentTrack;
      let playbackState;
      if (!t) {
        playbackState = "stopped";
      } else if (forceState === "buffering" || forceState === "playing" || forceState === "paused" || forceState === "stopped") {
        playbackState = forceState;
      } else if (forceState === true) {
        playbackState = this.isBuffering || this.isResolvingTrack || this.audio.readyState < 3 ? "buffering" : "playing";
      } else if (forceState === false) {
        playbackState = "paused";
      } else if (
        this.isBuffering ||
        this.isResolvingTrack ||
        (this.shouldPlay && (this.isPreparingTrack || this._awaitingCanPlayReqId === expectedRequestId || this.audio.readyState < 3))
      ) {
        playbackState = "buffering";
      } else {
        playbackState = !this.audio.paused || this.shouldPlay ? "playing" : "paused";
      }
      const isPlaying = playbackState === "playing";
      const dur = this.getSafeNativeDurationSec(t);
      const pos =
        !this.hasLoadedMetadataForCurrentTrack || this.isPreparingTrack || playbackState === "stopped"
          ? 0
          : Number.isFinite(this.audio.currentTime) && this.audio.currentTime >= 0
          ? this.audio.currentTime
          : 0;
      const artUrl = await this.resolveNativeArtworkUrl(t);
      if (expectedRequestId !== this.playRequestId) return;
      const mediaId = this.getNativeMediaId(t);
      const titleStr = t?.title || "VynCloud";
      const artistStr = t?.artist || "Offline & Online";
      const stateKey = `${mediaId}|${playbackState}|${Math.round(dur)}|${titleStr}|${artistStr}|${artUrl}`;
      if (stateKey === this._lastNativeStateKey && !isPlaying && playbackState !== "buffering") return;
      this._lastNativeStateKey = stateKey;
      this._lastNativePosSync = Date.now();
      Promise.resolve(
        media.updatePlaybackState({
          mediaId,
          title: titleStr,
          artist: artistStr,
          album: t?.album || "VynCloud",
          artworkUrl: artUrl,
          duration: dur,
          position: pos,
          isPlaying,
          playbackState,
          isLive: Boolean(t?.isLive),
          hasTrack: Boolean(t),
        })
      ).catch(() => {});
    } catch (_) {}
  }

  syncNativePosition(force = false) {
    try {
      const media = globalThis.Capacitor?.Plugins?.NyxoMedia;
      if (!media || !globalThis.Capacitor?.isNativePlatform?.() || !this.currentTrack) return;
      if ((this.isBuffering || this.isPreparingTrack || !this.hasLoadedMetadataForCurrentTrack) && !force) return;
      const now = Date.now();
      if (!force && now - this._lastNativePosSync < 4000) return;
      this._lastNativePosSync = now;
      const dur = this.getSafeNativeDurationSec(this.currentTrack);
      const pos =
        this.hasLoadedMetadataForCurrentTrack && Number.isFinite(this.audio.currentTime) && this.audio.currentTime >= 0
          ? this.audio.currentTime
          : 0;
      const playbackState = this.isBuffering || this.isResolvingTrack ? "buffering" : !this.audio.paused ? "playing" : "paused";
      Promise.resolve(
        media.updatePosition({
          mediaId: this.getNativeMediaId(this.currentTrack),
          position: pos,
          duration: dur,
          isPlaying: playbackState === "playing",
          playbackState,
        })
      ).catch(() => {});
    } catch (_) {}
  }

  updateMediaSession(track, forceState = null) {
    const hasNative = Boolean(
      globalThis.Capacitor?.Plugins?.NyxoMedia && globalThis.Capacitor?.isNativePlatform?.()
    );
    if (hasNative) {
      void this.syncNativePlaybackState(forceState, this.playRequestId, track);
      return;
    }
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || "VynCloud",
        artwork: track.coverUrl ? [{ src: track.coverUrl, sizes: "512x512", type: "image/jpeg" }] : [],
      });
      navigator.mediaSession.setActionHandler("play", () => this.togglePlayPause());
      navigator.mediaSession.setActionHandler("pause", () => this.togglePlayPause());
      navigator.mediaSession.setActionHandler("previoustrack", () => this.playPrevious());
      navigator.mediaSession.setActionHandler("nexttrack", () => this.playNext(false));
    } catch (_) {}
  }

  updateChrome() {
    const t = this.currentTrack;
    const isLoadingPlay =
      Boolean(t) &&
      (this.isResolvingTrack ||
        this.isBuffering ||
        (!this.usingNativeExo && this.shouldPlay && (this.isPreparingTrack || this.audio.paused || this.audio.readyState < 3)));
    const isPlaying = Boolean(t) && !isLoadingPlay && (this.usingNativeExo ? this.shouldPlay : !this.audio.paused);
    const playGlyph = isPlaying ? "❚❚" : "▶";
    const btnMain = document.getElementById("btnPlayPause");
    const btnNp = document.getElementById("btnNpPlay");
    btnMain.textContent = playGlyph;
    btnNp.textContent = playGlyph;
    btnMain.classList.toggle("is-loading", isLoadingPlay);
    btnNp.classList.toggle("is-loading", isLoadingPlay);

    document.getElementById("btnOfflineLock").classList.toggle("active", this.offlineMode);
    document.getElementById("offlineDot").classList.toggle("hidden", !this.offlineMode);
    document.getElementById("offlineDot").className = `dot ${this.offlineMode ? "dot-live" : "hidden"}`;

    const wifiDot = document.getElementById("wifiDot");
    wifiDot.className = `dot ${this.offlineMode || !navigator.onLine ? "dot-live" : "dot-online"}`;
    document.getElementById("btnWifiExplore").classList.toggle("active", !this.offlineMode && this.currentView === "explore");
    document.getElementById("btnTopQueue").classList.toggle("active", this.currentView === "queue");

    document.getElementById("btnShuffle").classList.toggle("active", this.shuffle);
    document.getElementById("btnNpShuffle").classList.toggle("active", this.shuffle);
    document.getElementById("btnRepeat").classList.toggle("active", this.repeatMode !== "off");
    document.getElementById("btnNpRepeat").classList.toggle("active", this.repeatMode !== "off");
    document.getElementById("btnMute").textContent = this.muted || this.volume === 0 ? "🔇" : "🔊";

    const autoBtn = document.getElementById("btnAutoplayToggle");
    autoBtn.textContent = this.autoplay ? "Autoplay: ON" : "Autoplay: OFF";
    autoBtn.classList.toggle("active-cyan", this.autoplay);
    document.getElementById("btnClearQueue").classList.toggle("hidden", this.queue.length === 0);
    document.getElementById("npQueueCount").textContent = this.queue.length
      ? `A continuacion · Pista ${Math.max(1, this.queueIndex + 1)} de ${this.queue.length}`
      : "A continuacion · 0 canciones";

    if (t) {
      const vid = t.videoId || (String(t.id || "").startsWith("yt:") ? t.id.slice(3) : "");
      const cov = (t.coverUrl || vid ? normalizeCoverUrl(t.coverUrl, vid) : "") || "./assets/vyncloud_icon.png";
      const miniCovEl = document.getElementById("miniCoverImg");
      const heroCovEl = document.getElementById("heroCoverImg");
      if (miniCovEl.dataset.lastCov !== cov) {
        miniCovEl.dataset.lastCov = cov;
        heroCovEl.dataset.lastCov = cov;
        miniCovEl.classList.add("cover-swap");
        heroCovEl.classList.add("cover-swap");
        miniCovEl.src = cov;
        heroCovEl.src = cov;
        requestAnimationFrame(() => {
          miniCovEl.classList.remove("cover-swap");
          heroCovEl.classList.remove("cover-swap");
        });
      }
      document.getElementById("miniTitle").textContent = t.title;
      document.getElementById("miniArtist").textContent = t.artist;
      document.getElementById("heroTitle").textContent = t.title;
      document.getElementById("heroArtist").textContent = t.artist;

      const modeText = this.isResolvingTrack
        ? "● CARGANDO AUDIO..."
        : this.isBuffering
        ? "● CARGANDO AUDIO..."
        : t.isLive
        ? "● RADIO EN VIVO"
        : t.hasOfflineBlob
        ? "● LISTA SIN INTERNET"
        : "● STREAMING ONLINE";
      const modeColor = isLoadingPlay
        ? "var(--nyxo-lavender)"
        : t.isLive
        ? "var(--live-amber)"
        : t.hasOfflineBlob
        ? "var(--offline-green)"
        : "var(--nyxo-cyan)";
      document.getElementById("miniMode").textContent = modeText;
      document.getElementById("miniMode").style.color = modeColor;
      document.getElementById("heroBadge").textContent = modeText;
      document.getElementById("heroBadge").style.color = modeColor;

      const favEl = document.getElementById("btnMiniFav");
      favEl.textContent = t.isFavorite ? "♥" : "♡";
      favEl.classList.toggle("fav-on", t.isFavorite);
      document.getElementById("btnHeroFav").textContent = t.isFavorite ? "♥ Favorita" : "♡ Favorita";
      document.getElementById("btnHeroOffline").textContent = t.hasOfflineBlob ? "✓ Guardada" : "⬇ Offline";
      document.getElementById("btnHeroOffline").classList.toggle("hidden", t.isLive);
      document.getElementById("btnHeroPlaylist").classList.toggle("hidden", t.isLive);
    } else {
      document.getElementById("miniCoverImg").src = "./assets/vyncloud_icon.png";
      document.getElementById("heroCoverImg").src = "./assets/vyncloud_icon.png";
      document.getElementById("miniTitle").textContent = "VynCloud";
      document.getElementById("miniArtist").textContent = "Offline & Online";
      document.getElementById("heroTitle").textContent = "Elige una cancion";
      document.getElementById("heroArtist").textContent = "Tus favoritas o busquedas online apareceran aqui";
    }
  }
}

const app = new NyxoApp();
window.addEventListener("DOMContentLoaded", () => {
  app.init().catch((err) => console.error("Error inicializando VynCloud:", err));
});
