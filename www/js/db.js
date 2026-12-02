// Motor IndexedDB para guardar metadata, audios binarios offline, portadas, playlists y ajustes de Nyxo

const DB_NAME = "nyxo_music_db";
const DB_VERSION = 1;

const EXT_TO_MIME = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  webm: "audio/webm",
};

export function inferAudioMime(nameOrUrl = "", rawMime = "") {
  const cleanRaw = String(rawMime || "").split(";")[0].trim().toLowerCase();
  if (cleanRaw.startsWith("audio/")) return cleanRaw;
  const m = String(nameOrUrl || "").toLowerCase().match(/\.([a-z0-9]{2,5})(?:$|\?)/);
  if (m && EXT_TO_MIME[m[1]]) return EXT_TO_MIME[m[1]];
  return "audio/mpeg";
}

function _openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("tracks")) {
        const s = db.createObjectStore("tracks", { keyPath: "id" });
        s.createIndex("isFavorite", "isFavorite", { unique: false });
        s.createIndex("isOfflineSaved", "isOfflineSaved", { unique: false });
        s.createIndex("lastPlayedAt", "lastPlayedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains("audioBlobs")) {
        db.createObjectStore("audioBlobs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("covers")) {
        db.createObjectStore("covers", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("playlists")) {
        db.createObjectStore("playlists", { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains("settings")) {
        db.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("No se pudo abrir IndexedDB"));
  });
}

function _tx(storeNames, mode, fn) {
  return _openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(storeNames, mode);
        let result;
        t.oncomplete = () => {
          db.close();
          resolve(result);
        };
        t.onerror = () => {
          db.close();
          reject(t.error || new Error("Error en transaccion IndexedDB"));
        };
        t.onabort = () => {
          db.close();
          reject(t.error || new Error("Transaccion IndexedDB cancelada"));
        };
        const out = fn(t);
        if (out && typeof out.then === "function") {
          out.then((v) => {
            result = v;
          }).catch((err) => {
            try {
              t.abort();
            } catch (_) {}
            reject(err);
          });
        } else {
          result = out;
        }
      })
  );
}

