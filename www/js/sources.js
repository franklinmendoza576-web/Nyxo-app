// Buscador musical hibrido para Nyxo Android/Web:
// Combina iTunes Search + Deezer API (metadatos exactos + previews oficiales)
// con Audius + Internet Archive + Piped opcional (pistas completas) y Radios en vivo.

const AUDIUS_BASE = "https://api.audius.co/v1";
const AUDIUS_APP = "Nyxo";
const DEEZER_BASE = "https://api.deezer.com";
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";
const ARCHIVE_SEARCH_URL = "https://archive.org/advancedsearch.php";
const ARCHIVE_META_URL = "https://archive.org/metadata";
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
];
const RADIO_HOSTS = [
  "https://de1.api.radio-browser.info",
  "https://all.api.radio-browser.info",
];

const REMIX_WORDS = ["remix", "bootleg", "mashup", "rework", "karaoke", "instrumental", "8d", "slowed", "sped up", "cover", "tributo"];
const NOISY_TAGS_RE = /\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|video\s*oficial|audio\s*oficial|lyrics?|letra(?:\s*\/\s*lyrics)?|hd|4k|remastered|feat\.?[^\)\]]*|ft\.?[^\)\]]*)[\)\]]/gi;
const STOPWORDS = new Set([
  "de", "del", "la", "las", "el", "los", "y", "e", "o", "en", "a", "con", "por", "para", "un", "una",
  "the", "of", "and", "in", "on", "to", "for", "with", "feat", "ft",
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

export function resolveAudiusMeta(rawTitle, uploader, isVerified, queryHint = "") {
  const cleaned = String(rawTitle || "Sin titulo").replace(NOISY_TAGS_RE, "").trim() || "Sin titulo";
  const up = String(uploader || "Artista Audius").trim();
  const upNorm = normalizeText(up);
  const lowTitle = cleaned.toLowerCase();
  const isRemix = REMIX_WORDS.some((w) => lowTitle.includes(w));

  for (const sep of [" - ", " – ", " — "]) {
    if (cleaned.includes(sep)) {
      const idx = cleaned.indexOf(sep);
      const left = cleaned.slice(0, idx).trim();
      const right = cleaned.slice(idx + sep.length).trim();
      if (left && right) {
        const leftNorm = normalizeText(left);
        const rightNorm = normalizeText(right);
        // 1. Coincidencia clara con uploader
        if (upNorm && (upNorm.includes(leftNorm) || leftNorm.includes(upNorm))) {
          return { title: right, artist: up };
        }
        if (upNorm && (upNorm.includes(rightNorm) || rightNorm.includes(upNorm))) {
          return { title: left, artist: up };
        }
        // 2. Evitar invertir titulo/artista cuando left coincide con la cancion buscada
        const tokens = getQueryTokens(queryHint);
        if (tokens.length) {
          const leftHits = tokens.filter((t) => leftNorm.includes(t)).length;
          const rightHits = tokens.filter((t) => rightNorm.includes(t)).length;
          if (leftHits > rightHits) {
            return { title: left, artist: isVerified ? up : right };
          }
          if (rightHits > leftHits) {
            return { title: right, artist: isVerified ? up : left };
          }
        }
        // 3. Convencion estandar Artista - Cancion si left es corto
        if (left.length <= 34) {
          return { title: right, artist: isRemix && upNorm !== leftNorm ? `${left} (${up})` : left };
        }
        return { title: left, artist: right };
      }
    }
  }
  return { title: cleaned, artist: isRemix ? `${up} (Remix)` : up };
}

export function scoreTrackRelevance(track, query) {
  const qNorm = normalizeText(query);
  if (!qNorm) return track.source === "audius" || track.source === "piped" ? 40 : 20;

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

  // Penalizar remixes/karaokes/covers no pedidos cuando se busca el tema original
  const wantsVariant = REMIX_WORDS.some((w) => qNorm.includes(w));
  if (!wantsVariant && REMIX_WORDS.some((w) => tNorm.includes(w) || aNorm.includes(w))) {
    score -= 45;
  }

  // Bonificacion a fuentes con metadatos discograficos limpios o pistas completas relevantes
  if (track.source === "itunes" || track.source === "deezer") score += 28;
  if (track.source === "piped") score += 24;
  if (track.duration >= 60 && score > 20) score += 14;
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

async function httpGetJson(url, params = {}, timeoutMs = 5500) {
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
    const resp = await capHttp.get({
      url: u.toString(),
      headers: { Accept: "application/json" },
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
    return typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(u.toString(), { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadBlobWithFallback(url, timeoutMs = 25000) {
  const capHttp = globalThis.Capacitor?.Plugins?.CapacitorHttp;
  if (capHttp && globalThis.Capacitor?.isNativePlatform?.()) {
    const resp = await capHttp.get({
      url,
      responseType: "blob",
      connectTimeout: timeoutMs,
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
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    return { blob, mimeType: res.headers.get("content-type") || blob.type || "audio/mpeg" };
  } finally {
    clearTimeout(timer);
  }
}

export class NyxoCatalogService {
  constructor(db) {
    this.db = db;
    this._searchCache = new Map();
    this._suggestCache = new Map();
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

  // --- 1. iTunes Search API (metadatos oficiales + previews M4A limpias) ---

  async searchItunes(query = "", limit = 10) {
    const clean = query.trim();
    if (!clean) return [];
    const json = await httpGetJson(
      ITUNES_SEARCH_URL,
      { term: clean, entity: "song", media: "music", limit },
      4000
    );
    const out = [];
    for (const row of json?.results || []) {
      const preview = String(row.previewUrl || "").trim();
      const title = String(row.trackName || "").trim();
      const artist = String(row.artistName || "").trim();
      if (!preview || !title || !artist) continue;
      const art = String(row.artworkUrl100 || row.artworkUrl60 || "").replace("100x100bb", "600x600bb");
      const album = String(row.collectionName || "").trim();
      out.push({
        id: `itunes:${row.trackId}`,
        title,
        artist,
        album: album ? `${album} · Preview 30s` : "Preview oficial 30s",
        genre: String(row.primaryGenreName || "Musica"),
        duration: 30,
        source: "itunes",
        remoteId: String(row.trackId),
        streamUrl: preview,
        coverUrl: art,
        isLive: false,
      });
    }
    return out;
  }

  // --- 2. Deezer Search API (metadatos exactos + previews MP3 oficiales) ---

  async searchDeezer(query = "", limit = 10) {
    const clean = query.trim();
    const url = clean ? `${DEEZER_BASE}/search` : `${DEEZER_BASE}/chart/0/tracks`;
    const params = clean ? { q: clean, limit } : { limit };
    const json = await httpGetJson(url, params, 4200);
    const out = [];
    for (const item of json?.data || []) {
      const preview = String(item.preview || "").trim();
      const title = String(item.title || "").trim();
      const artist = String(item.artist?.name || "").trim();
      if (!preview || !title || !artist) continue;
      const albumObj = item.album || {};
      const albTitle = String(albumObj.title || "").trim();
      const coverUrl = albumObj.cover_big || albumObj.cover_medium || albumObj.cover || "";
      out.push({
        id: `deezer:${item.id}`,
        title,
        artist,
        album: albTitle ? `${albTitle} · Preview 30s` : "Preview oficial 30s",
        genre: "Oficial 30s",
        duration: 30,
        source: "deezer",
        remoteId: String(item.id),
        streamUrl: preview,
        coverUrl,
        isLive: false,
      });
    }
    return out;
  }

  // --- 3. Audius (pistas completas con parseo y filtrado de relevancia) ---

  _audiusToTrack(item, queryHint = "") {
    if (!item || item.is_streamable === false || !item.id) return null;
    const art = item.artwork || {};
    const coverUrl = art["480x480"] || art["150x150"] || art["1000x1000"] || "";
    const user = item.user || {};
    const uploader = user.name || user.handle || "Artista Audius";
    const { title, artist } = resolveAudiusMeta(item.title, uploader, Boolean(user.is_verified), queryHint);
    return {
      id: `audius:${item.id}`,
      title,
      artist,
      album: "Audius · Completa",
      genre: item.genre || "",
      duration: Number(item.duration || 0),
      source: "audius",
      remoteId: String(item.id),
      streamUrl: `${AUDIUS_BASE}/tracks/${item.id}/stream?app_name=${AUDIUS_APP}`,
      coverUrl,
      isLive: false,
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
      const json = await httpGetJson(`${AUDIUS_BASE}/tracks/trending`, params, 5500);
      data = json.data || [];
    } else {
      const json = await httpGetJson(
        `${AUDIUS_BASE}/tracks/search`,
        { query: clean, app_name: AUDIUS_APP, limit: Math.min(40, limit + 10) },
        5500
      );
      data = json.data || [];
    }
    let items = data.map((it) => this._audiusToTrack(it, clean)).filter(Boolean);
    if (clean) {
      items = items
        .map((t) => ({ t, sc: scoreTrackRelevance(t, clean) }))
        .sort((a, b) => b.sc - a.sc)
        .map((x) => x.t);
    }
    items = items.slice(0, limit);
    if (items.length) this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items });
    return this._enrich(items);
  }

  // --- 4. Piped opcional (si alguna instancia publica responde rapido con stream directo) ---

  async searchPipedFast(query = "", limit = 6) {
    const clean = query.trim();
    if (!clean) return [];
    for (const host of PIPED_INSTANCES) {
      try {
        const res = await httpGetJson(`${host}/search`, { q: clean, filter: "music_songs" }, 2200);
        const list = Array.isArray(res) ? res : res?.items || [];
        const candidates = list.filter((it) => it?.url && (it.duration || 0) >= 35).slice(0, limit);
        if (!candidates.length) continue;
        const resolved = await Promise.allSettled(
          candidates.slice(0, 4).map(async (it) => {
            const vidMatch = String(it.url).match(/(?:v=|\/)([A-Za-z0-9_-]{11})/);
            const vid = vidMatch ? vidMatch[1] : "";
            if (!vid) return null;
            const streamData = await httpGetJson(`${host}/streams/${vid}`, {}, 2200);
            const audioList = (streamData?.audioStreams || []).filter((a) => a.url && Number(a.bitrate || 0) > 0);
            if (!audioList.length) return null;
            audioList.sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
            return {
              id: `piped:${vid}`,
              title: String(it.title || streamData.title || "Sin titulo").trim(),
              artist: String(it.uploaderName || streamData.uploader || "Artista").replace(/\s*-\s*Topic$/i, "").trim(),
              album: "Completa",
              genre: "Musica",
              duration: Number(it.duration || streamData.duration || 0),
              source: "piped",
              remoteId: vid,
              streamUrl: audioList[0].url,
              coverUrl: it.thumbnail || streamData.thumbnailUrl || "",
              isLive: false,
            };
          })
        );
        const tracks = resolved.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
        if (tracks.length) return tracks;
      } catch (_) {}
    }
    return [];
  }

  // --- 5. Internet Archive (MP3 completos gratuitos) ---

  async searchArchiveMusic(query = "", limit = 16) {
    const base =
      'mediatype:audio AND collection:(netlabels OR jamendo OR audio_music) AND format:"VBR MP3" AND NOT subject:(hentai OR adult OR porn OR erotica)';
    const safeQ = query.replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim();
    const fullQ = safeQ ? `${base} AND (title:(${safeQ}) OR creator:(${safeQ}))` : base;
    const json = await httpGetJson(
      ARCHIVE_SEARCH_URL,
      { q: fullQ, "fl[]": ["identifier", "title", "creator", "subject"], "sort[]": "downloads desc", rows: 6, output: "json" },
      6500
    );
    const docs = json?.response?.docs || [];
    const results = [];
    await Promise.all(
      docs.slice(0, 5).map(async (doc) => {
        const ident = doc.identifier;
        if (!ident) return;
        try {
          const meta = await httpGetJson(`${ARCHIVE_META_URL}/${ident}`, {}, 5500);
          const files = (meta.files || []).filter(
            (f) => String(f.name || "").toLowerCase().endsWith(".mp3")
          );
          const defArtist = Array.isArray(doc.creator) ? doc.creator.join(", ") : doc.creator || "Internet Archive";
          for (const f of files.slice(0, 3)) {
            const fname = f.name;
            results.push({
              id: `archive:${ident}:${fname}`,
              title: (f.title || fname.replace(/\.mp3$/i, "")).replace(/_/g, " ").trim(),
              artist: f.artist || f.creator || defArtist,
              album: doc.title || meta.metadata?.title || ident,
              genre: Array.isArray(doc.subject) ? doc.subject[0] || "" : String(doc.subject || "").split(";")[0],
              duration: parseDurationStr(f.length),
              source: "archive",
              remoteId: `${ident}/${fname}`,
              streamUrl: `https://archive.org/download/${encodeURIComponent(ident)}/${encodeURIComponent(fname)}`,
              coverUrl: `https://archive.org/services/img/${encodeURIComponent(ident)}`,
              isLive: false,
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
        list = await httpGetJson(`${host}/json/stations/search`, params, 6000);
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

  // --- Buscador Hibrido Unificado (Precision musical + Pistas completas) ---

  async searchMix(query = "", genre = "Todos", limit = 24) {
    const clean = query.trim();
    if (!clean) return this.searchAudius("", genre, limit);
    const cacheKey = `mix:${clean.toLowerCase()}:${limit}`;
    const cached = this._searchCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) return this._enrich(cached.items);

    const [dzRes, itRes, audRes, archRes, pipedRes] = await Promise.allSettled([
      this.searchDeezer(clean, 10),
      this.searchItunes(clean, 10),
      this.searchAudius(clean, "Todos", 14),
      this.searchArchiveMusic(clean, 8),
      this.searchPipedFast(clean, 4),
    ]);

    const dz = dzRes.status === "fulfilled" ? dzRes.value : [];
    const it = itRes.status === "fulfilled" ? itRes.value : [];
    const aud = audRes.status === "fulfilled" ? audRes.value : [];
    const arch = archRes.status === "fulfilled" ? archRes.value : [];
    const piped = pipedRes.status === "fulfilled" ? pipedRes.value : [];

    const hasOfficialHits = dz.length > 0 || it.length > 0;
    const tokens = getQueryTokens(clean);

    // Filtrar pistas de Audius/Archive con baja relevancia cuando hay resultados exactos en Deezer/iTunes
    const rankedCandidates = [...piped, ...dz, ...it, ...aud, ...arch]
      .map((t) => ({ track: t, score: scoreTrackRelevance(t, clean) }))
      .filter(({ track, score }) => {
        if (!hasOfficialHits || tokens.length < 2) return true;
        if (track.source === "deezer" || track.source === "itunes" || track.source === "piped") return score >= 20;
        return score >= 55;
      })
      .sort((a, b) => b.score - a.score);

    // Deduplicar por titulo + artista normalizado (manteniendo mejor fuente)
    const merged = [];
    const seenIds = new Set();
    const seenMeta = new Map();
    for (const { track } of rankedCandidates) {
      if (seenIds.has(track.id)) continue;
      const metaKey = `${normalizeText(track.title)}::${normalizeText(track.artist)}`;
      if (seenMeta.has(metaKey)) {
        const prevIdx = seenMeta.get(metaKey);
        const prev = merged[prevIdx];
        // Reemplazar preview 30s con pista completa exacta si coincide exactamente
        if ((prev.source === "deezer" || prev.source === "itunes") && (track.source === "piped" || track.source === "audius")) {
          merged[prevIdx] = track;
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

  async getLiveSuggestions(query, localTracks = [], historyTracks = [], offlineMode = false, limit = 7) {
    const clean = (query || "").trim();
    if (!clean) return [];
    const qLow = normalizeText(clean);

    const out = [];
    const seen = new Set();

    // 1. Instantaneas locales / IndexedDB offline (0 ms)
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
      const [dzSug, itSug, audSug] = await Promise.allSettled([
        this.searchDeezer(clean, 5),
        this.searchItunes(clean, 5),
        this.searchAudius(clean, "Todos", 4),
      ]);
      const combined = [];
      if (dzSug.status === "fulfilled") combined.push(...dzSug.value);
      if (itSug.status === "fulfilled") combined.push(...itSug.value);
      if (audSug.status === "fulfilled") {
        combined.push(...audSug.value.filter((t) => scoreTrackRelevance(t, clean) >= 40));
      }

      combined.sort((a, b) => scoreTrackRelevance(b, clean) - scoreTrackRelevance(a, clean));
      onlineItems = [];
      const oSeen = new Set();
      for (const t of combined) {
        const k = `${normalizeText(t.title)}::${normalizeText(t.artist)}`;
        if (oSeen.has(k)) continue;
        oSeen.add(k);
        onlineItems.push({
          kind: "song",
          title: t.title,
          artist: t.artist,
          sub: t.source === "audius" ? "Completa" : "Cancion",
          query: `${t.title} ${t.artist}`,
          track: t,
        });
      }
      if (onlineItems.length) {
        this._suggestCache.set(qLow, { exp: Date.now() + 120000, items: onlineItems });
      }
    }

    for (const item of onlineItems || []) {
      if (out.length >= limit) break;
      const k = `${normalizeText(item.title)}::${normalizeText(item.artist)}`;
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
