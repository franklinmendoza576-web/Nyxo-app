// Buscador musical hibrido y resolucion de pistas completas para VynCloud Android/Web:
// - Pool actualizado de Piped + Invidious consultado en paralelo junto con Audius (timeout <= 3.5s)
// - Cache de la instancia mas rapida por sesion y cooldown de servidores caidos
// - iTunes / Deezer solo para metadatos exactos y portadas; resolucion automatica de audio completo (>60s) al reproducir/descargar

const HTTP_TIMEOUT_MS = 3500;
const TOTAL_RESOLVE_TIMEOUT_MS = 7000;
const SEARCH_TIMEOUT_MS = 3000;
const SUGGEST_TIMEOUT_MS = 1500;
const INSTANCE_COOLDOWN_MS = 90000;
const STREAM_CACHE_TTL_MS = 30 * 60 * 1000;
const INSTANCE_SCORE_STORAGE_KEY = "nyxo_instance_scores_v1";
const MIN_FULL_DURATION_SEC = 60;
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

const AUDIUS_BASE = "https://api.audius.co/v1";
const AUDIUS_APP = "VynCloud";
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
  /\b(remix|rework|bootleg|mashup|edit|tiktok|dj|bass\s*boosted|8d|slowed|sped\s*up|nightcore|cover|tributo|tribute|live|en\s+vivo|ao\s+vivo|concierto|karaoke|reverb|instrumental|acustico|acoustic|pitched|432\s*hz)\b/i;
const OFFICIAL_CHANNEL_HINT_RE =
  /(-\s*topic\b|vevo\b|\boficial\b|\bofficial\b|\bofficial\s*audio\b|\baudio\s*oficial\b)/i;
const MAX_DURATION_DIFF_SEC = 15;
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

function getJsonLocalCache(key) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function setJsonLocalCache(key, obj) {
  try {
    if (!globalThis.localStorage) return;
    globalThis.localStorage.setItem(key, JSON.stringify(obj));
  } catch (_) {}
}

export function hasAlteredQueryIntent(query) {
  return ALTERED_VERSION_RE.test(normalizeText(query));
}

export function isAlteredVersion(track) {
  if (!track) return false;
  const hay = normalizeText(
    `${track.rawTitle || ""} ${track.title || ""} ${track.artist || ""} ${track.rawChannel || ""}`
  );
  return ALTERED_VERSION_RE.test(hay);
}

export function isOfficialMusicResult(track, artistHint = "") {
  if (!track) return false;
  const ch = String(track.rawChannel || "");
  const raw = String(track.rawTitle || "");
  if (OFFICIAL_CHANNEL_HINT_RE.test(ch) || /\b(official\s*audio|audio\s*oficial)\b/i.test(raw)) {
    return true;
  }
  if (track.isVerifiedChannel) return true;
  if (artistHint) {
    const chNorm = normalizeText(ch.replace(/\s*-\s*topic$/i, "").replace(/vevo$/i, ""));
    const artNorm = normalizeText(artistHint);
    const chTight = chNorm.replace(/\s+/g, "");
    const artTight = artNorm.replace(/\s+/g, "");
    if (
      chTight &&
      artTight &&
      (chNorm === artNorm || chNorm.includes(artNorm) || artNorm.includes(chNorm) || chTight.includes(artTight))
    ) {
      return true;
    }
  }
  return false;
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
  if (tNorm === qNorm) score += 140;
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
    score -= 240;
  }

  if (isOfficialMusicResult(track, track.artist)) {
    score += 55;
  }
  if (track.isOfficialCatalogMatch) {
    score += 95 + Math.round(Number(track.catalogPriority || 0) * 0.75);
  }

  if (track.isPreview || track.source === "itunes" || track.source === "deezer") {
    score += Number(track.catalogPriority || 0);
  } else if (isFull) {
    if (track.source === "ytmusic") {
      score += 110;
    } else if (track.source === "piped" || track.source === "invidious") {
      score += 70;
    } else if (track.source === "audius") {
      score += track.isVerifiedChannel ? 30 : -15;
    } else {
      score += 35;
    }
  }

  return score;
}

export function normalizeCoverUrl(rawUrl, videoId = "") {
  let clean = String(rawUrl || "").trim();
  if (clean) {
    if (clean.startsWith("//")) clean = `https:${clean}`;
    if (clean.includes("lh3.googleusercontent.com") || clean.includes("yt3.ggpht.com")) {
      clean = clean.replace(/=[ws]\d+(?:-h\d+)?(?:-[a-zA-Z0-9]+)*$/, "=w544-h544-l90-rj");
      return clean;
    }
    if (clean.includes("i.ytimg.com/vi/")) {
      return clean
        .replace("/default.jpg", "/hqdefault.jpg")
        .replace("/mqdefault.jpg", "/hqdefault.jpg");
    }
    return clean;
  }
  const vid = String(videoId || "").trim();
  return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : "";
}

