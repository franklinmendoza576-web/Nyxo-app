// Buscador musical hibrido y resolucion de pistas completas para Nyxo Android/Web:
// - Pool actualizado de Piped + Invidious consultado en paralelo junto con Audius (timeout <= 3.5s)
// - Cache de la instancia mas rapida por sesion y cooldown de servidores caidos
// - iTunes / Deezer solo para metadatos exactos y portadas; resolucion automatica de audio completo (>60s) al reproducir/descargar

const HTTP_TIMEOUT_MS = 3500;
const SUGGEST_TIMEOUT_MS = 1500;
const INSTANCE_COOLDOWN_MS = 90000;
const MIN_FULL_DURATION_SEC = 60;
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

const AUDIUS_BASE = "https://api.audius.co/v1";
const AUDIUS_APP = "Nyxo";
const DEEZER_BASE = "https://api.deezer.com";
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const ARCHIVE_SEARCH_URL = "https://archive.org/advancedsearch.php";
const ARCHIVE_META_URL = "https://archive.org/metadata";

const INVIDIOUS_REGISTRY_URL = "https://api.invidious.io/instances.json?sort_by=health";
const PIPED_UPTIME_SUMMARY_URL =
  "https://raw.githubusercontent.com/TeamPiped/piped-uptime/master/history/summary.json";

const DEFAULT_INVIDIOUS_INSTANCES = [
  "https://yt.chocolatemoo53.com",
  "https://yewtu.be",
  "https://invidious.nerdvpn.de",
  "https://invidious.tiekoetter.com",
  "https://invidious.perennialte.ch",
  "https://invidious.private.coffee",
  "https://invidious.fdn.fr",
  "https://yt.artemislena.eu",
  "https://iv.datura.network",
  "https://inv.nadeko.net",
];

const DEFAULT_PIPED_INSTANCES = [
  "https://pipedapi.ducks.party",
  "https://api.piped.private.coffee",
  "https://pipedapi.kavin.rocks",
  "https://pipedapi-libre.kavin.rocks",
  "https://piped-api.lunar.icu",
  "https://yapi.vyper.me",
  "https://api.looleh.xyz",
  "https://pipedapi.adminforge.de",
  "https://pdapi.vern.cc",
  "https://api.piped.yt",
  "https://piapi.ggtyler.dev",
  "https://pipedapi.reallyaweso.me",
];

const RADIO_HOSTS = [
  "https://de1.api.radio-browser.info",
  "https://all.api.radio-browser.info",
];

const ALTERED_VERSION_RE =
  /\b(remix|rework|bootleg|mashup|karaoke|instrumental|8d|slowed|sped\s*up|reverb|cover|tributo|nightcore|432\s*hz|live|en\s+vivo|ao\s+vivo|concierto|acustico|acoustic|pitched|bass\s*boosted)\b/i;
const NOISY_TAGS_RE =
  /\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|video\s*oficial|audio\s*oficial|letra(?:\s*\/\s*lyrics)?|lyrics?|hd|4k|remastered|visualizer|feat\.?[^\)\]]*|ft\.?[^\)\]]*)[\)\]]/gi;
const TRAILING_YT_NOISE_RE = /\s*(?:-|–|—|\|)?\s*(?:official\s*(?:music\s*)?(?:video|audio)|video\s*oficial|audio\s*oficial|video\s*letra|video|lyrics?)$/i;
const STOPWORDS = new Set([
  "de",
  "del",
  "la",
  "las",
  "el",
  "los",
  "y",
  "e",
  "o",
  "en",
  "a",
  "con",
  "por",
  "para",
  "un",
  "una",
  "the",
  "of",
  "and",
  "in",
  "on",
  "to",
  "for",
  "with",
  "feat",
  "ft",
]);