function _req(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class NyxoDB {
  async init() {
    const db = await _openDb();
    db.close();
  }

  async getSetting(key, fallback = null) {
    return _tx(["settings"], "readonly", async (t) => {
      const row = await _req(t.objectStore("settings").get(key));
      return row ? row.value : fallback;
    });
  }

  async setSetting(key, value) {
    return _tx(["settings"], "readwrite", async (t) => {
      await _req(t.objectStore("settings").put({ key, value: String(value) }));
    });
  }

  async getTrack(id) {
    return _tx(["tracks"], "readonly", async (t) => {
      return (await _req(t.objectStore("tracks").get(id))) || null;
    });
  }

  async getTracksMap(ids) {
    const idSet = new Set(ids);
    const all = await this.listTracks();
    const map = new Map();
    for (const tr of all) {
      if (idSet.has(tr.id)) map.set(tr.id, tr);
    }
    return map;
  }

  async upsertTrack(track) {
    const now = Date.now();
    return _tx(["tracks"], "readwrite", async (t) => {
      const store = t.objectStore("tracks");
      const existing = await _req(store.get(track.id));
      const merged = {
        id: track.id,
        title: track.title || existing?.title || "Sin titulo",
        artist: track.artist || existing?.artist || "Artista",
        album: track.album ?? existing?.album ?? "",
        genre: track.genre ?? existing?.genre ?? "",
        duration: Number(track.duration) > 0 ? Number(track.duration) : Number(existing?.duration || 0),
        source: track.source || existing?.source || "local",
        remoteId: track.remoteId ?? existing?.remoteId ?? "",
        streamUrl: track.streamUrl || existing?.streamUrl || "",
        coverUrl: track.coverUrl || existing?.coverUrl || "",
        isFavorite: Boolean(track.isFavorite || existing?.isFavorite),
        isOfflineSaved: Boolean(track.isOfflineSaved || existing?.isOfflineSaved),
        isLive: Boolean(track.isLive ?? existing?.isLive),
        playCount: Number(existing?.playCount || track.playCount || 0),
        addedAt: Number(existing?.addedAt || track.addedAt || now),
        lastPlayedAt: Number(existing?.lastPlayedAt || track.lastPlayedAt || 0),
      };
      await _req(store.put(merged));
      return merged;
    });
  }

  async setFavorite(id, isFavorite) {
    return _tx(["tracks"], "readwrite", async (t) => {
      const store = t.objectStore("tracks");
      const row = await _req(store.get(id));
      if (!row) return null;
      row.isFavorite = Boolean(isFavorite);
      await _req(store.put(row));
      return row;
    });
  }

  async recordPlay(id) {
    return _tx(["tracks"], "readwrite", async (t) => {
      const store = t.objectStore("tracks");
      const row = await _req(store.get(id));
      if (!row) return null;
      row.playCount = (row.playCount || 0) + 1;
      row.lastPlayedAt = Date.now();
      await _req(store.put(row));
      return row;
    });
  }

  async saveOfflineAudio(track, blob, mimeType = "audio/mpeg", coverBlob = null) {
    const safeMime = inferAudioMime(track?.title || track?.streamUrl || "", mimeType || blob?.type);
    // Leer bytes a un Blob independiente antes de abrir la transaccion IndexedDB (evita fallos Android content://)
    let safeAudioBlob = blob;
    if (blob && typeof blob.arrayBuffer === "function") {
      const buf = await blob.arrayBuffer();
      safeAudioBlob = new Blob([buf], { type: safeMime });
    }
    let safeCoverBlob = coverBlob;
    if (coverBlob && typeof coverBlob.arrayBuffer === "function") {
      const cbuf = await coverBlob.arrayBuffer();
      safeCoverBlob = new Blob([cbuf], { type: coverBlob.type || "image/jpeg" });
    }
    const savedAt = Date.now();
    const updated = { ...track, isOfflineSaved: true };
    return _tx(
      safeCoverBlob ? ["tracks", "audioBlobs", "covers"] : ["tracks", "audioBlobs"],
      "readwrite",
      async (t) => {
        const trackStore = t.objectStore("tracks");
        const existing = await _req(trackStore.get(updated.id));
        const merged = {
          ...(existing || {}),
          ...updated,
          isFavorite: Boolean(updated.isFavorite || existing?.isFavorite),
          isOfflineSaved: true,
          addedAt: Number(existing?.addedAt || savedAt),
        };
        await _req(trackStore.put(merged));
        await _req(
          t.objectStore("audioBlobs").put({
            id: updated.id,
            blob: safeAudioBlob,
            mimeType: safeMime,
            byteLength: safeAudioBlob?.size || 0,
            savedAt,
          })
        );
        if (safeCoverBlob) {
          await _req(t.objectStore("covers").put({ id: updated.id, blob: safeCoverBlob, savedAt }));
        }
        return merged;
      }
    );
  }

  async getAudioBlob(id) {
    return _tx(["audioBlobs"], "readonly", async (t) => {
      const row = await _req(t.objectStore("audioBlobs").get(id));
      if (!row?.blob) return null;
      const mime = inferAudioMime("", row.mimeType || row.blob.type);
      if (row.blob.type && row.blob.type.startsWith("audio/")) return row.blob;
      return new Blob([row.blob], { type: mime });
    });
  }

  async hasAudioBlob(id) {
    const blob = await this.getAudioBlob(id);
    return Boolean(blob && blob.size > 0);
  }

  async deleteOfflineAudio(id) {
    return _tx(["tracks", "audioBlobs"], "readwrite", async (t) => {
      await _req(t.objectStore("audioBlobs").delete(id));
      const trackStore = t.objectStore("tracks");
      const row = await _req(trackStore.get(id));
      if (row) {
        row.isOfflineSaved = false;
        await _req(trackStore.put(row));
      }
    });
  }

  async saveCoverBlob(id, blob) {
    return _tx(["covers"], "readwrite", async (t) => {
      await _req(t.objectStore("covers").put({ id, blob, savedAt: Date.now() }));
    });
  }

  async getCoverBlob(id) {
    return _tx(["covers"], "readonly", async (t) => {
      const row = await _req(t.objectStore("covers").get(id));
      return row?.blob || null;
    });
  }

  async listTracks({ favoritesOnly = false, offlineOnly = false, query = "" } = {}) {
    const [tracks, blobs] = await _tx(["tracks", "audioBlobs"], "readonly", async (t) => {
      const trs = await _req(t.objectStore("tracks").getAll());
      const keys = await _req(t.objectStore("audioBlobs").getAllKeys());
      return [trs, keys];
    });
    const blobSet = new Set(blobs);
    const q = query.trim().toLowerCase();
    let out = tracks.map((t) => ({
      ...t,
      hasOfflineBlob: blobSet.has(t.id),
      isOfflineSaved: Boolean(t.isOfflineSaved && blobSet.has(t.id)),
    }));
    if (favoritesOnly) out = out.filter((t) => t.isFavorite);
    if (offlineOnly) out = out.filter((t) => t.hasOfflineBlob);
    if (q) {
      out = out.filter(
        (t) =>
          (t.title || "").toLowerCase().includes(q) ||
          (t.artist || "").toLowerCase().includes(q) ||
          (t.album || "").toLowerCase().includes(q) ||
          (t.genre || "").toLowerCase().includes(q)
      );
    }
    out.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return out;
  }

  async listRecentTracks(limit = 30) {
    const all = await this.listTracks();
    return all
      .filter((t) => (t.lastPlayedAt || 0) > 0)
      .sort((a, b) => (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0))
      .slice(0, limit);
  }

  async getStats() {
    return _tx(["tracks", "audioBlobs"], "readonly", async (t) => {
      const tracks = await _req(t.objectStore("tracks").getAll());
      const blobs = await _req(t.objectStore("audioBlobs").getAll());
      const blobIds = new Set(blobs.map((b) => b.id));
      const offlineTracks = tracks.filter((tr) => blobIds.has(tr.id)).length;
      const favoriteTracks = tracks.filter((tr) => tr.isFavorite).length;
      const cacheBytes = blobs.reduce((acc, b) => acc + (b.byteLength || b.blob?.size || 0), 0);
      return { offlineTracks, favoriteTracks, cacheBytes };
    });
  }

  async listPlaylists() {
    return _tx(["playlists"], "readonly", async (t) => {
      const rows = await _req(t.objectStore("playlists").getAll());
      return rows.map((p) => ({
        ...p,
        trackCount: Array.isArray(p.trackIds) ? p.trackIds.length : 0,
      }));
    });
  }

  async createPlaylist(name) {
    const clean = (name || "").trim() || "Mi Playlist";
    return _tx(["playlists"], "readwrite", async (t) => {
      const store = t.objectStore("playlists");
      const id = await _req(store.add({ name: clean, trackIds: [], createdAt: Date.now() }));
      return { id, name: clean, trackIds: [], trackCount: 0 };
    });
  }

  async renamePlaylist(id, newName) {
    const clean = (newName || "").trim();
    if (!clean) return;
    return _tx(["playlists"], "readwrite", async (t) => {
      const store = t.objectStore("playlists");
      const pl = await _req(store.get(id));
      if (pl) {
        pl.name = clean;
        await _req(store.put(pl));
      }
    });
  }

  async deletePlaylist(id) {
    return _tx(["playlists"], "readwrite", async (t) => {
      await _req(t.objectStore("playlists").delete(id));
    });
  }

  async addTrackToPlaylist(playlistId, track) {
    await this.upsertTrack(track);
    return _tx(["playlists"], "readwrite", async (t) => {
      const store = t.objectStore("playlists");
      const pl = await _req(store.get(playlistId));
      if (!pl) return;
      const list = Array.isArray(pl.trackIds) ? pl.trackIds : [];
      if (!list.includes(track.id)) {
        list.push(track.id);
        pl.trackIds = list;
        await _req(store.put(pl));
      }
    });
  }

  async removeTrackFromPlaylist(playlistId, trackId) {
    return _tx(["playlists"], "readwrite", async (t) => {
      const store = t.objectStore("playlists");
      const pl = await _req(store.get(playlistId));
      if (!pl) return;
      pl.trackIds = (pl.trackIds || []).filter((id) => id !== trackId);
      await _req(store.put(pl));
    });
  }

  async getPlaylistTracks(playlistId) {
    const pl = await _tx(["playlists"], "readonly", async (t) => _req(t.objectStore("playlists").get(playlistId)));
    if (!pl || !Array.isArray(pl.trackIds) || !pl.trackIds.length) return [];
    const map = await this.getTracksMap(pl.trackIds);
    return pl.trackIds.map((id) => map.get(id)).filter(Boolean);
  }
}