function getDirectMusicPlugin() {
  const cap = globalThis.Capacitor;
  const plugin = cap?.Plugins?.DirectMusic;
  if (!cap?.isNativePlatform?.() || !plugin) return null;
  if (typeof plugin.searchSongs !== "function" || typeof plugin.getAudioStream !== "function") return null;
  return plugin;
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

function mergeAbortSignals(...signals) {
  const valid = signals.filter(Boolean);
  if (!valid.length) return { signal: null, cleanup: () => {} };
  const ctrl = new AbortController();
  const listeners = [];
  const abortNow = () => {
    if (!ctrl.signal.aborted) ctrl.abort();
  };
  for (const sig of valid) {
    if (sig.aborted) {
      abortNow();
      return { signal: ctrl.signal, cleanup: () => {} };
    }
    sig.addEventListener("abort", abortNow, { once: true });
    listeners.push([sig, abortNow]);
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      for (const [sig, fn] of listeners) {
        try {
          sig.removeEventListener("abort", fn);
        } catch (_) {}
      }
    },
  };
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

export function buildInvidiousStreamUrls(host, vid, fmt) {
  const urls = [];
  const baseHost = String(host || "").replace(/\/$/, "");
  const rawUrl = String(fmt?.url || "").trim();
  const proxyLocalUrl =
    baseHost && vid && fmt?.itag
      ? `${baseHost}/latest_version?id=${encodeURIComponent(vid)}&itag=${encodeURIComponent(fmt.itag)}&local=true`
      : "";
  if (rawUrl && baseHost) {
    try {
      const u = new URL(rawUrl);
      if (u.origin === baseHost) {
        urls.push(rawUrl);
      } else if (u.pathname) {
        const sep = u.search.includes("?") ? "&" : "?";
        urls.push(`${baseHost}${u.pathname}${u.search}${sep}host=${encodeURIComponent(u.hostname)}`);
      }
    } catch (_) {}
  }
  if (proxyLocalUrl && !urls.includes(proxyLocalUrl)) {
    urls.push(proxyLocalUrl);
  }
  if (rawUrl && !urls.includes(rawUrl)) {
    urls.push(rawUrl);
  }
  return urls;
}

function getAudioFormatRank(mimeType = "", codec = "", format = "") {
  const label = `${mimeType} ${codec} ${format}`.toLowerCase();
  if (/audio\/mp4|mp4a|m4a|\baac\b/.test(label)) return 2;
  if (/audio\/webm|opus|\bwebm\b/.test(label)) return 1;
  return 0;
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

function formatResolveErrorReason(err) {
  const msg = String(err?.message || err || "").trim();
  const codeMatch = msg.match(/\b(403|404|410|429|500|502|503)\b/) || msg.match(/HTTP\s*(\d{3})/i);
  if (codeMatch) return `Error ${codeMatch[1]}`;
  if (/timeout|timed out|abort/i.test(msg)) return "Timeout";
  if (/LOGIN_REQUIRED|bot|Sign in/i.test(msg)) return "Bloqueado (bot check)";
  if (/network|fetch|resolve|connect/i.test(msg)) return "Sin conexion";
  if (/Sin stream|empty|No playable|missing streamingData/i.test(msg)) return "Sin stream";
  return msg ? msg.slice(0, 40) : "Sin stream";
}

export class NyxoCatalogService {
  constructor(db) {
    this.db = db;
    this._searchCache = new Map();
    this._suggestCache = new Map();
    this._streamUrlCache = new Map();
    this._resolvedTrackCache = new Map();
    this._inflightResolves = new Map();
    this._inflightStreamResolves = new Map();

    this._invidiousPool = [...DEFAULT_INVIDIOUS_INSTANCES];
    this._pipedPool = [...DEFAULT_PIPED_INSTANCES];
    this._fastestInvidious = getSessionCache("nyxo_fast_invidious");
    this._fastestPiped = getSessionCache("nyxo_fast_piped");
    this._deadInstances = new Map();
    this._instanceScores = getJsonLocalCache(INSTANCE_SCORE_STORAGE_KEY) || {};
    this._poolsRefreshed = false;
    this._poolRefreshPromise = null;
    this._lastResolveError = "";
  }

  warmUpPools() {
    if (getDirectMusicPlugin()) return;
    this._refreshPoolsInBackground();
    if (!this._fastestInvidious || this._isDead(this._fastestInvidious)) {
      this._racePool(
        this._invidiousPool,
        "_fastestInvidious",
        "nyxo_fast_invidious",
        async (host, signal) => {
          const v = await httpGetJson(`${host}/api/v1/videos/1N4Dm2AIEzc`, {}, HTTP_TIMEOUT_MS, {}, signal);
          return Array.isArray(v?.adaptiveFormats) && v.adaptiveFormats.length ? host : null;
        },
        3,
        false
      ).catch(() => {});
    }
    if (!this._fastestPiped || this._isDead(this._fastestPiped)) {
      this._racePool(
        this._pipedPool,
        "_fastestPiped",
        "nyxo_fast_piped",
        async (host, signal) => {
          const res = await httpGetJson(`${host}/search`, { q: "music", filter: "music_songs" }, HTTP_TIMEOUT_MS, {}, signal);
          const items = Array.isArray(res) ? res : res?.items;
          return Array.isArray(items) && items.length ? host : null;
        },
        3,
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
    this._recordHostHealth(host, false, HTTP_TIMEOUT_MS, true, "search");
    if (this._fastestInvidious === host) {
      this._fastestInvidious = null;
      setSessionCache("nyxo_fast_invidious", null);
    }
    if (this._fastestPiped === host) {
      this._fastestPiped = null;
      setSessionCache("nyxo_fast_piped", null);
    }
  }

  _recordHostHealth(host, ok, elapsedMs = 0, markCooldown = true, role = "search") {
    if (!host) return;
    const scoreKey = `${role}:${host}`;
    const prev = this._instanceScores[scoreKey] || { avgMs: 0, okCount: 0, failCount: 0, lastOkAt: 0, cooldownUntil: 0 };
    const next = { ...prev };
    if (ok) {
      const sample = Math.max(40, Math.min(HTTP_TIMEOUT_MS, Math.round(elapsedMs || 800)));
      next.avgMs = prev.avgMs > 0 ? Math.round(prev.avgMs * 0.4 + sample * 0.6) : sample;
      next.okCount = Math.min(999, (prev.okCount || 0) + 1);
      next.failCount = Math.max(0, Math.floor((prev.failCount || 0) * 0.5));
      next.lastOkAt = Date.now();
      next.cooldownUntil = 0;
      if (role === "search") this._deadInstances.delete(host);
    } else {
      next.failCount = Math.min(50, (prev.failCount || 0) + 1);
      if (markCooldown) {
        next.cooldownUntil = Date.now() + INSTANCE_COOLDOWN_MS;
        if (role === "search") this._deadInstances.set(host, next.cooldownUntil);
      }
    }
    this._instanceScores[scoreKey] = next;
    setJsonLocalCache(INSTANCE_SCORE_STORAGE_KEY, this._instanceScores);
  }

  _getHostRankScore(host, preferredHost = null, role = "search") {
    const now = Date.now();
    const st = this._instanceScores[`${role}:${host}`];
    const isDeadSearch = role === "search" && this._isDead(host);
    const inCooldown = isDeadSearch || (st?.cooldownUntil && st.cooldownUntil > now);
    if (inCooldown) {
      return 20000 + (st?.failCount || 1) * 1500;
    }
    let score = st?.okCount > 0 && st?.avgMs > 0 ? st.avgMs : 1800;
    score += (st?.failCount || 0) * 550;
    score -= Math.min(st?.okCount || 0, 6) * 75;
    if (preferredHost && host === preferredHost) {
      score -= 180;
    }
    return score;
  }

  _getRankedInstances(pool, preferredHost = null, role = "search") {
    const unique = [...new Set((pool || []).filter(Boolean))];
    return unique.sort((a, b) => this._getHostRankScore(a, preferredHost, role) - this._getHostRankScore(b, preferredHost, role));
  }

  _refreshPoolsInBackground() {
    if (this._poolsRefreshed || this._poolRefreshPromise) return;
    const isClearnetHttps = (uri) => {
      const s = String(uri || "").replace(/\/$/, "");
      return /^https:\/\/[a-z0-9.-]+$/i.test(s) && !/\.(onion|i2p|ygg)$/i.test(s) && !s.includes("-ygg.");
    };
    this._poolRefreshPromise = Promise.allSettled([
      httpGetJson(INVIDIOUS_REGISTRY_URL, {}, HTTP_TIMEOUT_MS).then((list) => {
        if (!Array.isArray(list)) return;
        const fresh = list
          .filter((row) => Array.isArray(row) && row[1]?.type === "https" && isClearnetHttps(row[1]?.uri) && row[1]?.api !== false)
          .map((row) => String(row[1].uri).replace(/\/$/, ""));
        this._invidiousPool = [...new Set([...this._invidiousPool, ...fresh])];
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
          .filter(isClearnetHttps);
        this._pipedPool = [...new Set([...this._pipedPool, ...fresh])];
      }),
    ]).finally(() => {
      this._poolsRefreshed = true;
      this._poolRefreshPromise = null;
    });
  }

  async _racePool(pool, cacheProp, storageKey, workerFn, maxParallel = 3, markDeadOnFail = true, externalSignal = null) {
    if (externalSignal?.aborted) return null;
    this._refreshPoolsInBackground();

    const preferred = this[cacheProp];
    const ranked = this._getRankedInstances(pool, preferred, "search");
    const active = ranked.filter((h) => !this._isDead(h));
    const ordered = active.length ? active : ranked;
    if (!ordered.length) return null;

    const batchSize = Math.min(3, Math.max(2, Number(maxParallel) || 3));
    const candidates = ordered.slice(0, batchSize);
    const raceCtrl = new AbortController();
    const { signal: compositeSignal, cleanup } = mergeAbortSignals(raceCtrl.signal, externalSignal);
    let settled = false;
    try {
      const winner = await Promise.any(
        candidates.map(async (host) => {
          const t0 = Date.now();
          try {
            const data = await workerFn(host, compositeSignal);
            if (data == null) throw new Error("Empty result");
            const elapsed = Date.now() - t0;
            this._recordHostHealth(host, true, elapsed, false, "search");
            if (!settled) {
              settled = true;
              raceCtrl.abort();
            }
            return { host, data, elapsed };
          } catch (err) {
            if (!settled && !externalSignal?.aborted && err?.name !== "AbortError") {
              this._recordHostHealth(host, false, Date.now() - t0, markDeadOnFail, "search");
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
    } finally {
      cleanup();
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

  async searchInvidious(query = "", limit = 12, opts = {}) {
    const clean = query.trim();
    if (!clean || opts?.signal?.aborted) return [];
    const winner = await this._racePool(
      this._invidiousPool,
      "_fastestInvidious",
      "nyxo_fast_invidious",
      async (host, signal) => {
        const list = await httpGetJson(
          `${host}/api/v1/search`,
          { q: clean, type: "video" },
          opts?.timeoutMs || SEARCH_TIMEOUT_MS,
          {},
          signal
        );
        if (!Array.isArray(list) || !list.length) return null;
        return list;
      },
      opts?.maxParallel || 3,
      true,
      opts?.signal || null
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
        rawChannel: String(item.author || ""),
        isVerifiedChannel: Boolean(item.authorVerified),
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

  async searchPipedFast(query = "", limit = 12, opts = {}) {
    const clean = query.trim();
    if (!clean || opts?.signal?.aborted) return [];
    const winner = await this._racePool(
      this._pipedPool,
      "_fastestPiped",
      "nyxo_fast_piped",
      async (host, signal) => {
        const res = await httpGetJson(
          `${host}/search`,
          { q: clean, filter: "music_songs" },
          opts?.timeoutMs || SEARCH_TIMEOUT_MS,
          {},
          signal
        );
        const items = Array.isArray(res) ? res : res?.items;
        if (!Array.isArray(items) || !items.length) return null;
        return items;
      },
      opts?.maxParallel || 3,
      true,
      opts?.signal || null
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
        rawChannel: String(it.uploaderName || ""),
        isVerifiedChannel: Boolean(it.uploaderVerified),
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

  // --- 0. Plugin nativo DirectMusic (YouTube Music InnerTube directo en Android) ---

  async searchDirectMusic(query = "", limit = 20, opts = {}) {
    const clean = String(query || "").trim();
    const plugin = getDirectMusicPlugin();
    if (!clean || !plugin || opts?.signal?.aborted) return [];

    let timer;
    let onAbort;
    const timeoutMs = Math.max(1200, Number(opts?.timeoutMs || 4500));
    try {
      const reqPromise = plugin.searchSongs({ query: clean, limit });
      const guardPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("DirectMusic search timeout")), timeoutMs);
        if (opts?.signal) {
          onAbort = () => reject(createAbortError());
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      const res = await Promise.race([reqPromise, guardPromise]);
      if (opts?.signal?.aborted) return [];
      const rawList = Array.isArray(res?.tracks) ? res.tracks : [];
      const wantsAltered = hasAlteredQueryIntent(clean);
      const out = [];
      for (const item of rawList) {
        const vid = String(item?.videoId || "").trim();
        if (!vid) continue;
        const dur = Number(item?.durationSeconds || item?.duration || 0);
        if (dur > 0 && dur < 35) continue;
        const title = String(item?.title || "Sin titulo").trim();
        const artist = String(item?.artist || "Artista").trim();
        const albumName = String(item?.album || "").trim();
        const row = {
          id: `yt:${vid}`,
          videoId: vid,
          title,
          artist,
          rawTitle: title,
          rawChannel: artist,
          isVerifiedChannel: true,
          isOfficialCatalogMatch: true,
          album: albumName ? `${albumName} · YouTube Music` : "YouTube Music",
          genre: "Musica",
          duration: dur,
          catalogDuration: dur,
          source: "ytmusic",
          remoteId: vid,
          streamUrl: "",
          coverUrl: normalizeCoverUrl(item?.coverUrl, vid),
          isLive: false,
          isFullTrack: true,
          isPreview: false,
        };
        if (!wantsAltered && isAlteredVersion(row)) continue;
        out.push(row);
        if (out.length >= limit) break;
      }
      return out;
    } catch (err) {
      if (err?.name === "AbortError" || opts?.signal?.aborted) throw createAbortError();
      return [];
    } finally {
      clearTimeout(timer);
      if (opts?.signal && onAbort) opts.signal.removeEventListener("abort", onAbort);
    }
  }

  // --- Resolucion de stream de audio real (>60s) para un videoId (DirectMusic InnerTube o respaldo Piped/Invidious) ---

  async resolveYoutubeAudioUrl(videoId, opts = {}) {
    const vid = String(videoId || "").trim();
    const externalSignal = opts?.signal || null;
    if (!vid || externalSignal?.aborted) return null;

    const expectedDuration = Number(opts?.expectedDuration || 0);
    const hasExpected = expectedDuration >= MIN_FULL_DURATION_SEC;

    if (!opts.verifyFormats) {
      const cached = this._streamUrlCache.get(vid);
      if (cached && cached.exp > Date.now()) {
        const cDur = Number(cached.info?.duration || 0);
        if (hasExpected && (!cDur || Math.abs(cDur - expectedDuration) > MAX_DURATION_DIFF_SEC)) {
          // Invalidar automaticamente URL en cache cuya duracion no coincide con la del catalogo
          this._streamUrlCache.delete(vid);
        } else {
          return cached.info;
        }
      }
      if (!opts.isPrefetch) {
        const inflight = this._inflightStreamResolves.get(vid);
        if (inflight) return inflight;
      }
    }

    const runResolve = async () => {
      if (externalSignal?.aborted) return null;
      this._lastResolveError = "";
      let lastDirectReason = "";

      const excludedHosts = new Set((opts.excludeHosts || []).filter(Boolean));
      const directPlugin = getDirectMusicPlugin();
      const skipDirect =
        opts.skipDirectPlugin ||
        [...excludedHosts].some((h) => String(h).startsWith("ytmusic_direct"));

      if (directPlugin && !skipDirect) {
        let onAbort;
        let timer;
        try {
          const reqPromise = directPlugin.getAudioStream({
            videoId: vid,
            forceRefresh: Boolean(opts.verifyFormats),
          });
          const guardPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Timeout")), 8500);
            if (externalSignal) {
              onAbort = () => reject(createAbortError());
              externalSignal.addEventListener("abort", onAbort, { once: true });
            }
          });
          const res = await Promise.race([reqPromise, guardPromise]);
          if (externalSignal?.aborted) return null;
          const dur = Number(res?.duration || 0);
          const durOk = !hasExpected || !dur || Math.abs(dur - expectedDuration) <= MAX_DURATION_DIFF_SEC;
          if (res?.url && durOk && (dur === 0 || dur >= MIN_FULL_DURATION_SEC)) {
            const winner = {
              url: res.url,
              streamUserAgent: res.userAgent || "",
              altUrls: Array.isArray(res.altUrls) ? res.altUrls : [],
              duration: dur || expectedDuration,
              source: "ytmusic",
              host: res.host || "ytmusic_direct",
              coverUrl: normalizeCoverUrl(res.coverUrl, vid),
            };
            this._streamUrlCache.set(vid, { exp: Date.now() + STREAM_CACHE_TTL_MS, info: winner });
            return winner;
          }
          lastDirectReason = "Sin stream";
        } catch (err) {
          if (externalSignal?.aborted || err?.name === "AbortError") return null;
          lastDirectReason = formatResolveErrorReason(err);
        } finally {
          clearTimeout(timer);
          if (externalSignal && onAbort) externalSignal.removeEventListener("abort", onAbort);
        }
      }

      this._refreshPoolsInBackground();

      const tStart = Date.now();
      const maxBudgetMs = Math.max(HTTP_TIMEOUT_MS, Number(opts.maxTimeoutMs || TOTAL_RESOLVE_TIMEOUT_MS));
      const invRanked = this._getRankedInstances(this._invidiousPool, this._fastestInvidious, "stream");
      const pipedRanked = this._getRankedInstances(this._pipedPool, this._fastestPiped, "stream");

      const nowMs = Date.now();
      const pickPool = (ranked, count, alreadyTried, includeCooldown = false) => {
        const fresh = ranked.filter((h) => {
          if (alreadyTried.has(h) || excludedHosts.has(h)) return false;
          if (!includeCooldown && (this._instanceScores[`stream:${h}`]?.cooldownUntil || 0) > nowMs) return false;
          return true;
        });
        if (fresh.length >= count) return fresh.slice(0, count);
        const relaxed = ranked.filter((h) => !alreadyTried.has(h) && !excludedHosts.has(h));
        return (fresh.length ? [...new Set([...fresh, ...relaxed])] : relaxed).slice(0, count);
      };

      const triedHosts = new Set();
      const selectWaveTasks = (maxTasks, includeCooldown = false) => {
        const invSlice = pickPool(invRanked, Math.min(2, maxTasks), triedHosts, includeCooldown);
        const pipedSlice = pickPool(pipedRanked, Math.max(1, maxTasks - invSlice.length), triedHosts, includeCooldown);
        const picked = [
          ...invSlice.map((host) => ({ type: "invidious", host })),
          ...pipedSlice.map((host) => ({ type: "piped", host })),
        ];
        if (picked.length < maxTasks) {
          const usedNow = new Set(picked.map((t) => t.host));
          const extra = [
            ...invRanked.map((host) => ({ type: "invidious", host })),
            ...pipedRanked.map((host) => ({ type: "piped", host })),
          ].filter((t) => !triedHosts.has(t.host) && !excludedHosts.has(t.host) && !usedNow.has(t.host));
          for (const t of extra) {
            if (picked.length >= maxTasks) break;
            picked.push(t);
            usedNow.add(t.host);
          }
        }
        picked.forEach((t) => triedHosts.add(t.host));
        return picked.slice(0, maxTasks);
      };

      const runWave = async (waveTasks, waveTimeoutMs) => {
        if (!waveTasks.length || externalSignal?.aborted) return null;
        const raceCtrl = new AbortController();
        const { signal: workerSignal, cleanup } = mergeAbortSignals(raceCtrl.signal, externalSignal);
        let settled = false;
        const probeTimeoutMs = Math.min(2200, Math.max(1000, waveTimeoutMs - 600));

        const probeInvidiousHost = async (host) => {
          const t0 = Date.now();
          try {
            const video = await httpGetJson(
              `${host}/api/v1/videos/${encodeURIComponent(vid)}`,
              {},
              waveTimeoutMs,
              {},
              workerSignal
            );
            const dur = Number(video?.lengthSeconds || 0);
            if (dur > 0 && dur < MIN_FULL_DURATION_SEC) throw new Error("Too short");
            if (hasExpected && (!dur || Math.abs(dur - expectedDuration) > MAX_DURATION_DIFF_SEC)) {
              throw new Error("Duration mismatch");
            }

            const adaptive = (video?.adaptiveFormats || []).filter((f) => {
              const mime = String(f?.type || "").toLowerCase();
              return mime.startsWith("audio/") && !mime.includes("video/") && (f.url || f.itag);
            });
            const muxedStreams = (video?.formatStreams || []).filter((f) => {
              const mime = String(f?.type || "").toLowerCase();
              return !mime.includes("video-only") && (f.url || f.itag);
            });

            const itagOrder = [140, 139, 251, 250, 249];
            const sortFormats = (list) =>
              [...list].sort((a, b) => {
                const rankDiff = getAudioFormatRank(b.type) - getAudioFormatRank(a.type);
                if (rankDiff !== 0) return rankDiff;
                const ai = itagOrder.indexOf(Number(a.itag));
                const bi = itagOrder.indexOf(Number(b.itag));
                if (ai !== -1 || bi !== -1) {
                  if (ai === -1) return 1;
                  if (bi === -1) return -1;
                  return ai - bi;
                }
                return Number(b.bitrate || 0) - Number(a.bitrate || 0);
              });

            const rankedFormats = [...sortFormats(adaptive), ...sortFormats(muxedStreams)];
            const seenUrls = new Set();
            const candidates = [];
            for (const fmt of rankedFormats) {
              for (const candidateUrl of buildInvidiousStreamUrls(host, vid, fmt)) {
                if (!candidateUrl || seenUrls.has(candidateUrl)) continue;
                seenUrls.add(candidateUrl);
                candidates.push(candidateUrl);
                if (candidates.length >= 6) break;
              }
              if (candidates.length >= 6) break;
            }

            for (let i = 0; i < Math.min(candidates.length, 4); i++) {
              const url = candidates[i];
              if (workerSignal?.aborted) throw createAbortError();
              if (await probeAudioStreamUrl(url, probeTimeoutMs, workerSignal)) {
                this._recordHostHealth(host, true, Date.now() - t0, false, "stream");
                this._fastestInvidious = host;
                setSessionCache("nyxo_fast_invidious", host);
                if (!settled) {
                  settled = true;
                  raceCtrl.abort();
                }
                return {
                  url,
                  altUrls: candidates.slice(i + 1),
                  duration: dur,
                  source: "invidious",
                  host,
                };
              }
            }
            throw new Error("No playable invidious candidate");
          } catch (err) {
            if (!settled && !externalSignal?.aborted && err?.name !== "AbortError") {
              const isDeadCode = /HTTP (40[13]|500)|Timeout|fetch|network/i.test(String(err?.message || ""));
              this._recordHostHealth(host, false, Date.now() - t0, isDeadCode, "stream");
            }
            throw err;
          }
        };

        const probePipedHost = async (host) => {
          const t0 = Date.now();
          try {
            const streamData = await httpGetJson(
              `${host}/streams/${encodeURIComponent(vid)}`,
              {},
              waveTimeoutMs,
              {},
              workerSignal
            );
            const dur = Number(streamData?.duration || 0);
            if (dur > 0 && dur < MIN_FULL_DURATION_SEC) throw new Error("Empty or short");
            if (hasExpected && (!dur || Math.abs(dur - expectedDuration) > MAX_DURATION_DIFF_SEC)) {
              throw new Error("Duration mismatch");
            }
            const audioList = (streamData?.audioStreams || []).filter(
              (a) => a && a.url && !a.videoOnly && (Number(a.bitrate || 0) > 0 || a.itag)
            );
            if (!audioList.length) throw new Error("Empty audioStreams");

            audioList.sort((a, b) => {
              const rankDiff = getAudioFormatRank(b.mimeType, b.codec, b.format) - getAudioFormatRank(a.mimeType, a.codec, a.format);
              if (rankDiff !== 0) return rankDiff;
              return Number(b.bitrate || 0) - Number(a.bitrate || 0);
            });

            const baseHost = String(host || "").replace(/\/$/, "");
            const seenUrls = new Set();
            const candidates = [];
            for (const a of audioList) {
              const rawUrl = String(a.url || "").trim();
              if (rawUrl && !seenUrls.has(rawUrl)) {
                seenUrls.add(rawUrl);
                candidates.push(rawUrl);
              }
              const altProxy = String(a.proxyUrl || "").trim();
              if (altProxy && !seenUrls.has(altProxy)) {
                seenUrls.add(altProxy);
                candidates.push(altProxy.startsWith("http") ? altProxy : `${baseHost}${altProxy.startsWith("/") ? "" : "/"}${altProxy}`);
              }
              if (candidates.length >= 6) break;
            }

            for (let i = 0; i < Math.min(candidates.length, 3); i++) {
              const url = candidates[i];
              if (workerSignal?.aborted) throw createAbortError();
              if (await probeAudioStreamUrl(url, probeTimeoutMs, workerSignal)) {
                this._recordHostHealth(host, true, Date.now() - t0, false, "stream");
                this._fastestPiped = host;
                setSessionCache("nyxo_fast_piped", host);
                if (!settled) {
                  settled = true;
                  raceCtrl.abort();
                }
                return {
                  url,
                  altUrls: candidates.slice(i + 1),
                  duration: dur,
                  source: "piped",
                  host,
                };
              }
            }
            throw new Error("No playable piped candidate");
          } catch (err) {
            if (!settled && !externalSignal?.aborted && err?.name !== "AbortError") {
              const isDeadCode = /HTTP (40[13]|500)|Timeout|fetch|network/i.test(String(err?.message || ""));
              this._recordHostHealth(host, false, Date.now() - t0, isDeadCode, "stream");
            }
            throw err;
          }
        };

        try {
          return await Promise.any(
            waveTasks.map((t) => (t.type === "invidious" ? probeInvidiousHost(t.host) : probePipedHost(t.host)))
          );
        } catch (_) {
          return null;
        } finally {
          cleanup();
        }
      };

      // Oleada 1: hasta 3 instancias mas rapidas en paralelo (timeout estricto 3.5s)
      const wave1Tasks = selectWaveTasks(3, false);
      let winner = await runWave(wave1Tasks, HTTP_TIMEOUT_MS);

      // Oleada 2 de respaldo: hasta 2 servidores adicionales sin exceder ~7s totales
      if (!winner && !externalSignal?.aborted) {
        const remainingMs = maxBudgetMs - (Date.now() - tStart);
        if (remainingMs >= 1200) {
          const wave2Tasks = selectWaveTasks(2, true);
          if (wave2Tasks.length) {
            winner = await runWave(wave2Tasks, Math.min(HTTP_TIMEOUT_MS, remainingMs));
          }
        }
      }

      if (winner?.url) {
        this._streamUrlCache.set(vid, { exp: Date.now() + STREAM_CACHE_TTL_MS, info: winner });
        return winner;
      }
      this._lastResolveError = lastDirectReason || "Sin stream";
      return null;
    };

    if (opts.verifyFormats || opts.isPrefetch) {
      return runResolve();
    }
    const job = runResolve().finally(() => {
      if (this._inflightStreamResolves.get(vid) === job) {
        this._inflightStreamResolves.delete(vid);
      }
    });
    this._inflightStreamResolves.set(vid, job);
    return job;
  }

  invalidateStreamCache(track) {
    if (!track) return;
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    if (vid) {
      const old = this._streamUrlCache.get(vid);
      if (old?.info?.host && String(old.info.host).startsWith("http")) this._markDead(old.info.host);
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
      rawChannel: uploader,
      isVerifiedChannel: Boolean(user.is_verified),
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

  getCachedFullTrack(track) {
    if (!track || track.isLive || track.hasOfflineBlob || track.source === "local") return null;
    if (track.streamUrl && !track.isPreview && (Number(track.duration || 0) >= MIN_FULL_DURATION_SEC || track.source === "audius" || track.source === "archive")) {
      return { ...track, _usedCachedStream: true };
    }
    const refDur = Number(
      track.catalogDuration || (Number(track.duration) >= MIN_FULL_DURATION_SEC ? track.duration : 0) || 0
    );
    const cached = this._resolvedTrackCache.get(track.id);
    if (cached && cached.exp > Date.now()) {
      const cDur = Number(cached.patch?.duration || 0);
      const durBad = refDur >= MIN_FULL_DURATION_SEC && (!cDur || Math.abs(cDur - refDur) > MAX_DURATION_DIFF_SEC);
      if (!durBad) {
        return { ...track, ...cached.patch, isPreview: false, isFullTrack: true, _usedCachedStream: true };
      }
      this._resolvedTrackCache.delete(track.id);
    }
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    if (vid) {
      const sCached = this._streamUrlCache.get(vid);
      if (sCached && sCached.exp > Date.now() && sCached.info?.url) {
        const sDur = Number(sCached.info.duration || track.duration || 0);
        const durBad = refDur >= MIN_FULL_DURATION_SEC && (!sDur || Math.abs(sDur - refDur) > MAX_DURATION_DIFF_SEC);
        if (!durBad) {
          return {
            ...track,
            videoId: vid,
            streamUrl: sCached.info.url,
            streamUserAgent: sCached.info.streamUserAgent || "",
            _altUrls: sCached.info.altUrls || [],
            streamHost: sCached.info.host || "",
            duration: sDur >= MIN_FULL_DURATION_SEC ? sDur : refDur,
            catalogDuration: refDur || sDur,
            source: sCached.info.source || track.source,
            isPreview: false,
            isFullTrack: true,
            _usedCachedStream: true,
          };
        }
        this._streamUrlCache.delete(vid);
      }
    }
    return null;
  }

  async preResolveTrack(track, opts = {}) {
    if (!track || track.isLive || track.hasOfflineBlob || track.source === "local") return null;
    if (opts?.signal?.aborted) return null;
    try {
      return await this.resolveFullTrack(track, { ...opts, isPrefetch: true });
    } catch (_) {
      return null;
    }
  }

  async resolveFullTrack(track, opts = {}) {
    if (!track || track.isLive || track.hasOfflineBlob || track.source === "local") {
      return track;
    }
    const externalSignal = opts?.signal || null;
    if (externalSignal?.aborted) return null;

    const excludedSet = new Set((track._excludeVideoIds || []).filter(Boolean));
    const refDur = Number(
      track.catalogDuration ||
        (Number(track.duration) >= MIN_FULL_DURATION_SEC ? track.duration : 0) ||
        0
    );
    const skipCache = Boolean(track._verifyFormats || track._allowRescue || opts?.allowRescueSearch || excludedSet.size > 0);
    if (!skipCache) {
      const cached = this._resolvedTrackCache.get(track.id);
      if (cached && cached.exp > Date.now()) {
        const cachedDur = Number(cached.patch?.duration || 0);
        const durBad =
          refDur >= MIN_FULL_DURATION_SEC &&
          (!cachedDur || Math.abs(cachedDur - refDur) > MAX_DURATION_DIFF_SEC);
        if (durBad) {
          this._resolvedTrackCache.delete(track.id);
          if (cached.patch?.videoId) this._streamUrlCache.delete(cached.patch.videoId);
        } else {
          return { ...track, ...cached.patch, isPreview: false, isFullTrack: true, _usedCachedStream: true };
        }
      }
    }

    if (skipCache || opts?.isPrefetch) {
      return this._resolveFullTrackImpl(track, opts);
    }

    const existingPromise = this._inflightResolves.get(track.id);
    if (existingPromise) {
      return existingPromise;
    }

    const job = this._resolveFullTrackImpl(track, opts).finally(() => {
      if (this._inflightResolves.get(track.id) === job) {
        this._inflightResolves.delete(track.id);
      }
    });
    this._inflightResolves.set(track.id, job);
    return job;
  }

  async _resolveFullTrackImpl(track, opts = {}) {
    const externalSignal = opts?.signal || null;
    if (externalSignal?.aborted) return null;
    const isPrefetch = Boolean(opts?.isPrefetch);
    const verifyFormats = Boolean(track._verifyFormats);
    const excludedSet = new Set((track._excludeVideoIds || []).filter(Boolean));
    const refDur = Number(
      track.catalogDuration ||
        (Number(track.duration) >= MIN_FULL_DURATION_SEC ? track.duration : 0) ||
        0
    );
    const hasRefDur = refDur >= MIN_FULL_DURATION_SEC;
    const isCommercialCatalog = Boolean(
      track.source === "itunes" ||
        track.source === "deezer" ||
        track.isPreview ||
        (hasRefDur && track.source !== "audius" && track.source !== "archive")
    );

    // 1. Si ya tenemos videoId (DirectMusic / Piped / Invidious): resolver stream directo sin segunda busqueda
    const vid = track.videoId || (String(track.id || "").startsWith("yt:") ? track.id.slice(3) : "");
    const allowRescue = Boolean(opts?.allowRescueSearch || track._allowRescue);
    if (vid && !excludedSet.has(vid) && (!track.streamUrl || track.source === "ytmusic" || track.source === "invidious" || track.source === "piped")) {
      const info = await this.resolveYoutubeAudioUrl(vid, {
        verifyFormats,
        excludeHosts: track._excludeHosts || [],
        expectedDuration: refDur,
        knownVideoDuration: Number(track.duration || 0),
        signal: externalSignal,
        isPrefetch,
      });
      if (externalSignal?.aborted) return null;
      if (info?.url) {
        const finalDur = Number(info.duration || track.duration || 0);
        const durOk = !hasRefDur || (finalDur >= MIN_FULL_DURATION_SEC && Math.abs(finalDur - refDur) <= MAX_DURATION_DIFF_SEC);
        if (durOk) {
          const patch = {
            videoId: vid,
            coverUrl: normalizeCoverUrl(track.coverUrl || info.coverUrl || "", vid),
            streamUrl: info.url,
            streamUserAgent: info.streamUserAgent || "",
            _altUrls: info.altUrls || [],
            streamHost: info.host || "",
            duration: finalDur >= MIN_FULL_DURATION_SEC ? finalDur : refDur,
            catalogDuration: refDur || finalDur,
            source: info.source || track.source,
            album: String(track.album || "Completa").replace(/\s*·\s*Preview 30s/i, " · Completa"),
            isPreview: false,
            isFullTrack: true,
          };
          this._resolvedTrackCache.set(track.id, { exp: Date.now() + STREAM_CACHE_TTL_MS, patch });
          return { ...track, ...patch };
        }
        this._streamUrlCache.delete(vid);
      }
      // En reproduccion normal con videoId no disparar segunda busqueda; solo rescate automatico si fallo en todos los servidores
      if (!allowRescue) return null;
      excludedSet.add(vid);
    }

    // 2. Ya es pista completa directa (ej. Audius / Archive >= 60s) no comercial ni excluida
    if (
      !allowRescue &&
      !isCommercialCatalog &&
      track.streamUrl &&
      !track.isPreview &&
      (Number(track.duration || 0) >= MIN_FULL_DURATION_SEC || track.source === "audius" || track.source === "archive")
    ) {
      return track;
    }

    // 3. Evaluacion en una sola pasada + carrera paralela (o busqueda rapida de rescate cuando allowRescue = true)
    const primaryArtist = String(track.artist || "")
      .replace(/\(.*?\)/g, "")
      .split(/,|&|feat\.|ft\.| x /i)[0]
      .trim();
    const hasArtist = Boolean(primaryArtist && !["artista", "nyxo", "vyncloud", "artistas"].includes(primaryArtist.toLowerCase()));
    const cleanTitle = stripTitleVariants(track.title);
    const rawAlbum = String(track.album || "")
      .replace(/\s*·\s*(Completa|Preview 30s)$/i, "")
      .trim();
    const cleanAlbum =
      rawAlbum &&
      !/cat[aá]logo oficial|audius|piped|invidious|single|completa/i.test(rawAlbum) &&
      normalizeText(rawAlbum) !== normalizeText(cleanTitle)
        ? rawAlbum
        : "";

    const queries = [];
    const pushQ = (q) => {
      const cq = String(q || "").replace(/\s+/g, " ").trim();
      if (cq && !queries.includes(cq)) queries.push(cq);
    };
    pushQ(hasArtist ? `${primaryArtist} ${cleanTitle}` : cleanTitle);
    if (!allowRescue) {
      if (cleanAlbum) pushQ(hasArtist ? `${primaryArtist} ${cleanTitle} ${cleanAlbum}` : `${cleanTitle} ${cleanAlbum}`);
      pushQ(hasArtist ? `${primaryArtist} ${cleanTitle} Official Audio` : `${cleanTitle} Official Audio`);
    }

    const wantsAltered = hasAlteredQueryIntent(track.title);
    const titleTokens = getQueryTokens(cleanTitle);
    const artistTokens = hasArtist ? getQueryTokens(primaryArtist).filter((t) => t.length >= 3) : [];

    const resolveBatch = async (list, q, batchSignal) => {
      // Una sola pasada evaluando titulo, artista, anti-remix, canal oficial y duracion (±15s)
      const ranked = [];
      for (const c of list || []) {
        if (!c || (c.videoId && excludedSet.has(c.videoId))) continue;
        const cDur = Number(c.duration || 0);
        if (cDur < MIN_FULL_DURATION_SEC) continue;
        if (hasRefDur && Math.abs(cDur - refDur) > MAX_DURATION_DIFF_SEC) continue;
        if (!wantsAltered && isAlteredVersion(c)) continue;
        const candHay = normalizeText(`${c.rawTitle || ""} ${c.title || ""} ${c.artist || ""} ${c.rawChannel || ""}`);
        if (titleTokens.length && !titleTokens.some((tok) => candHay.includes(tok))) continue;
        if (artistTokens.length && !artistTokens.some((tok) => candHay.includes(tok))) continue;

        let sc = scoreTrackRelevance(c, q);
        if (isOfficialMusicResult(c, primaryArtist)) sc += 120;
        if (hasRefDur) {
          const diff = Math.abs(cDur - refDur);
          sc += Math.max(0, 30 - diff * 2);
        }
        ranked.push({ c, sc });
      }
      if (!ranked.length) throw new Error("No official candidate");
      ranked.sort((a, b) => b.sc - a.sc);

      for (const { c: cand } of ranked.slice(0, 2)) {
        if (batchSignal?.aborted) throw createAbortError();
        let finalStreamUrl = cand.streamUrl;
        let finalUserAgent = "";
        let finalAltUrls = [];
        let finalHost = "";
        let finalDuration = Number(cand.duration || 0);
        if (!finalStreamUrl && cand.videoId) {
          const info = await this.resolveYoutubeAudioUrl(cand.videoId, {
            verifyFormats,
            excludeHosts: track._excludeHosts || [],
            expectedDuration: refDur,
            knownVideoDuration: Number(cand.duration || 0),
            signal: batchSignal,
            isPrefetch,
          });
          finalStreamUrl = info?.url || "";
          finalUserAgent = info?.streamUserAgent || "";
          finalAltUrls = info?.altUrls || [];
          finalHost = info?.host || "";
          if (info?.duration >= MIN_FULL_DURATION_SEC) finalDuration = Number(info.duration);
        }
        const durMatches = !hasRefDur || (finalDuration >= MIN_FULL_DURATION_SEC && Math.abs(finalDuration - refDur) <= MAX_DURATION_DIFF_SEC);
        if (!durMatches) {
          if (cand.videoId) this._streamUrlCache.delete(cand.videoId);
          continue;
        }
        if (finalStreamUrl && (finalDuration === 0 || finalDuration >= MIN_FULL_DURATION_SEC)) {
          // Conservar SIEMPRE titulo, artista y caratula originales del resultado
          const patch = {
            title: track.title,
            artist: track.artist,
            coverUrl: normalizeCoverUrl(track.coverUrl || cand.coverUrl || "", cand.videoId || track.videoId || ""),
            videoId: cand.videoId || track.videoId || "",
            streamUrl: finalStreamUrl,
            streamUserAgent: finalUserAgent,
            _altUrls: finalAltUrls,
            streamHost: finalHost,
            duration: finalDuration || refDur || track.duration,
            catalogDuration: refDur || finalDuration,
            source: cand.source,
            remoteId: cand.remoteId || cand.videoId || track.remoteId,
            album: track.album && !/preview/i.test(track.album) ? `${track.album} · Completa` : "Completa",
            isPreview: false,
            isFullTrack: true,
          };
          this._resolvedTrackCache.set(track.id, { exp: Date.now() + STREAM_CACHE_TTL_MS, patch });
          return { ...track, ...patch };
        }
      }
      throw new Error("No resolved full stream");
    };

    for (const q of queries) {
      if (externalSignal?.aborted) return null;
      const queryCtrl = new AbortController();
      const { signal: qSignal, cleanup } = mergeAbortSignals(queryCtrl.signal, externalSignal);
      try {
        const racers = [
          this.searchPipedFast(q, 8, { signal: qSignal, maxParallel: 2 }).then((list) => resolveBatch(list, q, qSignal)),
          this.searchInvidious(q, 8, { signal: qSignal, maxParallel: 2 }).then((list) => resolveBatch(list, q, qSignal)),
        ];
        if (getDirectMusicPlugin()) {
          racers.unshift(
            this.searchDirectMusic(q, 6, { signal: qSignal }).then((list) => resolveBatch(list, q, qSignal))
          );
        }
        // No usar remixes de Audius como respaldo para canciones comerciales de catalogo
        if (!isCommercialCatalog) {
          racers.push(this.searchAudius(q, "Todos", 6).then((list) => resolveBatch(list, q, qSignal)));
        }
        const won = await Promise.any(racers);
        queryCtrl.abort();
        return won;
      } catch (_) {
      } finally {
        cleanup();
      }
    }

    return null;
  }

  // --- Buscador Hibrido Unificado (alineado con sugerencias + canales oficiales) ---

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

    // En Android, usar DirectMusic (YouTube Music WEB_REMIX oficial) como buscador principal por defecto
    if (getDirectMusicPlugin()) {
      const directItems = await this.searchDirectMusic(clean, Math.min(25, limit));
      if (directItems.length) {
        const sliced = directItems.slice(0, limit);
        this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items: sliced });
        return this._enrich(sliced);
      }
    }

    const [invRes, pipRes, audRes, dzRes, itRes, archRes] = await Promise.allSettled([
      this.searchInvidious(clean, 14, { timeoutMs: SEARCH_TIMEOUT_MS }),
      this.searchPipedFast(clean, 14, { timeoutMs: SEARCH_TIMEOUT_MS }),
      this.searchAudius(clean, "Todos", 10),
      this.searchDeezer(clean, 8, { timeoutMs: SEARCH_TIMEOUT_MS }),
      this.searchItunes(clean, 8, { timeoutMs: SEARCH_TIMEOUT_MS }),
      this.searchArchiveMusic(clean, 5),
    ]);

    const inv = invRes.status === "fulfilled" ? invRes.value : [];
    const pip = pipRes.status === "fulfilled" ? pipRes.value : [];
    const aud = audRes.status === "fulfilled" ? audRes.value : [];
    const dz = dzRes.status === "fulfilled" ? dzRes.value : [];
    const it = itRes.status === "fulfilled" ? itRes.value : [];
    const arch = archRes.status === "fulfilled" ? archRes.value : [];

    const wantsAltered = hasAlteredQueryIntent(clean);
    const getArtistSig = (artist) => getQueryTokens(artist)[0] || normalizeText(artist);

    // Priorizar metadatos oficiales alineados con getLiveSuggestions (Deezer + iTunes)
    const rawOfficial = [...dz, ...it];
    const cleanOfficial = wantsAltered ? rawOfficial : rawOfficial.filter((t) => !isAlteredVersion(t));
    const officialSeen = new Set();
    const officialRanked = (cleanOfficial.length ? cleanOfficial : rawOfficial)
      .map((m) => ({ m, sc: scoreTrackRelevance(m, clean) }))
      .sort((a, b) => b.sc - a.sc)
      .map((x) => x.m)
      .filter((m) => {
        const k = `${normalizeText(stripTitleVariants(m.title))}::${getArtistSig(m.artist)}`;
        if (officialSeen.has(k)) return false;
        officialSeen.add(k);
        return true;
      })
      .map((m, idx) => ({
        ...m,
        catalogDuration: m.duration || 0,
        catalogPriority: Math.max(25, 115 - idx * 14),
      }));

    const findMatchingOfficial = (fullTrack) => {
      const ft = normalizeText(stripTitleVariants(fullTrack.title));
      const faTokens = getQueryTokens(fullTrack.artist);
      if (!ft || !faTokens.length) return null;
      return officialRanked.find((m) => {
        const mt = normalizeText(stripTitleVariants(m.title));
        const maTokens = getQueryTokens(m.artist);
        if (!mt || !maTokens.length) return false;
        const titleMatches = ft === mt || ft.includes(mt) || mt.includes(ft);
        if (!titleMatches) return false;
        const artistMatches = maTokens.some((tok) => tok.length >= 3 && faTokens.includes(tok));
        if (!artistMatches) return false;
        if (m.duration >= MIN_FULL_DURATION_SEC && fullTrack.duration >= MIN_FULL_DURATION_SEC) {
          if (Math.abs(fullTrack.duration - m.duration) > MAX_DURATION_DIFF_SEC) return false;
        }
        return true;
      });
    };

    const fullPoolRaw = [...pip, ...inv, ...(officialRanked.length && !wantsAltered ? aud.filter((t) => t.isVerifiedChannel) : aud), ...arch];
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
          catalogDuration: off.duration || t.duration,
          catalogPriority: off.catalogPriority,
          isOfficialCatalogMatch: true,
          isFullTrack: true,
          isPreview: false,
        };
      }
      return t;
    });

    const hasFullMatches = fullPool.length > 0;
    // Priorizar resultados con videoId / stream completo directo para reproducir sin segunda busqueda
    const rawCombined = hasFullMatches ? fullPool : officialRanked;
    const cleanCombined = wantsAltered ? rawCombined : rawCombined.filter((t) => !isAlteredVersion(t));
    const allCandidates = cleanCombined.length ? cleanCombined : rawCombined;

    const tokens = getQueryTokens(clean);
    const rankedCandidates = allCandidates
      .map((t) => ({ track: t, score: scoreTrackRelevance(t, clean) }))
      .filter(({ track, score }) => {
        if (tokens.length < 2) return true;
        if (track.isPreview) return score >= 40 || !hasFullMatches;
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
            catalogDuration: prev.catalogDuration || track.catalogDuration || track.duration,
          };
          seenIds.add(track.id);
        }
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
        const raceMeta = (fn) =>
          fn().then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("Empty metadata");
            return list;
          });
        if (getDirectMusicPlugin()) {
          // En Android consultar YouTube Music directo (con videoId real) y respaldar con iTunes/Deezer si falla o tarda
          const [ytmRes, metaRes] = await Promise.allSettled([
            this.searchDirectMusic(clean, 5, { timeoutMs: 1800, signal }),
            Promise.any([
              raceMeta(() => this.searchItunes(clean, 5, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
              raceMeta(() => this.searchDeezer(clean, 5, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
            ]),
          ]);
          const ytm = ytmRes.status === "fulfilled" ? ytmRes.value : [];
          const meta = metaRes.status === "fulfilled" ? metaRes.value : [];
          combined = ytm.length ? ytm : meta;
        } else {
          // Web PC: fuente ligera (iTunes / Deezer) con timeout maximo 1.5s y AbortController
          combined = await Promise.any([
            raceMeta(() => this.searchItunes(clean, 6, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
            raceMeta(() => this.searchDeezer(clean, 6, { timeoutMs: SUGGEST_TIMEOUT_MS, signal })),
          ]);
        }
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
    if (cleanArtist && !["artista", "nyxo", "vyncloud", "artistas"].includes(cleanArtist.toLowerCase())) {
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