export function normalizeText(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getQueryTokens(query) {
  const norm = normalizeText(query);
  if (!norm) return [];
  const raw = norm.split(" ").filter((w) => w.length >= 2);
  const meaningful = raw.filter((w) => !STOPWORDS.has(w));
  return meaningful.length ? meaningful : raw;
}

function stripTitleVariants(str) {
  return String(str || "")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getSessionCache(key) {
  try {
    return globalThis.sessionStorage?.getItem(key) || null;
  } catch (_) {
    return null;
  }
}

function setSessionCache(key, val) {
  try {
    if (!globalThis.sessionStorage) return;
    if (val) globalThis.sessionStorage.setItem(key, String(val));
    else globalThis.sessionStorage.removeItem(key);
  } catch (_) {}
}

export function hasAlteredQueryIntent(query) {
  return ALTERED_VERSION_RE.test(normalizeText(query));
}

export function isAlteredVersion(track) {
  if (!track) return false;
  const hay = normalizeText(`${track.rawTitle || ""} ${track.title || ""} ${track.artist || ""}`);
  return ALTERED_VERSION_RE.test(hay);
}

export function resolveAudiusMeta(rawTitle, uploader, isVerified, queryHint = "") {
  const cleaned = String(rawTitle || "Sin titulo").replace(NOISY_TAGS_RE, "").trim() || "Sin titulo";
  const up = String(uploader || "Artista Audius").trim();
  const upNorm = normalizeText(up);
  const isRemix = ALTERED_VERSION_RE.test(normalizeText(cleaned));

  for (const sep of [" - ", " – ", " — "]) {
    if (cleaned.includes(sep)) {
      const idx = cleaned.indexOf(sep);
      const left = cleaned.slice(0, idx).trim();
      const right = cleaned.slice(idx + sep.length).trim();
      if (left && right) {
        const leftNorm = normalizeText(left);
        const rightNorm = normalizeText(right);
        if (upNorm && (upNorm.includes(leftNorm) || leftNorm.includes(upNorm))) {
          return { title: right, artist: up };
        }
        if (upNorm && (upNorm.includes(rightNorm) || rightNorm.includes(upNorm))) {
          return { title: left, artist: up };
        }
        if (left.length <= 36) {
          return { title: right, artist: isRemix && upNorm !== leftNorm ? `${left} (${up})` : left };
        }
        return { title: left, artist: right };
      }
    }
  }
  return { title: cleaned, artist: isRemix ? `${up} (Remix)` : up };
}

export function cleanVideoTrackMeta(rawTitle, channelName, queryHint = "") {
  let cleaned = String(rawTitle || "Sin titulo")
    .replace(NOISY_TAGS_RE, " ")
    .replace(TRAILING_YT_NOISE_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) cleaned = String(rawTitle || "Sin titulo").trim();

  const chClean = String(channelName || "Artista")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/VEVO$/i, "")
    .trim() || "Artista";

  for (const sep of [" - ", " – ", " — "]) {
    if (cleaned.includes(sep)) {
      const idx = cleaned.indexOf(sep);
      const left = cleaned.slice(0, idx).trim();
      const right = cleaned.slice(idx + sep.length).replace(TRAILING_YT_NOISE_RE, "").trim();
      if (left && right) {
        const lNorm = normalizeText(left);
        const rNorm = normalizeText(right);
        const chNorm = normalizeText(chClean);
        if (chNorm && (chNorm.includes(lNorm) || lNorm.includes(chNorm))) {
          return { title: right, artist: left };
        }
        if (chNorm && (chNorm.includes(rNorm) || rNorm.includes(chNorm))) {
          return { title: left, artist: right };
        }
        if (left.length <= 42) return { title: right, artist: left };
        return { title: left, artist: right };
      }
    }
  }
  return { title: cleaned, artist: chClean };
}

export function scoreTrackRelevance(track, query) {
  const qNorm = normalizeText(query);
  const isFull = Boolean(track.isFullTrack || Number(track.duration || 0) >= MIN_FULL_DURATION_SEC);
  if (!qNorm) return isFull ? 60 : 10;

  const tNorm = normalizeText(track.title);
  const aNorm = normalizeText(track.artist);
  const combined = `${tNorm} ${aNorm}`.trim();
  const tokens = getQueryTokens(query);

  let score = 0;
  if (tNorm === qNorm) score += 150;
  else if (tNorm.startsWith(qNorm)) score += 95;
  else if (tNorm.includes(qNorm)) score += 65;
  else if (combined.includes(qNorm)) score += 45;

  if (tokens.length) {
    const titleHits = tokens.filter((tok) => tNorm.includes(tok)).length;
    const allHits = tokens.filter((tok) => combined.includes(tok)).length;
    if (titleHits === tokens.length) score += 70;
    else if (allHits === tokens.length) score += 45;
    else if (allHits === 0) score -= 140;
    else score += (allHits / tokens.length) * 30 - (tokens.length - allHits) * 35;
  }

  if (!hasAlteredQueryIntent(query) && isAlteredVersion(track)) {
    score -= 220;
  }

  // Priorizar siempre pistas completas (>60s) sobre previews de 30s (iTunes/Deezer)
  if (track.isPreview || track.source === "itunes" || track.source === "deezer") {
    score -= 45;
  } else if (isFull) {
    score += 75;
    if (track.source === "piped" || track.source === "invidious") score += 20;
  }

  return score;
}

function parseDurationStr(raw) {
  if (raw == null) return 0;
  if (typeof raw === "number") return Math.max(0, raw);
  const s = String(raw).trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.max(0, Number(s));
  const parts = s.split(":").map((x) => Number(x));
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function createAbortError() {
  try {
    return new DOMException("Aborted", "AbortError");
  } catch (_) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return err;
  }
}

async function httpGetJson(url, params = {}, timeoutMs = HTTP_TIMEOUT_MS, extraHeaders = {}, externalSignal = null) {
  if (externalSignal?.aborted) throw createAbortError();
  const safeTimeout = Math.min(Math.max(300, Number(timeoutMs) || HTTP_TIMEOUT_MS), HTTP_TIMEOUT_MS);
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => {
    if (Array.isArray(v)) {
      v.forEach((item) => u.searchParams.append(k, String(item)));
    } else if (v !== undefined && v !== null && v !== "") {
      u.searchParams.set(k, String(v));
    }
  });

  const capHttp = globalThis.Capacitor?.Plugins?.CapacitorHttp;
  if (capHttp && globalThis.Capacitor?.isNativePlatform?.()) {
    let timer;
    let onAbort;
    const reqPromise = capHttp
      .get({
        url: u.toString(),
        headers: { Accept: "application/json", "User-Agent": MOBILE_UA, ...extraHeaders },
        connectTimeout: safeTimeout,
        readTimeout: safeTimeout,
      })
      .then((resp) => {
        if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
        return typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
      });
    const guardPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout ${safeTimeout}ms`)), safeTimeout);
      if (externalSignal) {
        onAbort = () => reject(createAbortError());
        externalSignal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([reqPromise, guardPromise]);
    } finally {
      clearTimeout(timer);
      if (externalSignal && onAbort) externalSignal.removeEventListener("abort", onAbort);
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), safeTimeout);
  const onAbort = () => ctrl.abort();
  if (externalSignal) externalSignal.addEventListener("abort", onAbort, { once: true });
  try {
    const headers = { Accept: "application/json", ...extraHeaders };
    if (typeof globalThis.window === "undefined") {
      headers["User-Agent"] = MOBILE_UA;
    }
    const res = await fetch(u.toString(), { signal: ctrl.signal, headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (externalSignal?.aborted) throw createAbortError();
    throw err;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

export async function downloadBlobWithFallback(url, timeoutMs = 25000) {
  const capHttp = globalThis.Capacitor?.Plugins?.CapacitorHttp;
  if (capHttp && globalThis.Capacitor?.isNativePlatform?.()) {
    const resp = await capHttp.get({
      url,
      responseType: "blob",
      headers: { "User-Agent": MOBILE_UA },
      connectTimeout: Math.min(timeoutMs, HTTP_TIMEOUT_MS),
      readTimeout: timeoutMs,
    });
    if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
    const b64 = String(resp.data || "");
    const binStr = atob(b64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    const hdrs = resp.headers || {};
    const mimeKey = Object.keys(hdrs).find((k) => k.toLowerCase() === "content-type");
    const mimeType = (mimeKey ? hdrs[mimeKey] : "") || "audio/mpeg";
    return { blob: new Blob([bytes], { type: mimeType }), mimeType };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = typeof globalThis.window === "undefined" ? { "User-Agent": MOBILE_UA } : undefined;
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    return { blob, mimeType: res.headers.get("content-type") || blob.type || "audio/mpeg" };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeAudioStreamUrl(url, timeoutMs = 2800, externalSignal = null) {
  if (!url) return false;
  if (externalSignal?.aborted) return false;
  const safeTimeout = Math.max(800, Number(timeoutMs) || 2800);
  const capHttp = globalThis.Capacitor?.Plugins?.CapacitorHttp;
  if (capHttp && globalThis.Capacitor?.isNativePlatform?.()) {
    let timer;
    let onAbort;
    try {
      const reqPromise = capHttp.get({
        url,
        headers: { Range: "bytes=0-1", "User-Agent": MOBILE_UA },
        responseType: "arraybuffer",
        connectTimeout: safeTimeout,
        readTimeout: safeTimeout,
      });
      const guardPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Probe timeout")), safeTimeout);
        if (externalSignal) {
          onAbort = () => reject(createAbortError());
          externalSignal.addEventListener("abort", onAbort, { once: true });
        }
      });
      const resp = await Promise.race([reqPromise, guardPromise]);
      if (!resp || resp.status >= 400) return false;
      const hdrs = resp.headers || {};
      const ctKey = Object.keys(hdrs).find((k) => k.toLowerCase() === "content-type");
      const ct = String(ctKey ? hdrs[ctKey] : "").toLowerCase();
      if (ct && (ct.startsWith("text/") || ct.includes("html") || ct.includes("json"))) return false;
      return true;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
      if (externalSignal && onAbort) externalSignal.removeEventListener("abort", onAbort);
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), safeTimeout);
  const onAbort = () => ctrl.abort();
  if (externalSignal) externalSignal.addEventListener("abort", onAbort, { once: true });
  try {
    const headers = { Range: "bytes=0-1" };
    if (typeof globalThis.window === "undefined") {
      headers["User-Agent"] = MOBILE_UA;
    }
    const res = await fetch(url, { method: "GET", headers, signal: ctrl.signal });
    await res.body?.cancel?.().catch(() => {});
    if (!res.ok && res.status !== 206) return false;
    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    if (ct && (ct.startsWith("text/") || ct.includes("html") || ct.includes("json"))) return false;
    return true;
  } catch (err) {
    if (externalSignal?.aborted) return false;
    if (typeof globalThis.window !== "undefined" && err?.name === "TypeError") return true;
    return false;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

export class NyxoCatalogService {
  constructor(db) {
    this.db = db;
    this._searchCache = new Map();
    this._suggestCache = new Map();
    this._streamUrlCache = new Map();
    this._resolvedTrackCache = new Map();
    this._inflightResolves = new Map();

    this._invidiousPool = [...DEFAULT_INVIDIOUS_INSTANCES];
    this._pipedPool = [...DEFAULT_PIPED_INSTANCES];
    this._fastestInvidious = getSessionCache("nyxo_fast_invidious");
    this._fastestPiped = getSessionCache("nyxo_fast_piped");
    this._deadInstances = new Map();
    this._poolsRefreshed = false;
    this._poolRefreshPromise = null;
  }

  warmUpPools() {
    this._refreshPoolsInBackground();
    if (!this._fastestInvidious || this._isDead(this._fastestInvidious)) {
      this._racePool(
        this._invidiousPool,
        "_fastestInvidious",
        "nyxo_fast_invidious",
        async (host, signal) => {
          const v = await httpGetJson(`${host}/api/v1/videos/1N4Dm2AIEzc`, {}, 3000, {}, signal);
          return Array.isArray(v?.adaptiveFormats) && v.adaptiveFormats.length ? host : null;
        },
        6,
        false
      ).catch(() => {});
    }
    if (!this._fastestPiped || this._isDead(this._fastestPiped)) {
      this._racePool(
        this._pipedPool,
        "_fastestPiped",
        "nyxo_fast_piped",
        async (host, signal) => {
          const res = await httpGetJson(`${host}/search`, { q: "music", filter: "music_songs" }, 3000, {}, signal);
          const items = Array.isArray(res) ? res : res?.items;
          return Array.isArray(items) && items.length ? host : null;
        },
        6,
        false
      ).catch(() => {});
    }
  }

  _isDead(host) {
    const exp = this._deadInstances.get(host);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this._deadInstances.delete(host);
      return false;
    }
    return true;
  }

  _markDead(host) {
    if (!host) return;
    this._deadInstances.set(host, Date.now() + INSTANCE_COOLDOWN_MS);
    if (this._fastestInvidious === host) {
      this._fastestInvidious = null;
      setSessionCache("nyxo_fast_invidious", null);
    }
    if (this._fastestPiped === host) {
      this._fastestPiped = null;
      setSessionCache("nyxo_fast_piped", null);
    }
  }

  _refreshPoolsInBackground() {
    if (this._poolsRefreshed || this._poolRefreshPromise) return;
    this._poolRefreshPromise = Promise.allSettled([
      httpGetJson(INVIDIOUS_REGISTRY_URL, {}, HTTP_TIMEOUT_MS).then((list) => {
        if (!Array.isArray(list)) return;
        const fresh = list
          .filter((row) => Array.isArray(row) && row[1]?.type === "https" && row[1]?.uri)
          .sort((a, b) => Number(Boolean(b[1]?.api)) - Number(Boolean(a[1]?.api)))
          .map((row) => String(row[1].uri).replace(/\/$/, ""));
        this._invidiousPool = [...new Set([...fresh, ...this._invidiousPool])];
      }),
      httpGetJson(PIPED_UPTIME_SUMMARY_URL, {}, HTTP_TIMEOUT_MS).then((list) => {
        if (!Array.isArray(list)) return;
        const fresh = list
          .filter((item) => item?.status === "up" && item?.url)
          .map((item) => {
            try {
              return new URL(item.url).origin;
            } catch (_) {
              return "";
            }
          })
          .filter(Boolean);
        this._pipedPool = [...new Set([...fresh, ...this._pipedPool])];
      }),
    ]).finally(() => {
      this._poolsRefreshed = true;
      this._poolRefreshPromise = null;
    });
  }

  async _racePool(pool, cacheProp, storageKey, workerFn, maxParallel = 8, markDeadOnFail = true) {
    this._refreshPoolsInBackground();

    const cachedHost = this[cacheProp];
    if (cachedHost && !this._isDead(cachedHost)) {
      try {
        const res = await workerFn(cachedHost, null);
        if (res != null) return { host: cachedHost, data: res };
      } catch (_) {
        if (markDeadOnFail) this._markDead(cachedHost);
      }
    }

    let active = pool.filter((h) => h && h !== cachedHost && !this._isDead(h));
    if (!active.length) {
      for (const h of pool) this._deadInstances.delete(h);
      active = pool.filter(Boolean);
    }

    const candidates = active.slice(0, maxParallel);
    if (!candidates.length) return null;

    const raceCtrl = new AbortController();
    let settled = false;
    try {
      const winner = await Promise.any(
        candidates.map(async (host) => {
          try {
            const data = await workerFn(host, raceCtrl.signal);
            if (data == null) throw new Error("Empty result");
            if (!settled) {
              settled = true;
              raceCtrl.abort();
            }
            return { host, data };
          } catch (err) {
            if (!settled && !raceCtrl.signal.aborted && markDeadOnFail) {
              this._markDead(host);
            }
            throw err;
          }
        })
      );
      this[cacheProp] = winner.host;
      setSessionCache(storageKey, winner.host);
      return winner;
    } catch (_) {
      return null;
    }
  }

  async _enrich(tracks) {
    if (!tracks.length) return [];
    const map = await this.db.getTracksMap(tracks.map((t) => t.id));
    const localList = await this.db.listTracks({ offlineOnly: true });
    const offlineIds = new Set(localList.map((t) => t.id));
    return tracks.map((t) => {
      const saved = map.get(t.id);
      const isOffline = offlineIds.has(t.id);
      return {
        ...t,
        isFavorite: Boolean(saved?.isFavorite),
        isOfflineSaved: isOffline,
        hasOfflineBlob: isOffline,
        playCount: saved?.playCount || 0,
      };
    });
  }

  // --- 1. Invidious (pool en paralelo + cache de instancia rapida + proxy audio local=true) ---

  async searchInvidious(query = "", limit = 12) {
    const clean = query.trim();
    if (!clean) return [];
    const winner = await this._racePool(
      this._invidiousPool,
      "_fastestInvidious",
      "nyxo_fast_invidious",
      async (host, signal) => {
        const list = await httpGetJson(`${host}/api/v1/search`, { q: clean, type: "video" }, HTTP_TIMEOUT_MS, {}, signal);
        if (!Array.isArray(list) || !list.length) return null;
        return list;
      }
    );
    if (!winner) return [];

    const wantsAltered = hasAlteredQueryIntent(clean);
    const out = [];
    for (const item of winner.data) {
      const vid = String(item?.videoId || "").trim();
      const dur = Number(item?.lengthSeconds || 0);
      if (!vid || item.liveNow || dur < MIN_FULL_DURATION_SEC || dur > 1200) continue;
      const rawTitle = String(item.title || "");
      const { title, artist } = cleanVideoTrackMeta(rawTitle, item.author, clean);
      const thumb =
        item.videoThumbnails?.find((th) => th.quality === "high" || th.width >= 400)?.url ||
        item.videoThumbnails?.[0]?.url ||
        `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
      const row = {
        id: `yt:${vid}`,
        videoId: vid,
        title,
        artist,
        rawTitle,
        album: "Completa · Invidious",
        genre: "Musica",
        duration: dur,
        source: "invidious",
        remoteId: vid,
        streamUrl: "",
        coverUrl: thumb,
        isLive: false,
        isFullTrack: true,
        isPreview: false,
      };
      if (!wantsAltered && isAlteredVersion(row)) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }

  // --- 2. Piped (pool en paralelo + cache de instancia rapida) ---

  async searchPipedFast(query = "", limit = 12) {
    const clean = query.trim();
    if (!clean) return [];
    const winner = await this._racePool(
      this._pipedPool,
      "_fastestPiped",
      "nyxo_fast_piped",
      async (host, signal) => {
        const res = await httpGetJson(`${host}/search`, { q: clean, filter: "music_songs" }, HTTP_TIMEOUT_MS, {}, signal);
        const items = Array.isArray(res) ? res : res?.items;
        if (!Array.isArray(items) || !items.length) return null;
        return items;
      }
    );
    if (!winner) return [];

    const wantsAltered = hasAlteredQueryIntent(clean);
    const out = [];
    for (const it of winner.data) {
      const vidMatch = String(it?.url || "").match(/(?:v=|\/)([A-Za-z0-9_-]{11})/);
      const vid = vidMatch ? vidMatch[1] : "";
      const dur = Number(it?.duration || 0);
      if (!vid || it.isShort || dur < MIN_FULL_DURATION_SEC || dur > 1200) continue;
      const rawTitle = String(it.title || "");
      const { title, artist } = cleanVideoTrackMeta(rawTitle, it.uploaderName, clean);
      const row = {
        id: `yt:${vid}`,
        videoId: vid,
        title,
        artist,
        rawTitle,
        album: "Completa · Piped",
        genre: "Musica",
        duration: dur,
        source: "piped",
        remoteId: vid,
        streamUrl: "",
        coverUrl: it.thumbnail || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
        isLive: false,
        isFullTrack: true,
        isPreview: false,
      };
      if (!wantsAltered && isAlteredVersion(row)) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
    return out;
  }

  // --- Resolucion de stream de audio real (>60s) para un videoId via Piped o Invidious ---

  async resolveYoutubeAudioUrl(videoId, opts = {}) {
    const vid = String(videoId || "").trim();
    if (!vid) return null;

    if (!opts.verifyFormats) {
      const cached = this._streamUrlCache.get(vid);
      if (cached && cached.exp > Date.now()) return cached.info;

      // Camino rapido (<1s): usar instancia Invidious precalentada y verificar itag=140 con sonda Range 0-1
      const fastHost = this._fastestInvidious;
      if (fastHost && !this._isDead(fastHost)) {
        const fastUrl = `${fastHost}/latest_version?id=${encodeURIComponent(vid)}&itag=140&local=true`;
        if (await probeAudioStreamUrl(fastUrl, 2400)) {
          const info = {
            url: fastUrl,
            duration: 0,
            source: "invidious",
            host: fastHost,
          };
          this._streamUrlCache.set(vid, { exp: Date.now() + 25 * 60 * 1000, info });
          return info;
        }
      }
    }

    // Camino detallado / fallback: consultar /api/v1/videos (itag 140/139/251/18) o Piped /streams sin marcar host muerto por un video puntual
    const invWinner = await this._racePool(
      this._invidiousPool,
      "_fastestInvidious",
      "nyxo_fast_invidious",
      async (host, signal) => {
        const video = await httpGetJson(`${host}/api/v1/videos/${encodeURIComponent(vid)}`, {}, HTTP_TIMEOUT_MS, {}, signal);
        const adaptive = (video?.adaptiveFormats || []).filter(
          (f) => String(f.type || "").startsWith("audio/") && f.itag
        );
        const dur = Number(video?.lengthSeconds || 0);
        if (dur > 0 && dur < MIN_FULL_DURATION_SEC) return null;

        if (adaptive.length) {
          adaptive.sort((a, b) => {
            const aMp4 = String(a.type || "").includes("audio/mp4") ? 1 : 0;
            const bMp4 = String(b.type || "").includes("audio/mp4") ? 1 : 0;
            if (aMp4 !== bMp4) return bMp4 - aMp4;
            const aPref = Number(a.itag) === 140 ? 1 : 0;
            const bPref = Number(b.itag) === 140 ? 1 : 0;
            if (aPref !== bPref) return bPref - aPref;
            return Number(b.bitrate || 0) - Number(a.bitrate || 0);
          });
          const itagOrder = [140, 251, 139, 250, 249];
          const seenItags = new Set();
          const candidates = [];
          const rankedAdaptive = [...adaptive].sort((a, b) => {
            const ai = itagOrder.indexOf(Number(a.itag));
            const bi = itagOrder.indexOf(Number(b.itag));
            if (ai !== -1 || bi !== -1) {
              if (ai === -1) return 1;
              if (bi === -1) return -1;
              return ai - bi;
            }
            return Number(b.bitrate || 0) - Number(a.bitrate || 0);
          });
          for (const fmt of [...rankedAdaptive, ...(video?.formatStreams || [])]) {
            const key = String(fmt?.itag || "");
            if (!key || seenItags.has(key)) continue;
            seenItags.add(key);
            candidates.push(`${host}/latest_version?id=${encodeURIComponent(vid)}&itag=${encodeURIComponent(key)}&local=true`);
            if (candidates.length >= 4) break;
          }
          for (const url of candidates) {
            if (signal?.aborted) return null;
            if (await probeAudioStreamUrl(url, 2600, signal)) {
              return { url, duration: dur, source: "invidious", host };
            }
          }
          this._markDead(host);
          return null;
        }

        const fallbackFmt = (video?.formatStreams || []).find((f) => f.itag);
        if (fallbackFmt) {
          const url = `${host}/latest_version?id=${encodeURIComponent(vid)}&itag=${encodeURIComponent(fallbackFmt.itag)}&local=true`;
          if (await probeAudioStreamUrl(url, 2600, signal)) {
            return { url, duration: dur, source: "invidious", host };
          }
        }
        return null;
      },
      6,
      false
    );
    if (invWinner?.data?.url) {
      this._streamUrlCache.set(vid, { exp: Date.now() + 25 * 60 * 1000, info: invWinner.data });
      return invWinner.data;
    }

    const pipedWinner = await this._racePool(
      this._pipedPool,
      "_fastestPiped",
      "nyxo_fast_piped",
      async (host, signal) => {
        const streamData = await httpGetJson(`${host}/streams/${encodeURIComponent(vid)}`, {}, HTTP_TIMEOUT_MS, {}, signal);
        const audioList = (streamData?.audioStreams || []).filter((a) => a.url && Number(a.bitrate || 0) > 0);
        const dur = Number(streamData?.duration || 0);
        if (!audioList.length || (dur > 0 && dur < MIN_FULL_DURATION_SEC)) return null;
        audioList.sort((a, b) => {
          const aM4a = String(a.mimeType || "").includes("mp4") ? 1 : 0;
          const bM4a = String(b.mimeType || "").includes("mp4") ? 1 : 0;
          if (aM4a !== bM4a) return bM4a - aM4a;
          return Number(b.bitrate || 0) - Number(a.bitrate || 0);
        });
        for (const a of audioList.slice(0, 2)) {
          if (signal?.aborted) return null;
          if (await probeAudioStreamUrl(a.url, 2600, signal)) {
            return { url: a.url, duration: dur, source: "piped", host };
          }
        }
        return null;
      },
      6,
      false
    );
    if (pipedWinner?.data?.url) {
      this._streamUrlCache.set(vid, { exp: Date.now() + 25 * 60 * 1000, info: pipedWinner.data });
      return pipedWinner.data;
    }

    return null;
  }

  invalidateStreamCache(track) {
    if (!track) return;
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    if (vid) {
      const old = this._streamUrlCache.get(vid);
      if (old?.info?.host) this._markDead(old.info.host);
      this._streamUrlCache.delete(vid);
    }
    this._resolvedTrackCache.delete(track.id);
  }

  // --- 3. iTunes Search API & Deezer (SOLO metadatos exactos y portadas oficiales, nunca audio final de 30s) ---

  async searchItunes(query = "", limit = 10, opts = {}) {
    const clean = query.trim();
    if (!clean) return [];
    const json = await httpGetJson(
      ITUNES_SEARCH_URL,
      { term: clean, entity: "song", media: "music", limit },
      opts.timeoutMs || HTTP_TIMEOUT_MS,
      {},
      opts.signal || null
    );
    const out = [];
    for (const row of json?.results || []) {
      const title = String(row.trackName || "").trim();
      const artist = String(row.artistName || "").trim();
      if (!title || !artist) continue;
      const art = String(row.artworkUrl100 || row.artworkUrl60 || "").replace("100x100bb", "600x600bb");
      const album = String(row.collectionName || "").trim();
      const trackSec = Math.round(Number(row.trackTimeMillis || 0) / 1000);
      out.push({
        id: `itunes:${row.trackId}`,
        title,
        artist,
        album: album || "Catálogo Oficial",
        genre: String(row.primaryGenreName || "Musica"),
        duration: trackSec >= MIN_FULL_DURATION_SEC ? trackSec : 0,
        source: "itunes",
        remoteId: String(row.trackId),
        streamUrl: "",
        previewUrl: String(row.previewUrl || "").trim(),
        coverUrl: art,
        isLive: false,
        isFullTrack: false,
        isPreview: true,
      });
    }
    return out;
  }

  async searchDeezer(query = "", limit = 10, opts = {}) {
    const clean = query.trim();
    const url = clean ? `${DEEZER_BASE}/search` : `${DEEZER_BASE}/chart/0/tracks`;
    const params = clean ? { q: clean, limit } : { limit };
    const json = await httpGetJson(url, params, opts.timeoutMs || HTTP_TIMEOUT_MS, {}, opts.signal || null);
    const out = [];
    for (const item of json?.data || []) {
      const title = String(item.title || "").trim();
      const artist = String(item.artist?.name || "").trim();
      if (!title || !artist) continue;
      const albumObj = item.album || {};
      const albTitle = String(albumObj.title || "").trim();
      const coverUrl = albumObj.cover_big || albumObj.cover_medium || albumObj.cover || "";
      const fullSec = Number(item.duration || 0);
      out.push({
        id: `deezer:${item.id}`,
        title,
        artist,
        album: albTitle || "Catálogo Oficial",
        genre: "Oficial",
        duration: fullSec >= MIN_FULL_DURATION_SEC ? fullSec : 0,
        source: "deezer",
        remoteId: String(item.id),
        streamUrl: "",
        previewUrl: String(item.preview || "").trim(),
        coverUrl,
        isLive: false,
        isFullTrack: false,
        isPreview: true,
      });
    }
    return out;
  }

  // --- 4. Audius (pistas completas >= 60s) ---

  _audiusToTrack(item, queryHint = "") {
    if (!item || item.is_streamable === false || !item.id) return null;
    const dur = Number(item.duration || 0);
    if (dur > 0 && dur < MIN_FULL_DURATION_SEC) return null;
    const art = item.artwork || {};
    const coverUrl = art["480x480"] || art["150x150"] || art["1000x1000"] || "";
    const user = item.user || {};
    const uploader = user.name || user.handle || "Artista Audius";
    const { title, artist } = resolveAudiusMeta(item.title, uploader, Boolean(user.is_verified), queryHint);
    return {
      id: `audius:${item.id}`,
      title,
      artist,
      rawTitle: String(item.title || ""),
      album: "Audius · Completa",
      genre: item.genre || "",
      duration: dur,
      source: "audius",
      remoteId: String(item.id),
      streamUrl: `${AUDIUS_BASE}/tracks/${item.id}/stream?app_name=${AUDIUS_APP}`,
      coverUrl,
      isLive: false,
      isFullTrack: dur >= MIN_FULL_DURATION_SEC || dur === 0,
      isPreview: false,
    };
  }

  async searchAudius(query = "", genre = "Todos", limit = 25) {
    const clean = query.trim();
    const cacheKey = `aud:${clean.toLowerCase()}:${genre}:${limit}`;
    const cached = this._searchCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) {
      return this._enrich(cached.items);
    }
    let data = [];
    if (!clean) {
      const params = { app_name: AUDIUS_APP, limit };
      if (genre && genre !== "Todos") params.genre = genre;
      const json = await httpGetJson(`${AUDIUS_BASE}/tracks/trending`, params, HTTP_TIMEOUT_MS);
      data = json.data || [];
    } else {
      const json = await httpGetJson(
        `${AUDIUS_BASE}/tracks/search`,
        { query: clean, app_name: AUDIUS_APP, limit: Math.min(40, limit + 10) },
        HTTP_TIMEOUT_MS
      );
      data = json.data || [];
    }
    let items = data.map((it) => this._audiusToTrack(it, clean)).filter(Boolean);
    if (clean) {
      if (!hasAlteredQueryIntent(clean)) {
        const cleanStudio = items.filter((t) => !isAlteredVersion(t));
        if (cleanStudio.length) items = cleanStudio;
      }
      items = items
        .map((t) => ({ t, sc: scoreTrackRelevance(t, clean) }))
        .sort((a, b) => b.sc - a.sc)
        .map((x) => x.t);
    }
    items = items.slice(0, limit);
    if (items.length) this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items });
    return this._enrich(items);
  }

  // --- 5. Internet Archive (MP3 completos gratuitos >= 60s) ---

  async searchArchiveMusic(query = "", limit = 16) {
    const base =
      'mediatype:audio AND collection:(netlabels OR jamendo OR audio_music) AND format:"VBR MP3" AND NOT subject:(hentai OR adult OR porn OR erotica)';
    const safeQ = query.replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim();
    const fullQ = safeQ ? `${base} AND (title:(${safeQ}) OR creator:(${safeQ}))` : base;
    const json = await httpGetJson(
      ARCHIVE_SEARCH_URL,
      { q: fullQ, "fl[]": ["identifier", "title", "creator", "subject"], "sort[]": "downloads desc", rows: 5, output: "json" },
      HTTP_TIMEOUT_MS
    );
    const docs = json?.response?.docs || [];
    const results = [];
    await Promise.all(
      docs.slice(0, 4).map(async (doc) => {
        const ident = doc.identifier;
        if (!ident) return;
        try {
          const meta = await httpGetJson(`${ARCHIVE_META_URL}/${ident}`, {}, HTTP_TIMEOUT_MS);
          const files = (meta.files || []).filter(
            (f) => String(f.name || "").toLowerCase().endsWith(".mp3")
          );
          const defArtist = Array.isArray(doc.creator) ? doc.creator.join(", ") : doc.creator || "Internet Archive";
          for (const f of files.slice(0, 3)) {
            const dur = parseDurationStr(f.length);
            if (dur > 0 && dur < MIN_FULL_DURATION_SEC) continue;
            const fname = f.name;
            results.push({
              id: `archive:${ident}:${fname}`,
              title: (f.title || fname.replace(/\.mp3$/i, "")).replace(/_/g, " ").trim(),
              artist: f.artist || f.creator || defArtist,
              album: doc.title || meta.metadata?.title || ident,
              genre: Array.isArray(doc.subject) ? doc.subject[0] || "" : String(doc.subject || "").split(";")[0],
              duration: dur,
              source: "archive",
              remoteId: `${ident}/${fname}`,
              streamUrl: `https://archive.org/download/${encodeURIComponent(ident)}/${encodeURIComponent(fname)}`,
              coverUrl: `https://archive.org/services/img/${encodeURIComponent(ident)}`,
              isLive: false,
              isFullTrack: true,
              isPreview: false,
            });
          }
        } catch (_) {}
      })
    );
    return this._enrich(results.slice(0, limit));
  }

  // --- 6. Radios en vivo ---

  async searchRadios(query = "", tag = "", limit = 24) {
    const clean = query.trim();
    const params = {
      hidebroken: "true",
      order: "clickcount",
      reverse: "true",
      limit,
    };
    if (clean) params.name = clean;
    else if (tag && tag !== "Todas" && tag !== "Todos") params.tag = tag.toLowerCase();

    let list = [];
    for (const host of RADIO_HOSTS) {
      try {
        list = await httpGetJson(`${host}/json/stations/search`, params, HTTP_TIMEOUT_MS);
        if (Array.isArray(list)) break;
      } catch (_) {}
    }
    const tracks = (list || [])
      .filter((st) => st.url_resolved || st.url)
      .map((st) => ({
        id: `radio:${st.stationuuid || st.name}`,
        title: (st.name || "Radio").trim(),
        artist: `${st.country || "Global"} · ${st.codec || "MP3"}`.trim(),
        album: "Radio en vivo",
        genre: (st.tags || "").split(",")[0] || "Radio",
        duration: 0,
        source: "radio",
        remoteId: String(st.stationuuid || st.name),
        streamUrl: st.url_resolved || st.url,
        coverUrl: st.favicon || "",
        isLive: true,
      }));
    return this._enrich(tracks);
  }

  // --- Resolucion automatica de pista completa (>60s) al reproducir / descargar ---

  async preResolveTrack(track) {
    if (!track || track.isLive || track.hasOfflineBlob || track.source === "local") return null;
    try {
      return await this.resolveFullTrack(track);
    } catch (_) {
      return null;
    }
  }

  async resolveFullTrack(track) {
    if (!track || track.isLive || track.hasOfflineBlob || track.source === "local") {
      return track;
    }

    const cached = this._resolvedTrackCache.get(track.id);
    if (cached && cached.exp > Date.now()) {
      return { ...track, ...cached.patch, isPreview: false, isFullTrack: true };
    }

    const existingPromise = this._inflightResolves.get(track.id);
    if (existingPromise) {
      return existingPromise;
    }

    const job = this._resolveFullTrackImpl(track).finally(() => {
      if (this._inflightResolves.get(track.id) === job) {
        this._inflightResolves.delete(track.id);
      }
    });
    this._inflightResolves.set(track.id, job);
    return job;
  }

  async _resolveFullTrackImpl(track) {
    const verifyFormats = Boolean(track._verifyFormats);
    // 1. Si ya tenemos videoId (Piped/Invidious), resolver su stream de audio directo
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    if (vid && (!track.streamUrl || track.source === "invidious" || track.source === "piped")) {
      const info = await this.resolveYoutubeAudioUrl(vid, { verifyFormats });
      if (info?.url) {
        const patch = {
          videoId: vid,
          streamUrl: info.url,
          duration: Number(track.duration) >= MIN_FULL_DURATION_SEC ? track.duration : Number(info.duration || track.duration || 0),
          source: info.source || track.source,
          album: String(track.album || "Completa").replace(/\s*·\s*Preview 30s/i, " · Completa"),
          isPreview: false,
          isFullTrack: true,
        };
        this._resolvedTrackCache.set(track.id, { exp: Date.now() + 20 * 60 * 1000, patch });
        return { ...track, ...patch };
      }
    }

    // 2. Ya es pista completa directa (ej. Audius / Archive >= 60s)
    if (
      track.streamUrl &&
      !track.isPreview &&
      (Number(track.duration || 0) >= MIN_FULL_DURATION_SEC || track.source === "audius" || track.source === "archive")
    ) {
      return track;
    }

    // 3. Pista de metadatos (iTunes / Deezer) o preview <= 60s: buscar "artista + cancion" priorizando la primera fuente rapida
    const primaryArtist = String(track.artist || "")
      .replace(/\(.*?\)/g, "")
      .split(/,|&|feat\.|ft\.| x /i)[0]
      .trim();
    const cleanTitle = stripTitleVariants(track.title);
    const queries = [
      primaryArtist && !["artista", "nyxo", "artistas"].includes(primaryArtist.toLowerCase())
        ? `${primaryArtist} ${cleanTitle}`
        : cleanTitle,
    ];
    if (cleanTitle && queries[0] !== cleanTitle) queries.push(cleanTitle);

    const wantsAltered = hasAlteredQueryIntent(track.title);
    const titleTokens = getQueryTokens(cleanTitle);

    const resolveBatch = async (list, q) => {
      const filtered = (list || []).filter((c) => {
        if (Number(c.duration || 0) < MIN_FULL_DURATION_SEC) return false;
        if (!wantsAltered && isAlteredVersion(c)) return false;
        if (titleTokens.length) {
          const candHay = normalizeText(`${c.rawTitle || ""} ${c.title || ""} ${c.artist || ""}`);
          if (!titleTokens.some((tok) => candHay.includes(tok))) return false;
        }
        return true;
      });
      const valid = filtered
        .map((c) => ({ c, sc: scoreTrackRelevance(c, q) }))
        .sort((a, b) => b.sc - a.sc)
        .map((x) => x.c);
      for (const cand of valid.slice(0, 3)) {
        let finalStreamUrl = cand.streamUrl;
        let finalDuration = cand.duration;
        if (!finalStreamUrl && cand.videoId) {
          const info = await this.resolveYoutubeAudioUrl(cand.videoId, { verifyFormats });
          finalStreamUrl = info?.url || "";
          if (!finalDuration && info?.duration) finalDuration = info.duration;
        }
        if (finalStreamUrl && (finalDuration === 0 || finalDuration >= MIN_FULL_DURATION_SEC)) {
          // Conservar SIEMPRE titulo, artista y caratula originales del resultado (sin sobreescribir con titulo crudo del stream)
          const patch = {
            title: track.title,
            artist: track.artist,
            coverUrl: track.coverUrl || cand.coverUrl,
            videoId: cand.videoId || track.videoId || "",
            streamUrl: finalStreamUrl,
            duration: finalDuration || track.duration,
            source: cand.source,
            remoteId: cand.remoteId || cand.videoId || track.remoteId,
            album: track.album && !/preview/i.test(track.album) ? `${track.album} · Completa` : "Completa",
            isPreview: false,
            isFullTrack: true,
          };
          this._resolvedTrackCache.set(track.id, { exp: Date.now() + 20 * 60 * 1000, patch });
          return { ...track, ...patch };
        }
      }
      throw new Error("No resolved full stream");
    };

    for (const q of queries) {
      try {
        // Carrera paralela: resuelve en cuanto la primera fuente (Piped, Invidious o Audius) obtenga stream completo > 60s
        return await Promise.any([
          this.searchPipedFast(q, 6).then((list) => resolveBatch(list, q)),
          this.searchInvidious(q, 6).then((list) => resolveBatch(list, q)),
          this.searchAudius(q, "Todos", 6).then((list) => resolveBatch(list, q)),
        ]);
      } catch (_) {}
    }

    return null;
  }

  // --- Buscador Hibrido Unificado (Pool paralelo Piped/Invidious + Audius + Metadatos oficiales) ---

  async searchMix(query = "", genre = "Todos", limit = 24) {
    const clean = query.trim();
    if (!clean) {
      const trending = await this.searchAudius("", genre, limit);
      if (trending.length) return trending;
      return this.searchDeezer("", limit);
    }

    const cacheKey = `mix:${clean.toLowerCase()}:${limit}`;
    const cached = this._searchCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) return this._enrich(cached.items);

    const [invRes, pipRes, audRes, dzRes, itRes, archRes] = await Promise.allSettled([
      this.searchInvidious(clean, 12),
      this.searchPipedFast(clean, 12),
      this.searchAudius(clean, "Todos", 10),
      this.searchDeezer(clean, 8),
      this.searchItunes(clean, 8),
      this.searchArchiveMusic(clean, 5),
    ]);

    const inv = invRes.status === "fulfilled" ? invRes.value : [];
    const pip = pipRes.status === "fulfilled" ? pipRes.value : [];
    const aud = audRes.status === "fulfilled" ? audRes.value : [];
    const dz = dzRes.status === "fulfilled" ? dzRes.value : [];
    const it = itRes.status === "fulfilled" ? itRes.value : [];
    const arch = archRes.status === "fulfilled" ? archRes.value : [];

    // Construir mapa de metadatos oficiales (titulo exacto + artista + portada) para enriquecer pistas completas
    const officialMeta = [...dz, ...it];
    const getArtistSig = (artist) => getQueryTokens(artist)[0] || normalizeText(artist);
    const findMatchingOfficial = (fullTrack) => {
      const ft = normalizeText(stripTitleVariants(fullTrack.title));
      const faTokens = getQueryTokens(fullTrack.artist);
      if (!ft || !faTokens.length) return null;
      return officialMeta.find((m) => {
        const mt = normalizeText(stripTitleVariants(m.title));
        const maTokens = getQueryTokens(m.artist);
        if (!mt || !maTokens.length) return false;
        const titleMatches = ft === mt || ft.includes(mt) || mt.includes(ft);
        if (!titleMatches) return false;
        const artistMatches = maTokens.some((tok) => tok.length >= 3 && faTokens.includes(tok));
        return artistMatches;
      });
    };

    const wantsAltered = hasAlteredQueryIntent(clean);
    const fullPoolRaw = [...pip, ...inv, ...aud, ...arch];
    const fullPoolClean = wantsAltered ? fullPoolRaw : fullPoolRaw.filter((t) => !isAlteredVersion(t));
    const fullPool = (fullPoolClean.length ? fullPoolClean : fullPoolRaw).map((t) => {
      const off = findMatchingOfficial(t);
      if (off) {
        return {
          ...t,
          title: off.title,
          artist: off.artist,
          coverUrl: off.coverUrl || t.coverUrl,
          album: off.album ? `${off.album} · Completa` : "Completa",
          isFullTrack: true,
          isPreview: false,
        };
      }
      return t;
    });

    const hasFullMatches = fullPool.length > 0;
    const rawCombined = hasFullMatches ? [...fullPool, ...officialMeta] : [...officialMeta];
    const cleanCombined = wantsAltered ? rawCombined : rawCombined.filter((t) => !isAlteredVersion(t));
    const allCandidates = cleanCombined.length ? cleanCombined : rawCombined;

    const tokens = getQueryTokens(clean);
    const rankedCandidates = allCandidates
      .map((t) => ({ track: t, score: scoreTrackRelevance(t, clean) }))
      .filter(({ track, score }) => {
        if (tokens.length < 2) return true;
        if (track.isPreview) return !hasFullMatches && score >= -15;
        return score >= 35;
      })
      .sort((a, b) => b.score - a.score);

    const merged = [];
    const seenIds = new Set();
    const seenMeta = new Map();

    for (const { track } of rankedCandidates) {
      if (seenIds.has(track.id)) continue;
      const baseTitle = normalizeText(stripTitleVariants(track.title));
      const leadArtist = getArtistSig(track.artist);
      const metaKey = `${baseTitle}::${leadArtist}`;

      if (seenMeta.has(metaKey)) {
        const prevIdx = seenMeta.get(metaKey);
        const prev = merged[prevIdx];
        if (prev.isPreview && track.isFullTrack) {
          merged[prevIdx] = {
            ...track,
            title: prev.title || track.title,
            artist: prev.artist || track.artist,
            coverUrl: prev.coverUrl || track.coverUrl,
          };
          seenIds.add(track.id);
        }
        continue;
      }

      // Evitar dejar previews sueltos si ya hay pistas completas del mismo titulo exacto
      if (track.isPreview && merged.some((m) => m.isFullTrack && normalizeText(stripTitleVariants(m.title)) === baseTitle)) {
        continue;
      }

      seenIds.add(track.id);
      seenMeta.set(metaKey, merged.length);
      merged.push(track);
      if (merged.length >= limit) break;
    }

    if (merged.length) this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items: merged });
    return this._enrich(merged);
  }

  async getLiveSuggestions(query, localTracks = [], historyTracks = [], offlineMode = false, limit = 7, opts = {}) {
    const signal = opts?.signal || null;
    if (signal?.aborted) throw createAbortError();

    const clean = (query || "").trim();
    if (!clean) return [];
    const qLow = normalizeText(clean);

    const out = [];
    const seen = new Set();

    const poolSeen = new Set();
    const localHits = [];
    const safeLocal = Array.isArray(localTracks) ? localTracks : [];
    const safeHist = Array.isArray(historyTracks) ? historyTracks : [];
    for (const t of [...safeLocal, ...safeHist]) {
      if (!t || poolSeen.has(t.id)) continue;
      poolSeen.add(t.id);
      const tL = normalizeText(t.title);
      const aL = normalizeText(t.artist);
      if (tL.includes(qLow) || aL.includes(qLow)) {
        const starts = tL.startsWith(qLow) || aL.startsWith(qLow);
        localHits.push({ starts, t });
      }
    }
    localHits.sort((a, b) => Number(b.starts) - Number(a.starts) || Number(Boolean(b.t.hasOfflineBlob)) - Number(Boolean(a.t.hasOfflineBlob)));
    for (const { t } of localHits.slice(0, 3)) {
      const k = `${normalizeText(t.title)}::${normalizeText(t.artist)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        kind: "local",
        title: t.title,
        artist: t.artist,
        sub: t.hasOfflineBlob ? "● Offline" : "Historial",
        query: `${t.title} ${t.artist}`,
        track: t,
      });
    }

    if (offlineMode || clean.length < 2 || out.length >= limit) {
      return out.slice(0, limit);
    }

    const cached = this._suggestCache.get(qLow);
    let onlineItems = cached && cached.exp > Date.now() ? cached.items : null;

    if (!onlineItems) {
      let combined = [];
      try {
        // Fuente ligera (iTunes / Deezer) con timeout maximo 1.5s y AbortController, sin bloquearse en servidores de streaming
        const raceMeta = (fn) =>
          fn().then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("Empty metadata");
            return list;
          });
        combined = await Promise.any([
          raceMeta(() => this.searchItunes(clean, 6, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
          raceMeta(() => this.searchDeezer(clean, 6, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
        ]);
      } catch (err) {
        if (signal?.aborted) throw createAbortError();
      }

      const wantsAltered = hasAlteredQueryIntent(clean);
      const filteredSug = wantsAltered ? combined : combined.filter((t) => !isAlteredVersion(t));
      const poolSug = filteredSug.length ? filteredSug : combined;
      poolSug.sort((a, b) => scoreTrackRelevance(b, clean) - scoreTrackRelevance(a, clean));
      onlineItems = [];
      const oSeen = new Set();
      for (const t of poolSug) {
        const leadArt = getQueryTokens(t.artist)[0] || normalizeText(t.artist);
        const k = `${normalizeText(stripTitleVariants(t.title))}::${leadArt}`;
        if (oSeen.has(k)) continue;
        oSeen.add(k);
        onlineItems.push({
          kind: "song",
          title: t.title,
          artist: t.artist,
          sub: t.isFullTrack || t.duration >= MIN_FULL_DURATION_SEC ? "Completa" : "Auto ♫",
          query: `${t.title} ${t.artist}`,
          track: t,
        });
      }
      if (onlineItems.length) {
        this._suggestCache.set(qLow, { exp: Date.now() + 180000, items: onlineItems });
      }
    }

    for (const item of onlineItems || []) {
      if (out.length >= limit) break;
      const leadArt = getQueryTokens(item.artist)[0] || normalizeText(item.artist);
      const k = `${normalizeText(stripTitleVariants(item.title))}::${leadArt}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
    return out.slice(0, limit);
  }

  async getAutoplayTracks(seedTrack, limit = 8) {
    const cleanArtist = String(seedTrack?.artist || "").replace(/\s*\([^\)]*\)/g, "").split(",")[0].trim();
    if (cleanArtist && !["artista", "nyxo", "artistas"].includes(cleanArtist.toLowerCase())) {
      try {
        const mix = await this.searchMix(cleanArtist, "Todos", limit + 4);
        const filtered = mix.filter((t) => t.id !== seedTrack.id);
        if (filtered.length) return filtered.slice(0, limit);
      } catch (_) {}
    }
    try {
      const trending = await this.searchAudius("", "Todos", limit);
      return trending.filter((t) => t.id !== seedTrack?.id);
    } catch (_) {
      return [];
    }
  }
}
