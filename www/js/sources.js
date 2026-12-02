// Catalogo musical online para Nyxo Android/Web (Audius, YouTube Music via CapacitorHttp, Archive y Radios)

const AUDIUS_BASE = "https://api.audius.co/v1";
const AUDIUS_APP = "Nyxo";
const ARCHIVE_SEARCH_URL = "https://archive.org/advancedsearch.php";
const ARCHIVE_META_URL = "https://archive.org/metadata";
const RADIO_HOSTS = [
  "https://de1.api.radio-browser.info",
  "https://all.api.radio-browser.info",
];
const ITUNES_SEARCH_URL = "https://itunes.apple.com/search";

const REMIX_WORDS = ["remix", "edit", "bootleg", "mashup", "rework", "flip", "cover", "mix"];

function resolveAudiusMeta(rawTitle, uploader, isVerified) {
  const title = (rawTitle || "Sin titulo").trim();
  const up = (uploader || "Artista Audius").trim();
  const lowTitle = title.toLowerCase();
  const isRemix = REMIX_WORDS.some((w) => lowTitle.includes(w));
  if (isVerified) return { title, artist: up };
  if (title.includes(" - ")) {
    const idx = title.indexOf(" - ");
    const left = title.slice(0, idx).trim();
    const right = title.slice(idx + 3).trim();
    if (left.length >= 2 && left.length <= 36 && right) {
      if (up.toLowerCase().includes(left.toLowerCase()) || left.toLowerCase().includes(up.toLowerCase())) {
        return { title: right, artist: up };
      }
      return { title: right, artist: `${left} (${isRemix ? "Remix" : "Subida"}: ${up})` };
    }
  }
  return { title, artist: isRemix ? `${up} (Remix)` : up };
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

async function httpGetJson(url, params = {}, timeoutMs = 6500) {
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => {
    if (Array.isArray(v)) {
      v.forEach((item) => u.searchParams.append(k, String(item)));
    } else if (v !== undefined && v !== null && v !== "") {
      u.searchParams.set(k, String(v));
    }
  });

  const capHttp = window.Capacitor?.Plugins?.CapacitorHttp;
  if (capHttp && window.Capacitor?.isNativePlatform?.()) {
    const resp = await capHttp.get({
      url: u.toString(),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
    return typeof resp.data === "string" ? JSON.parse(resp.data) : resp.data;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(u.toString(), { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadBlobWithFallback(url, timeoutMs = 25000) {
  // Intentar descarga directa como Blob (funciona en Audius, Archive, iTunes y portadas)
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    return { blob, mimeType: res.headers.get("content-type") || blob.type || "audio/mpeg" };
  } catch (err) {
    // Respaldo nativo CapacitorHttp -> Base64 a Blob si WebView bloquea CORS
    const capHttp = window.Capacitor?.Plugins?.CapacitorHttp;
    if (capHttp && window.Capacitor?.isNativePlatform?.()) {
      const resp = await capHttp.get({
        url,
        responseType: "blob",
        connectTimeout: timeoutMs,
        readTimeout: timeoutMs,
      });
      if (resp.status >= 400) throw new Error(`HTTP ${resp.status}`);
      const b64 = resp.data;
      const binStr = atob(b64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      const mimeType = resp.headers?.["Content-Type"] || resp.headers?.["content-type"] || "audio/mpeg";
      return { blob: new Blob([bytes], { type: mimeType }), mimeType };
    }
    throw err;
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

  _audiusToTrack(item) {
    if (!item || item.is_streamable === false || !item.id) return null;
    const art = item.artwork || {};
    const coverUrl = art["480x480"] || art["150x150"] || art["1000x1000"] || "";
    const user = item.user || {};
    const uploader = user.name || user.handle || "Artista Audius";
    const { title, artist } = resolveAudiusMeta(item.title, uploader, Boolean(user.is_verified));
    return {
      id: `audius:${item.id}`,
      title,
      artist,
      album: "Audius",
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
      const json = await httpGetJson(`${AUDIUS_BASE}/tracks/trending`, params, 6500);
      data = json.data || [];
    } else {
      const json = await httpGetJson(
        `${AUDIUS_BASE}/tracks/search`,
        { query: clean, app_name: AUDIUS_APP, limit: Math.min(40, limit + 8) },
        6500
      );
      data = json.data || [];
    }
    let items = data.map((it) => this._audiusToTrack(it)).filter(Boolean).slice(0, limit);
    if (clean && items.length > 1) {
      const tokens = clean.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
      items.sort((a, b) => {
        const hayA = `${a.title} ${a.artist}`.toLowerCase();
        const hayB = `${b.title} ${b.artist}`.toLowerCase();
        const scA = tokens.filter((w) => hayA.includes(w)).length;
        const scB = tokens.filter((w) => hayB.includes(w)).length;
        return scB - scA;
      });
    }
    if (items.length) this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items });
    return this._enrich(items);
  }

  async searchArchiveMusic(query = "", limit = 16) {
    const base =
      'mediatype:audio AND collection:(netlabels OR jamendo OR audio_music) AND format:"VBR MP3" AND NOT subject:(hentai OR adult OR porn OR erotica)';
    const safeQ = query.replace(/[^\w\s-]/g, " ").replace(/\s+/g, " ").trim();
    const fullQ = safeQ ? `${base} AND (title:(${safeQ}) OR creator:(${safeQ}))` : base;
    const json = await httpGetJson(
      ARCHIVE_SEARCH_URL,
      { q: fullQ, "fl[]": ["identifier", "title", "creator", "subject"], "sort[]": "downloads desc", rows: 6, output: "json" },
      8500
    );
    const docs = json?.response?.docs || [];
    const results = [];
    await Promise.all(
      docs.slice(0, 5).map(async (doc) => {
        const ident = doc.identifier;
        if (!ident) return;
        try {
          const meta = await httpGetJson(`${ARCHIVE_META_URL}/${ident}`, {}, 6500);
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
        list = await httpGetJson(`${host}/json/stations/search`, params, 6500);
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

  async searchMix(query = "", genre = "Todos", limit = 24) {
    const clean = query.trim();
    if (!clean) return this.searchAudius("", genre, limit);
    const cacheKey = `mix:${clean.toLowerCase()}:${limit}`;
    const cached = this._searchCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) return this._enrich(cached.items);

    const [audRes, archRes] = await Promise.allSettled([
      this.searchAudius(clean, "Todos", 18),
      this.searchArchiveMusic(clean, 8),
    ]);
    const aud = audRes.status === "fulfilled" ? audRes.value : [];
    const arch = archRes.status === "fulfilled" ? archRes.value : [];
    const merged = [];
    const seen = new Set();
    for (const t of [...aud, ...arch]) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        merged.push(t);
      }
      if (merged.length >= limit) break;
    }
    if (merged.length) this._searchCache.set(cacheKey, { exp: Date.now() + 90000, items: merged });
    return this._enrich(merged);
  }

  async getLiveSuggestions(query, localTracks = [], historyTracks = [], offlineMode = false, limit = 7) {
    const clean = (query || "").trim();
    if (!clean) return [];
    const qLow = clean.toLowerCase();

    const out = [];
    const seen = new Set();

    // 1. Instantaneas locales / IndexedDB offline (0 ms)
    const poolSeen = new Set();
    const localHits = [];
    for (const t of [...localTracks, ...historyTracks]) {
      if (!t || poolSeen.has(t.id)) continue;
      poolSeen.add(t.id);
      const tL = (t.title || "").toLowerCase();
      const aL = (t.artist || "").toLowerCase();
      if (tL.includes(qLow) || aL.includes(qLow)) {
        const starts = tL.startsWith(qLow) || aL.startsWith(qLow);
        localHits.push({ starts, t });
      }
    }
    localHits.sort((a, b) => Number(b.starts) - Number(a.starts) || Number(Boolean(b.t.hasOfflineBlob)) - Number(Boolean(a.t.hasOfflineBlob)));
    for (const { t } of localHits.slice(0, 3)) {
      const k = `${t.title.toLowerCase()}::${t.artist.toLowerCase()}`;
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
      const [audSug, itunesSug] = await Promise.allSettled([
        this.searchAudius(clean, "Todos", 5),
        httpGetJson(ITUNES_SEARCH_URL, { term: clean, entity: "song", limit: 4 }, 2500),
      ]);
      onlineItems = [];
      const oSeen = new Set();

      if (audSug.status === "fulfilled") {
        for (const t of audSug.value) {
          const k = `${t.title.toLowerCase()}::${t.artist.toLowerCase()}`;
          if (oSeen.has(k)) continue;
          oSeen.add(k);
          onlineItems.push({
            kind: "song",
            title: t.title,
            artist: t.artist,
            sub: "Cancion",
            query: `${t.title} ${t.artist}`,
            track: t,
          });
        }
      }
      if (itunesSug.status === "fulfilled") {
        for (const row of itunesSug.value?.results || []) {
          const title = (row.trackName || "").trim();
          const artist = (row.artistName || "").trim();
          if (!title || !artist) continue;
          const k = `${title.toLowerCase()}::${artist.toLowerCase()}`;
          if (oSeen.has(k)) continue;
          oSeen.add(k);
          onlineItems.push({
            kind: "query",
            title: `${title} · ${artist}`,
            artist: "",
            sub: "Buscar en Nyxo",
            query: `${title} ${artist}`,
          });
        }
      }
      if (onlineItems.length) {
        this._suggestCache.set(qLow, { exp: Date.now() + 120000, items: onlineItems });
      }
    }

    for (const item of onlineItems || []) {
      if (out.length >= limit) break;
      const k = item.artist ? `${item.title.toLowerCase()}::${item.artist.toLowerCase()}` : item.query.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
    }
    return out.slice(0, limit);
  }

  async getAutoplayTracks(seedTrack, limit = 8) {
    const cleanArtist = (seedTrack?.artist || "").replace(/\s*\((?:Remix|Subida):[^\)]*\)/gi, "").split(",")[0].trim();
    if (cleanArtist && !["artista", "nyxo", "artistas"].includes(cleanArtist.toLowerCase())) {
      try {
        const res = await this.searchAudius(cleanArtist, "Todos", limit);
        const filtered = res.filter((t) => t.id !== seedTrack.id);
        if (filtered.length) return filtered;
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
