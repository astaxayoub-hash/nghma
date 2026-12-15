/* Nghma v2.0 — Lecteur Desktop (Linux), iPhone (.ipa Capacitor) & PWA (Hors-ligne + Autoplay Radio) */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const audio = $("#audio");
const view = $("#view");

const IS_NATIVE = Boolean(
  window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()
);
const IS_PWA = !IS_NATIVE && location.hostname !== "127.0.0.1" && location.hostname !== "localhost";

// Micro-boucle WAV silencieuse (0.12s) pour maintenir AVAudioSession actif sur iOS pendant une résolution réseau asynchrone
const SILENT_WAV =
  "data:audio/wav;base64,UklGRpQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YVgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

// Fallback universel pour toute miniature cassée ou hors-ligne
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img && img.tagName === "IMG" && !img.dataset.fb) {
    img.dataset.fb = "1";
    img.src = "./icon.svg";
  }
}, true);

/* ============================================================ File d'attente de téléchargement (2 simultanés max) */
function createLimiter(max = 2) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

/* ============================================================ Moteur iOS autonome (.ipa Capacitor) */
const IOSBackend = (() => {
  const DIR = "LIBRARY_NO_CLOUD";
  const DB_PATH = "library.json";
  const ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  const UA_WEB = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
  const UA_DESK = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  const UA_VISION = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  const UA_IOS_YT = "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)";
  const CHUNK_SIZE = 524288;

  const streamCache = new Map();
  const inflightStreams = new Map();
  const downloads = {};
  const dlLimit = createLimiter(2);
  let dbCache = null;
  let visitorCache = { val: "", exp: 0 };

  const capHttp = () => window.Capacitor.Plugins.CapacitorHttp;
  const capFS = () => window.Capacitor.Plugins.Filesystem;
  const toSrc = (uri) => window.Capacitor.convertFileSrc(uri);

  async function getVisitorData(force = false) {
    if (!force && visitorCache.val && visitorCache.exp > Date.now()) return visitorCache.val;
    try {
      const r = await capHttp().request({
        url: "https://www.youtube.com/youtubei/v1/guide?prettyPrint=false",
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": UA_VISION },
        data: JSON.stringify({
          context: { client: { clientName: "VISIONOS", clientVersion: "1.02", hl: "fr", gl: "MA" } },
        }),
      });
      const obj = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
      const vd = obj?.responseContext?.visitorData;
      if (vd) {
        visitorCache = { val: vd, exp: Date.now() + 6 * 3600 * 1000 };
        return vd;
      }
    } catch { /* */ }
    return visitorCache.val || "";
  }

  function defaultDB() {
    return { tracks: {}, playlists: { liked: { name: "Titres likés", tracks: [] } }, recent: [] };
  }

  async function loadDB() {
    if (dbCache) return dbCache;
    let db = null;
    try {
      const r = await capFS().readFile({ path: DB_PATH, directory: DIR, encoding: "utf8" });
      db = JSON.parse(r.data);
    } catch {
      try { db = JSON.parse(localStorage.getItem("nghma_db") || "null"); } catch { db = null; }
    }
    if (!db || typeof db !== "object") db = defaultDB();
    const base = defaultDB();
    for (const [k, v] of Object.entries(base)) if (!db[k]) db[k] = v;
    if (!db.playlists.liked) db.playlists.liked = base.playlists.liked;
    dbCache = db;
    return db;
  }

  async function saveDB(db) {
    dbCache = db;
    const raw = JSON.stringify(db);
    try { localStorage.setItem("nghma_db", raw); } catch { /* */ }
    try {
      await capFS().writeFile({ path: DB_PATH, data: raw, directory: DIR, encoding: "utf8", recursive: true });
    } catch (e) { console.error("saveDB error:", e); }
  }

  async function fileUriIfExists(path) {
    try {
      await capFS().stat({ path, directory: DIR });
      const { uri } = await capFS().getUri({ path, directory: DIR });
      return uri;
    } catch { return null; }
  }

  async function isOnline() {
    if (!navigator.onLine) return false;
    try {
      const r = await capHttp().request({
        url: "https://www.youtube.com/generate_204",
        method: "GET",
        connectTimeout: 4000,
        readTimeout: 4000,
      });
      return r.status >= 200 && r.status < 400;
    } catch { return false; }
  }

  function parseDuration(txt) {
    if (!txt) return 0;
    if (typeof txt === "number") return Math.floor(txt);
    const parts = String(txt).trim().split(":").map((n) => parseInt(n, 10));
    if (parts.some(Number.isNaN)) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
  }

  async function search(query) {
    const r = await capHttp().request({
      url: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA_WEB },
      data: JSON.stringify({
        query,
        context: { client: { clientName: "WEB", clientVersion: "2.20250201.00.00", hl: "fr", gl: "MA" } },
      }),
    });
    const data = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
    if (data?.responseContext?.visitorData && !visitorCache.val) {
      visitorCache = { val: data.responseContext.visitorData, exp: Date.now() + 6 * 3600 * 1000 };
    }
    const results = [];
    const seen = new Set();

    function walk(node) {
      if (!node || typeof node !== "object" || results.length >= 25) return;
      if (node.videoRenderer) {
        const vr = node.videoRenderer;
        const id = vr.videoId;
        if (!id || !ID_RE.test(id) || seen.has(id)) return;
        const durTxt = vr.lengthText?.simpleText || "";
        if (!durTxt) return;
        const duration = parseDuration(durTxt);
        if (!duration || duration > 3600) return;
        const title = (vr.title?.runs || []).map((x) => x.text || "").join("") || vr.title?.simpleText || "Sans titre";
        const rawArtist = (vr.ownerText?.runs || vr.longBylineText?.runs || []).map((x) => x.text || "").join("");
        const artist = rawArtist.replace(/\s*-\s*Topic$/i, "");
        seen.add(id);
        results.push({ id, title, artist, duration, thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` });
        return;
      }
      if (Array.isArray(node)) { for (const item of node) walk(item); }
      else { for (const val of Object.values(node)) walk(val); }
    }
    walk(data);
    return results;
  }

  async function importPlaylistUrl(urlStr) {
    let listId = "";
    try {
      const u = new URL(urlStr);
      listId = u.searchParams.get("list") || "";
    } catch { /* */ }
    if (!listId || !/^[A-Za-z0-9_-]+$/.test(listId)) {
      throw new Error("Collez un lien de playlist YouTube contenant ?list=...");
    }
    const r = await capHttp().request({
      url: "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA_DESK,
        "X-YouTube-Client-Name": "1",
        "X-YouTube-Client-Version": "2.20260708.00.00",
      },
      data: JSON.stringify({
        browseId: "VL" + listId,
        params: "wgYCCAA=",
        context: { client: { clientName: "WEB", clientVersion: "2.20260708.00.00", hl: "fr", gl: "MA" } },
      }),
    });
    const data = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
    const name = (data?.metadata?.playlistMetadataRenderer?.title || "Playlist importée").trim().slice(0, 80);
    const tracks = [];
    const seen = new Set();

    function extractBadgeDur(lvm) {
      let dur = 0;
      const findTxt = (o) => {
        if (!o || typeof o !== "object" || dur) return;
        if (o.thumbnailBadgeViewModel?.text) {
          const d = parseDuration(o.thumbnailBadgeViewModel.text);
          if (d > 0) { dur = d; return; }
        }
        for (const v of Object.values(o)) findTxt(v);
      };
      findTxt(lvm.contentImage);
      return dur;
    }

    function walk(node) {
      if (!node || typeof node !== "object" || tracks.length >= 60) return;
      const lvm = node.lockupViewModel;
      if (lvm && lvm.contentType === "LOCKUP_CONTENT_TYPE_VIDEO" && ID_RE.test(lvm.contentId || "") && !seen.has(lvm.contentId)) {
        const id = lvm.contentId;
        const duration = extractBadgeDur(lvm);
        if (!duration || duration <= 3600) {
          const md = lvm.metadata?.lockupMetadataViewModel;
          const title = md?.title?.content || "Sans titre";
          const rawArtist = md?.metadata?.contentMetadataViewModel?.metadataRows?.[0]?.metadataParts?.[0]?.text?.content
            || (md?.image?.decoratedAvatarViewModel?.a11yLabel || "").replace(/^Accéder à la chaîne\s+/i, "")
            || "";
          const artist = rawArtist.replace(/\s*-\s*Topic$/i, "");
          seen.add(id);
          tracks.push({ id, title, artist, duration, thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` });
        }
        return;
      }
      const pvr = node.playlistVideoRenderer;
      if (pvr && pvr.videoId && ID_RE.test(pvr.videoId) && !seen.has(pvr.videoId)) {
        const id = pvr.videoId;
        const duration = parseInt(pvr.lengthSeconds || "0", 10) || parseDuration(pvr.lengthText?.simpleText || "");
        if (duration > 0 && duration <= 3600) {
          const title = (pvr.title?.runs || []).map((x) => x.text || "").join("") || pvr.title?.simpleText || "Sans titre";
          const artist = ((pvr.shortBylineText?.runs || []).map((x) => x.text || "").join("") || "").replace(/\s*-\s*Topic$/i, "");
          seen.add(id);
          tracks.push({ id, title, artist, duration, thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` });
        }
        return;
      }
      if (Array.isArray(node)) { for (const x of node) walk(x); }
      else { for (const v of Object.values(node)) walk(v); }
    }
    walk(data);
    if (!tracks.length) throw new Error("Aucun titre trouvé (vérifiez que la playlist est publique)");
    return { name, tracks };
  }

  const PLAYER_CLIENTS = [
    {
      id: "101",
      ua: UA_VISION,
      client: {
        clientName: "VISIONOS",
        clientVersion: "1.02",
        deviceMake: "Apple",
        deviceModel: "RealityDevice17,1",
        userAgent: UA_VISION,
        osName: "visionOS",
        osVersion: "26.5.23O471",
        hl: "fr",
        gl: "MA",
      },
    },
    {
      id: "5",
      ua: UA_IOS_YT,
      client: {
        clientName: "IOS",
        clientVersion: "20.10.4",
        deviceMake: "Apple",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
        hl: "fr",
        gl: "MA",
      },
    },
  ];

  // Lecture synchrone immédiate (0 ms) pour ne jamais suspendre AVAudioSession entre deux chansons !
  function peekStreamSync(vid) {
    const cached = streamCache.get(vid);
    return cached && cached.exp > Date.now() ? cached.url : null;
  }

  async function resolveStream(vid, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = streamCache.get(vid);
      if (cached && cached.exp > Date.now()) return cached;
      if (inflightStreams.has(vid)) return inflightStreams.get(vid);
    }
    const p = (async () => {
      const visitorData = await getVisitorData(forceRefresh);
      let lastReason = "Flux audio indisponible";
      for (const pc of PLAYER_CLIENTS) {
        const clientPayload = visitorData ? { ...pc.client, visitorData } : pc.client;
        const headers = {
          "Content-Type": "application/json",
          "User-Agent": pc.ua,
          "X-YouTube-Client-Name": pc.id,
          "X-YouTube-Client-Version": pc.client.clientVersion,
        };
        if (visitorData) headers["X-Goog-Visitor-Id"] = visitorData;
        const r = await capHttp().request({
          url: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
          method: "POST",
          headers,
          data: JSON.stringify({
            videoId: vid,
            contentCheckOk: true,
            racyCheckOk: true,
            context: { client: clientPayload },
          }),
        });
        const info = typeof r.data === "string" ? JSON.parse(r.data) : r.data;
        const sd = info?.streamingData || {};
        const adaptive = (sd.adaptiveFormats || []).filter((f) => (f.mimeType || "").includes("audio/mp4") && f.url);
        adaptive.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        const best = adaptive[0] || (sd.formats || []).find((f) => f.url);
        const url = best?.url || sd.hlsManifestUrl;
        if (url) {
          const entry = {
            url,
            ua: pc.ua,
            isHls: !best?.url && Boolean(sd.hlsManifestUrl),
            size: parseInt(best?.contentLength || "0", 10) || 0,
            exp: Date.now() + 2.5 * 3600 * 1000,
          };
          streamCache.set(vid, entry);
          return entry;
        }
        if (info?.playabilityStatus?.reason) lastReason = info.playabilityStatus.reason;
      }
      throw new Error(lastReason);
    })();
    inflightStreams.set(vid, p);
    try { return await p; }
    finally { inflightStreams.delete(vid); }
  }

  function invalidateStream(vid) { streamCache.delete(vid); }

  function enqueueDownload(vid, meta) {
    const st = downloads[vid];
    dlLimit(async () => {
      const audioPath = `tracks/${vid}.m4a`;
      const thumbPath = `tracks/${vid}.jpg`;
      try {
        const stream = await resolveStream(vid, true);
        if (stream.isHls) throw new Error("Ce flux direct ne peut pas être enregistré hors-ligne");
        let total = stream.size;
        let start = 0;
        let first = true;

        while (true) {
          const end = total ? Math.min(start + CHUNK_SIZE - 1, total - 1) : start + CHUNK_SIZE - 1;
          const res = await capHttp().request({
            url: stream.url,
            method: "GET",
            headers: { "User-Agent": stream.ua || UA_VISION, Range: `bytes=${start}-${end}` },
            responseType: "arraybuffer",
          });
          if (res.status >= 400 || !res.data) throw new Error(`HTTP ${res.status}`);
          if (!total) {
            const cr = res.headers?.["content-range"] || res.headers?.["Content-Range"] || "";
            const m = cr.match(/\/(\d+)/);
            if (m) total = parseInt(m[1], 10);
          }
          if (first) {
            await capFS().writeFile({ path: audioPath, data: res.data, directory: DIR, recursive: true });
            first = false;
          } else {
            await capFS().appendFile({ path: audioPath, data: res.data, directory: DIR });
          }
          const chunkBytes = Math.floor((res.data.length * 3) / 4);
          start += res.status === 206 ? (end - start + 1) : chunkBytes;
          if (total) {
            st.progress = Math.min(99, Math.round((start * 100) / total));
            updateStates();
          }
          if (res.status === 200 || (total && start >= total) || chunkBytes === 0) break;
        }

        for (const turl of [`https://i.ytimg.com/vi/${vid}/hqdefault.jpg`, meta.thumb].filter(Boolean)) {
          try {
            const tr = await capHttp().request({ url: turl, method: "GET", responseType: "arraybuffer" });
            if (tr.status === 200 && tr.data) {
              await capFS().writeFile({ path: thumbPath, data: tr.data, directory: DIR, recursive: true });
              break;
            }
          } catch { /* */ }
        }

        const stat = await capFS().stat({ path: audioPath, directory: DIR });
        const db = await loadDB();
        db.tracks[vid] = {
          id: vid,
          title: meta.title || "Sans titre",
          artist: meta.artist || "",
          duration: meta.duration || 0,
          thumb: meta.thumb || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          file: `${vid}.m4a`,
          added: Math.floor(Date.now() / 1000),
          size: stat.size || total || 0,
        };
        await saveDB(db);
        st.status = "done";
        st.progress = 100;
      } catch (e) {
        console.error("Download error:", e);
        st.status = "error";
        st.error = String(e.message || e).slice(0, 200);
        try { await capFS().deleteFile({ path: audioPath, directory: DIR }); } catch { /* */ }
      }
    });
  }

  async function handleAPI(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? (typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body) : {};
    const u = new URL(path, "http://localhost");
    const p = u.pathname;

    if (method === "GET" && p === "/api/online") return { online: await isOnline() };
    if (method === "GET" && p === "/api/search") {
      const q = (u.searchParams.get("q") || "").trim();
      return { results: q ? await search(q) : [] };
    }
    if (method === "GET" && p === "/api/library") {
      const db = await loadDB();
      const tracks = [];
      for (const [vid, t] of Object.entries(db.tracks)) {
        const aUri = await fileUriIfExists(`tracks/${vid}.m4a`);
        if (!aUri) continue;
        const copy = { ...t, local: true, audio_local: toSrc(aUri) };
        const tUri = await fileUriIfExists(`tracks/${vid}.jpg`);
        if (tUri) copy.thumb_local = toSrc(tUri);
        tracks.push(copy);
      }
      tracks.sort((a, b) => (b.added || 0) - (a.added || 0));
      return { tracks, playlists: db.playlists, recent: (db.recent || []).slice(0, 30), path: "Stockage interne iPhone (Nghma)" };
    }
    if (method === "GET" && p === "/api/downloads") return { ...downloads };

    let m = p.match(/^\/api\/download\/([A-Za-z0-9_-]+)$/);
    if (method === "POST" && m) {
      const vid = m[1];
      if (await fileUriIfExists(`tracks/${vid}.m4a`)) return { status: "done", progress: 100 };
      if (downloads[vid]?.status === "downloading") return downloads[vid];
      downloads[vid] = { status: "downloading", progress: 0, title: body.title || vid, error: null };
      enqueueDownload(vid, body);
      return downloads[vid];
    }

    if (method === "POST" && p === "/api/import-playlist") {
      const { name, tracks } = await importPlaylistUrl(String(body.url || "").trim());
      const db = await loadDB();
      const pid = "pl" + Date.now();
      db.playlists[pid] = { name, tracks };
      await saveDB(db);
      return { id: pid, name, count: tracks.length };
    }

    if (method === "POST" && p === "/api/recent") {
      const t = body.track || {};
      if (!ID_RE.test(t.id || "")) throw new Error("ID invalide");
      const db = await loadDB();
      db.recent = [t, ...(db.recent || []).filter((r) => r.id !== t.id)].slice(0, 50);
      await saveDB(db);
      return { ok: true };
    }

    if (method === "POST" && p === "/api/playlists") {
      const name = String(body.name || "").trim().slice(0, 80) || "Nouvelle playlist";
      const db = await loadDB();
      const pid = "pl" + Date.now();
      db.playlists[pid] = { name, tracks: [] };
      await saveDB(db);
      return { id: pid };
    }

    m = p.match(/^\/api\/playlists\/([A-Za-z0-9_-]+)\/(add|remove|rename)$/);
    if (method === "POST" && m) {
      const [, pid, action] = m;
      const db = await loadDB();
      const pl = db.playlists[pid];
      if (!pl) throw new Error("Playlist inconnue");
      if (action === "rename") {
        pl.name = String(body.name || pl.name).trim().slice(0, 80);
      } else {
        const t = body.track || {};
        if (!ID_RE.test(t.id || "")) throw new Error("ID invalide");
        pl.tracks = pl.tracks.filter((x) => x.id !== t.id);
        if (action === "add") {
          const { id, title, artist, duration, thumb } = t;
          pl.tracks.unshift({ id, title, artist, duration, thumb });
        }
      }
      await saveDB(db);
      return { ok: true, playlist: pl };
    }

    m = p.match(/^\/api\/library\/([A-Za-z0-9_-]+)$/);
    if (method === "DELETE" && m) {
      const vid = m[1];
      const db = await loadDB();
      delete db.tracks[vid];
      await saveDB(db);
      delete downloads[vid];
      try { await capFS().deleteFile({ path: `tracks/${vid}.m4a`, directory: DIR }); } catch { /* */ }
      try { await capFS().deleteFile({ path: `tracks/${vid}.jpg`, directory: DIR }); } catch { /* */ }
      return { ok: true };
    }

    m = p.match(/^\/api\/playlists\/([A-Za-z0-9_-]+)$/);
    if (method === "DELETE" && m && m[1] !== "liked") {
      const db = await loadDB();
      delete db.playlists[m[1]];
      await saveDB(db);
      return { ok: true };
    }

    throw new Error("Route introuvable");
  }

  return { handleAPI, resolveStream, peekStreamSync, invalidateStream };
})();

/* ============================================================ Moteur PWA iPhone (IndexedDB + Sync HTTPS auto) */
const PWABackend = (() => {
  const SYNC_TOPIC = "nghma-sync-12767e98ff4393f8";
  const ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  const DB_NAME = "nghma_pwa_idb";
  const downloads = {};
  const dlLimit = createLimiter(2);
  const thumbUrls = new Map();
  const prefetchedBlobs = new Map(); // vid -> blobUrl (max 3)
  let activeAudioBlobUrl = null;
  let idbPromise = null;
  let serverBase = "";
  let serverCheckedAt = 0;

  try {
    const sp = new URLSearchParams(location.search);
    const srv = sp.get("server");
    if (srv && srv.startsWith("http")) {
      localStorage.setItem("nghma_server", srv.replace(/\/+$/, ""));
      sp.delete("server");
      const clean = location.pathname + (sp.toString() ? "?" + sp.toString() : "") + location.hash;
      history.replaceState(null, "", clean);
    }
  } catch { /* */ }

  function openIDB() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
        if (!db.objectStoreNames.contains("tracks_audio")) db.createObjectStore("tracks_audio", { keyPath: "id" });
        if (!db.objectStoreNames.contains("tracks_thumb")) db.createObjectStore("tracks_thumb", { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return idbPromise;
  }

  async function idbOp(storeName, mode, fn) {
    const db = await openIDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const st = tx.objectStore(storeName);
      const req = fn(st);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function defaultDB() {
    return { tracks: {}, playlists: { liked: { name: "Titres likés", tracks: [] } }, recent: [] };
  }

  async function loadDB() {
    let db = null;
    try { db = await idbOp("kv", "readonly", (s) => s.get("db")); } catch { /* */ }
    if (!db || typeof db !== "object") db = defaultDB();
    const base = defaultDB();
    for (const [k, v] of Object.entries(base)) if (!db[k]) db[k] = v;
    if (!db.playlists.liked) db.playlists.liked = base.playlists.liked;
    return db;
  }

  async function saveDB(db) {
    await idbOp("kv", "readwrite", (s) => s.put(db, "db"));
  }

  async function probeBase(url) {
    if (!url) return false;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 3200);
      const r = await fetch(url + "/api/online", { signal: ctl.signal });
      clearTimeout(t);
      if (!r.ok) return false;
      const d = await r.json();
      return Boolean(d && d.online);
    } catch { return false; }
  }

  function peekServerBaseSync() {
    if (serverBase) return serverBase;
    if (location.hostname.endsWith(".trycloudflare.com") || /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname)) {
      serverBase = location.origin;
      return serverBase;
    }
    return localStorage.getItem("nghma_server") || "";
  }

  async function getServerBase(force = false) {
    if (!navigator.onLine) return "";
    if (location.hostname.endsWith(".trycloudflare.com") || /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname)) {
      serverBase = location.origin;
      return serverBase;
    }
    if (!force && serverBase && Date.now() - serverCheckedAt < 45000) return serverBase;

    const saved = localStorage.getItem("nghma_server") || "";
    if (!force && saved && await probeBase(saved)) {
      serverBase = saved;
      serverCheckedAt = Date.now();
      return serverBase;
    }

    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(`https://ntfy.sh/${SYNC_TOPIC}/json?poll=1&since=all`, { signal: ctl.signal });
      clearTimeout(t);
      if (r.ok) {
        const txt = await r.text();
        const lines = txt.trim().split("\n").reverse();
        for (const line of lines) {
          try {
            const msg = JSON.parse(line);
            const candidate = String(msg.message || "").trim().replace(/\/+$/, "");
            if (candidate.startsWith("https://")) {
              if (await probeBase(candidate)) {
                serverBase = candidate;
                serverCheckedAt = Date.now();
                localStorage.setItem("nghma_server", candidate);
                return serverBase;
              }
              break;
            }
          } catch { /* */ }
        }
      }
    } catch { /* */ }

    if (saved && await probeBase(saved)) {
      serverBase = saved;
      serverCheckedAt = Date.now();
      return serverBase;
    }
    serverBase = "";
    return "";
  }

  async function prefetchLocalAudio(vid) {
    if (prefetchedBlobs.has(vid)) return prefetchedBlobs.get(vid);
    try {
      const rec = await idbOp("tracks_audio", "readonly", (s) => s.get(vid));
      if (!rec || !rec.buf) return null;
      if (prefetchedBlobs.size >= 3) {
        const oldest = prefetchedBlobs.keys().next().value;
        try { URL.revokeObjectURL(prefetchedBlobs.get(oldest)); } catch { /* */ }
        prefetchedBlobs.delete(oldest);
      }
      const u = URL.createObjectURL(new Blob([rec.buf], { type: rec.mime || "audio/mp4" }));
      prefetchedBlobs.set(vid, u);
      return u;
    } catch { return null; }
  }

  function peekLocalAudioSync(vid) {
    return prefetchedBlobs.get(vid) || null;
  }

  async function getLocalAudioUrl(vid) {
    if (prefetchedBlobs.has(vid)) return prefetchedBlobs.get(vid);
    const rec = await idbOp("tracks_audio", "readonly", (s) => s.get(vid));
    if (!rec || !rec.buf) return null;
    if (activeAudioBlobUrl) {
      try { URL.revokeObjectURL(activeAudioBlobUrl); } catch { /* */ }
    }
    activeAudioBlobUrl = URL.createObjectURL(new Blob([rec.buf], { type: rec.mime || "audio/mp4" }));
    return activeAudioBlobUrl;
  }

  async function getThumbUrl(vid) {
    if (thumbUrls.has(vid)) return thumbUrls.get(vid);
    try {
      const rec = await idbOp("tracks_thumb", "readonly", (s) => s.get(vid));
      if (rec && rec.buf) {
        const u = URL.createObjectURL(new Blob([rec.buf], { type: "image/jpeg" }));
        thumbUrls.set(vid, u);
        return u;
      }
    } catch { /* */ }
    return null;
  }

  function enqueueDownload(vid, meta) {
    const st = downloads[vid];
    dlLimit(async () => {
      try {
        navigator.storage?.persist?.().catch(() => {});
        const base = await getServerBase();
        if (!base) throw new Error("Serveur PC hors-ligne");

        const res = await fetch(`${base}/api/audio/${vid}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const total = parseInt(res.headers.get("Content-Length") || "0", 10) || 0;
        const mime = res.headers.get("Content-Type") || "audio/mp4";

        let audioBuf;
        if (res.body && res.body.getReader) {
          const reader = res.body.getReader();
          const chunks = [];
          let got = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            got += value.byteLength;
            if (total) {
              st.progress = Math.min(99, Math.round((got * 100) / total));
              updateStates();
            }
          }
          const merged = new Uint8Array(got);
          let offset = 0;
          for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
          audioBuf = merged.buffer;
        } else {
          audioBuf = await res.arrayBuffer();
        }

        if (!audioBuf || audioBuf.byteLength < 1024) throw new Error("Fichier audio incomplet");
        await idbOp("tracks_audio", "readwrite", (s) => s.put({ id: vid, buf: audioBuf, mime }));

        try {
          const cr = await fetch(`${base}/api/cover/${vid}`);
          if (cr.ok) {
            const tbuf = await cr.arrayBuffer();
            if (tbuf.byteLength > 200) {
              await idbOp("tracks_thumb", "readwrite", (s) => s.put({ id: vid, buf: tbuf }));
            }
          }
        } catch { /* */ }

        const db = await loadDB();
        db.tracks[vid] = {
          id: vid,
          title: meta.title || "Sans titre",
          artist: meta.artist || "",
          duration: meta.duration || 0,
          thumb: meta.thumb || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          added: Math.floor(Date.now() / 1000),
          size: audioBuf.byteLength,
        };
        await saveDB(db);
        st.status = "done";
        st.progress = 100;
      } catch (e) {
        console.error("PWA Download error:", e);
        st.status = "error";
        st.error = String(e.message || e).slice(0, 200);
      }
    });
  }

  async function handleAPI(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body ? (typeof opts.body === "string" ? JSON.parse(opts.body) : opts.body) : {};
    const u = new URL(path, "http://localhost");
    const p = u.pathname;

    if (method === "GET" && p === "/api/online") {
      const base = await getServerBase();
      return { online: Boolean(base) };
    }
    if (method === "GET" && p === "/api/search") {
      const q = (u.searchParams.get("q") || "").trim();
      if (!q) return { results: [] };
      const base = await getServerBase();
      if (!base) throw new Error("Serveur non connecté");
      const r = await fetch(`${base}/api/search?q=${encodeURIComponent(q)}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Erreur recherche");
      return d;
    }
    if (method === "POST" && p === "/api/import-playlist") {
      const base = await getServerBase();
      if (!base) throw new Error("Serveur non connecté");
      const r = await fetch(`${base}/api/import-playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Erreur import playlist");
      // Enregistre aussi la playlist dans l'IndexedDB locale de l'iPhone
      const listRes = await fetch(`${base}/api/library`).then((x) => x.json()).catch(() => null);
      const imported = listRes?.playlists?.[d.id];
      if (imported) {
        const db = await loadDB();
        db.playlists[d.id] = imported;
        await saveDB(db);
      }
      return d;
    }
    if (method === "GET" && p === "/api/library") {
      const db = await loadDB();
      const storedKeys = new Set(await idbOp("tracks_audio", "readonly", (s) => s.getAllKeys()));
      const tracks = [];
      for (const [vid, t] of Object.entries(db.tracks)) {
        if (!storedKeys.has(vid)) continue;
        const copy = { ...t, local: true };
        const tu = await getThumbUrl(vid);
        if (tu) copy.thumb_local = tu;
        tracks.push(copy);
      }
      tracks.sort((a, b) => (b.added || 0) - (a.added || 0));
      return { tracks, playlists: db.playlists, recent: (db.recent || []).slice(0, 30), path: "Mémoire interne iPhone (Hors-ligne)" };
    }
    if (method === "GET" && p === "/api/downloads") return { ...downloads };

    let m = p.match(/^\/api\/download\/([A-Za-z0-9_-]+)$/);
    if (method === "POST" && m) {
      const vid = m[1];
      const existing = await idbOp("tracks_audio", "readonly", (s) => s.getKey(vid));
      if (existing) return { status: "done", progress: 100 };
      if (downloads[vid]?.status === "downloading") return downloads[vid];
      downloads[vid] = { status: "downloading", progress: 0, title: body.title || vid, error: null };
      enqueueDownload(vid, body);
      return downloads[vid];
    }

    if (method === "POST" && p === "/api/recent") {
      const t = body.track || {};
      if (!ID_RE.test(t.id || "")) throw new Error("ID invalide");
      const db = await loadDB();
      db.recent = [t, ...(db.recent || []).filter((r) => r.id !== t.id)].slice(0, 50);
      await saveDB(db);
      return { ok: true };
    }

    if (method === "POST" && p === "/api/playlists") {
      const name = String(body.name || "").trim().slice(0, 80) || "Nouvelle playlist";
      const db = await loadDB();
      const pid = "pl" + Date.now();
      db.playlists[pid] = { name, tracks: [] };
      await saveDB(db);
      return { id: pid };
    }

    m = p.match(/^\/api\/playlists\/([A-Za-z0-9_-]+)\/(add|remove|rename)$/);
    if (method === "POST" && m) {
      const [, pid, action] = m;
      const db = await loadDB();
      const pl = db.playlists[pid];
      if (!pl) throw new Error("Playlist inconnue");
      if (action === "rename") {
        pl.name = String(body.name || pl.name).trim().slice(0, 80);
      } else {
        const t = body.track || {};
        if (!ID_RE.test(t.id || "")) throw new Error("ID invalide");
        pl.tracks = pl.tracks.filter((x) => x.id !== t.id);
        if (action === "add") {
          const { id, title, artist, duration, thumb } = t;
          pl.tracks.unshift({ id, title, artist, duration, thumb });
        }
      }
      await saveDB(db);
      return { ok: true, playlist: pl };
    }

    m = p.match(/^\/api\/library\/([A-Za-z0-9_-]+)$/);
    if (method === "DELETE" && m) {
      const vid = m[1];
      const db = await loadDB();
      delete db.tracks[vid];
      await saveDB(db);
      delete downloads[vid];
      if (thumbUrls.has(vid)) { URL.revokeObjectURL(thumbUrls.get(vid)); thumbUrls.delete(vid); }
      if (prefetchedBlobs.has(vid)) { URL.revokeObjectURL(prefetchedBlobs.get(vid)); prefetchedBlobs.delete(vid); }
      try { await idbOp("tracks_audio", "readwrite", (s) => s.delete(vid)); } catch { /* */ }
      try { await idbOp("tracks_thumb", "readwrite", (s) => s.delete(vid)); } catch { /* */ }
      return { ok: true };
    }

    m = p.match(/^\/api\/playlists\/([A-Za-z0-9_-]+)$/);
    if (method === "DELETE" && m && m[1] !== "liked") {
      const db = await loadDB();
      delete db.playlists[m[1]];
      await saveDB(db);
      return { ok: true };
    }

    throw new Error("Route introuvable");
  }

  return {
    handleAPI,
    getServerBase,
    peekServerBaseSync,
    getLocalAudioUrl,
    prefetchLocalAudio,
    peekLocalAudioSync,
  };
})();

/* ============================================================ État & utilitaires */
const S = {
  lib: { tracks: [], playlists: {}, recent: [] },
  byId: {},
  downloads: {},
  online: navigator.onLine,
  queue: [], orig: [], qi: -1,
  shuffle: localStorage.getItem("shuffle") === "1",
  repeat: localStorage.getItem("repeat") || "off",
  autoplay: localStorage.getItem("autoplay") !== "0", // ON par défaut : ne s'arrête jamais !
  view: "home",
  search: { q: "", results: [], loading: false },
  lists: {},
  errors: 0,
  autoDL: localStorage.getItem("autoDL") !== "0",
  sleepEnd: 0,
  sleepStopAfterTrack: false,
  extendingQueue: false,
};

const AMBIENT_PALETTE = [
  "#1ed760", "#e8115b", "#8b5cf6", "#0ea5e9", "#f59e0b", "#ec4899",
  "#14b8a6", "#f43f5e", "#6366f1", "#10b981", "#d946ef", "#3b82f6",
];

const isMobile = () => window.innerWidth <= 768;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (sec) => {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const validDuration = () => {
  const ad = audio.duration;
  if (Number.isFinite(ad) && ad > 0 && ad < 86400) return ad;
  const cd = current()?.duration || 0;
  return Number.isFinite(cd) && cd > 0 ? cd : 0;
};
const isLocal = (t) => !!(t && S.byId[t.id]);
const thumb = (t) => {
  if (!t) return "./icon.svg";
  const l = S.byId[t.id];
  if (l && l.thumb_local) return l.thumb_local;
  return S.online && t.thumb ? t.thumb : "./icon.svg";
};
const slim = (t) => ({ id: t.id, title: t.title, artist: t.artist, duration: t.duration, thumb: t.thumb });
const liked = () => (S.lib.playlists.liked || { tracks: [] }).tracks;
const isLiked = (id) => liked().some((t) => t.id === id);
const current = () => S.queue[S.qi];

function updateAmbientColor(t) {
  let color = "#1ed760";
  if (t && t.id) {
    let h = 0;
    for (let i = 0; i < t.id.length; i++) h = (h * 31 + t.id.charCodeAt(i)) >>> 0;
    color = AMBIENT_PALETTE[h % AMBIENT_PALETTE.length];
  }
  document.documentElement.style.setProperty("--ambient", color);
}

async function api(path, opts = {}) {
  if (IS_NATIVE) return IOSBackend.handleAPI(path, opts);
  if (IS_PWA) return PWABackend.handleAPI(path, opts);
  const o = { ...opts };
  if (o.body && typeof o.body !== "string") {
    o.body = JSON.stringify(o.body);
    o.headers = { "Content-Type": "application/json" };
  }
  const r = await fetch(path, o);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Erreur ${r.status}`);
  return data;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (err ? " err" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}

function setStatusPill(text) {
  const el = $("#npStatus");
  el.textContent = text;
  el.classList.toggle("hidden", !text);
}

/* ------------------------------------------------------------ modales */
function openModal({ title, initial = "", placeholder = "", confirmText = null }) {
  return new Promise((resolve) => {
    const box = $("#modal");
    const inp = $("#modalInput");
    const txt = $("#modalText");
    $("#modalTitle").textContent = title;
    if (confirmText) {
      inp.classList.add("hidden");
      txt.textContent = confirmText;
      txt.classList.remove("hidden");
    } else {
      txt.classList.add("hidden");
      inp.classList.remove("hidden");
      inp.value = initial;
      inp.placeholder = placeholder;
    }
    box.classList.remove("hidden");
    if (!confirmText) setTimeout(() => inp.focus(), 50);

    const done = (val) => {
      box.classList.add("hidden");
      $("#modalOk").onclick = null;
      $("#modalCancel").onclick = null;
      inp.onkeydown = null;
      resolve(val);
    };
    $("#modalOk").onclick = () => done(confirmText ? true : inp.value);
    $("#modalCancel").onclick = () => done(null);
    inp.onkeydown = (e) => {
      if (e.key === "Enter") done(inp.value);
      if (e.key === "Escape") done(null);
    };
  });
}

/* ------------------------------------------------------------ données */
async function loadLibrary() {
  try {
    S.lib = await api("/api/library");
    S.byId = Object.fromEntries(S.lib.tracks.map((t) => [t.id, t]));
  } catch (e) { console.error(e); }
  renderPlaylists();
}

async function checkOnline() {
  let on = navigator.onLine;
  if (on) {
    try { on = (await api("/api/online")).online; } catch { on = false; }
  }
  const changed = on !== S.online;
  S.online = on;
  const n = $("#netStatus");
  n.className = "net " + (on ? "on" : "off");
  n.textContent = on ? "En ligne" : "Hors-ligne";
  $("#offlineBanner").classList.toggle("hidden", on);
  if (changed) render();
}

/* ------------------------------------------------------------ téléchargements (individuels & en masse) */
let dlTimer = null;
async function download(t, quiet = false) {
  if (isLocal(t)) return;
  if (!S.online) { if (!quiet) toast("Pas de connexion internet", true); return; }
  try {
    S.downloads[t.id] = await api(`/api/download/${t.id}`, { method: "POST", body: slim(t) });
    cacheLyricsInBackground(t);
    if (!quiet) toast(`Téléchargement : ${t.title}`);
    updateStates();
    pollDownloads();
  } catch (e) { if (!quiet) toast(e.message, true); }
}

function downloadMany(tracks) {
  if (!S.online) return toast("Pas de connexion internet", true);
  const todo = tracks.filter((t) => !isLocal(t) && S.downloads[t.id]?.status !== "downloading");
  if (!todo.length) return toast("Tous ces titres sont déjà téléchargés ✔");
  todo.forEach((t) => download(t, true));
  toast(`⤓ ${todo.length} titre(s) ajoutés aux téléchargements`);
}

function pollDownloads() {
  if (dlTimer) return;
  dlTimer = setInterval(async () => {
    try {
      const prev = { ...S.downloads };
      const cur = await api("/api/downloads");
      S.downloads = JSON.parse(JSON.stringify(cur));
      let finished = false;
      for (const [id, d] of Object.entries(S.downloads)) {
        const was = prev[id] && prev[id].status;
        if (d.status === "done" && was !== "done") finished = true;
        if (d.status === "error" && was === "downloading") toast(`Échec : ${d.title}`, true);
      }
      if (finished) {
        await loadLibrary();
        if (S.view === "library" || S.view === "home" || S.view.startsWith("playlist:")) render();
      }
      updateStates();
      if (!Object.values(S.downloads).some((d) => d.status === "downloading")) {
        clearInterval(dlTimer); dlTimer = null;
      }
    } catch { /* */ }
  }, 850);
}

function dlButtonHTML(id) {
  if (S.byId[id]) return `<button class="icon-btn dl-done" data-act="dlmenu" title="Téléchargé">⬇</button>`;
  const d = S.downloads[id];
  if (d && d.status === "downloading") {
    const pct = Math.round(d.progress || 0);
    return `<span class="prog">${pct > 0 ? pct + "%" : "…"}</span>`;
  }
  return `<button class="icon-btn" data-act="dl" title="Télécharger hors-ligne">⤓</button>`;
}

function eqHTML() {
  return `<span class="eq ${audio.paused ? "paused" : ""}"><i></i><i></i><i></i></span>`;
}

function updateStates() {
  $$(".dlslot").forEach((el) => { el.innerHTML = dlButtonHTML(el.dataset.id); });
  $$(".likebtn").forEach((el) => {
    const on = isLiked(el.dataset.id);
    el.textContent = on ? "♥" : "♡";
    el.classList.toggle("on", on);
  });
  const c = current();
  $$(".tr[data-id]").forEach((el) => {
    const isCur = !!c && el.dataset.id === c.id;
    el.classList.toggle("playing", isCur);
    el.classList.toggle("unavailable", !S.online && !S.byId[el.dataset.id]);
    const numSpan = $(".num-slot", el);
    if (numSpan) {
      numSpan.innerHTML = isCur ? eqHTML() : `<span class="n-idx">${+el.dataset.i + 1}</span>`;
    }
  });
  const lk = $("#npLike");
  const on = c && isLiked(c.id);
  lk.textContent = on ? "♥" : "♡";
  lk.classList.toggle("on", !!on);
}

/* ------------------------------------------------------------ likes & playlists */
async function toggleLike(t) {
  if (!t) return;
  const on = isLiked(t.id);
  try {
    await api(`/api/playlists/liked/${on ? "remove" : "add"}`, { method: "POST", body: { track: slim(t) } });
    await loadLibrary();
    toast(on ? "Retiré des titres likés" : "Ajouté aux titres likés ♥");
    if (!on && S.autoDL) download(t, true);
    if (S.view === "playlist:liked") render(); else updateStates();
  } catch (e) { toast(e.message, true); }
}

async function addToPlaylist(pid, t) {
  await api(`/api/playlists/${pid}/add`, { method: "POST", body: { track: slim(t) } });
  await loadLibrary();
  toast(`Ajouté à « ${S.lib.playlists[pid].name} »`);
}

async function createPlaylist(withTrack) {
  const name = await openModal({ title: "Nouvelle playlist", initial: "Ma playlist", placeholder: "Nom de la playlist" });
  if (name === null) return;
  const { id } = await api("/api/playlists", { method: "POST", body: { name } });
  if (withTrack) await addToPlaylist(id, withTrack);
  await loadLibrary();
  go("playlist:" + id);
}

async function importYoutubePlaylist() {
  if (!S.online) return toast("Connexion internet requise", true);
  const url = await openModal({
    title: "Importer une playlist YouTube",
    initial: "",
    placeholder: "https://www.youtube.com/playlist?list=...",
  });
  if (!url || !url.trim()) return;
  toast("Importation de la playlist en cours…");
  try {
    const res = await api("/api/import-playlist", { method: "POST", body: { url: url.trim() } });
    await loadLibrary();
    toast(`✔ « ${res.name} » importée (${res.count} titres)`);
    go("playlist:" + res.id);
  } catch (e) {
    toast(e.message || "Échec de l'importation", true);
  }
}

function renderPlaylists() {
  const box = $("#playlists");
  const pls = Object.entries(S.lib.playlists || {}).filter(([id]) => id !== "liked");
  box.innerHTML = pls.map(([id, p]) => `
    <a class="pl-item ${S.view === "playlist:" + id ? "active" : ""}" data-view="playlist:${id}">
      <span class="cover">♫</span><span class="ellipsis">${esc(p.name)}<br>
      <span class="muted small">${p.tracks.length} titre(s)</span></span></a>`).join("")
    || `<div class="muted small" style="padding:8px 12px">Créez une playlist avec ＋ ou 🔗</div>`;
}

/* ============================================================ Moteur Audio Zéro-Coupure + Radio Auto */
function getSyncAudioSrc(t) {
  if (!t) return null;
  if (!IS_NATIVE && !IS_PWA) return `/api/audio/${t.id}`;
  if (IS_NATIVE) {
    const lt = S.byId[t.id];
    if (lt && lt.audio_local) return lt.audio_local;
    return IOSBackend.peekStreamSync(t.id);
  }
  if (IS_PWA) {
    if (S.byId[t.id]) return PWABackend.peekLocalAudioSync(t.id);
    const base = PWABackend.peekServerBaseSync();
    return base ? `${base}/api/audio/${t.id}` : null;
  }
  return null;
}

async function prefetchTrack(t) {
  if (!t) return;
  try {
    if (IS_NATIVE && !S.byId[t.id]) {
      await IOSBackend.resolveStream(t.id, false);
    } else if (IS_PWA && S.byId[t.id]) {
      await PWABackend.prefetchLocalAudio(t.id);
    } else if (IS_PWA && S.online) {
      await PWABackend.getServerBase(false);
    }
  } catch { /* ignore prefetch error */ }
}

async function extendAutoplayQueue() {
  if (S.extendingQueue || !S.online || !S.autoplay) return false;
  const seed = current() || S.queue[S.queue.length - 1];
  if (!seed) return false;
  S.extendingQueue = true;
  try {
    const cleanTitle = (seed.title || "").replace(/\(.*?\)|\[.*?\]|official|video|audio|lyrics|clip/gi, "").trim();
    const query = seed.artist ? `${seed.artist} ${cleanTitle}`.trim() : `${cleanTitle} music`;
    const r = await api("/api/search?q=" + encodeURIComponent(query));
    const existingIds = new Set(S.queue.map((x) => x.id));
    const fresh = (r.results || []).filter((x) => x.id && !existingIds.has(x.id)).slice(0, 15);
    if (fresh.length) {
      S.queue.push(...fresh);
      S.orig.push(...fresh);
      saveSession();
      renderQueue();
      prefetchTrack(fresh[0]);
      return true;
    }
  } catch (e) {
    console.warn("Autoplay fetch failed:", e);
  } finally {
    S.extendingQueue = false;
  }
  return false;
}

function prefetchUpcoming() {
  if (!S.queue.length) return;
  const n1 = S.queue[S.qi + 1] || (S.repeat === "all" ? S.queue[0] : null);
  const n2 = S.queue[S.qi + 2];
  if (n1) prefetchTrack(n1);
  if (n2) prefetchTrack(n2);
  // Si on approche de la fin de la file, préparer la Radio Auto à l'avance !
  if (S.autoplay && S.online && S.repeat === "off" && S.qi >= S.queue.length - 2) {
    extendAutoplayQueue();
  }
}

function playList(list, i = 0, shuffle = null) {
  let items = list.slice();
  if (!S.online) {
    const target = items[i];
    items = items.filter(isLocal);
    i = Math.max(0, items.indexOf(target));
    if (!items.length) return toast("Aucun titre téléchargé ici – connectez-vous ou téléchargez des titres", true);
  }
  if (shuffle !== null) setShuffle(shuffle, false);
  S.orig = items.slice();
  S.queue = items;
  S.qi = i;
  if (S.shuffle) shuffleRest(true);
  S.errors = 0;
  loadCurrent(true);
}

function shuffleRest(fromStartPlaying) {
  const cur = S.queue[S.qi];
  const rest = S.queue.filter((_, k) => k !== S.qi);
  for (let k = rest.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [rest[k], rest[j]] = [rest[j], rest[k]];
  }
  S.queue = cur ? [cur, ...rest] : rest;
  S.qi = 0;
  if (!fromStartPlaying) renderQueue();
}

function setShuffle(on, reshuffle = true) {
  S.shuffle = on;
  localStorage.setItem("shuffle", on ? "1" : "0");
  $("#shuffleBtn").classList.toggle("on", on);
  if (!reshuffle || !S.queue.length) return;
  if (on) shuffleRest(false);
  else {
    const cur = current();
    S.queue = S.orig.slice();
    S.qi = Math.max(0, S.queue.findIndex((t) => cur && t.id === cur.id));
    renderQueue();
  }
  prefetchUpcoming();
}

function setRepeat(mode) {
  S.repeat = mode;
  localStorage.setItem("repeat", mode);
  const b = $("#repeatBtn");
  b.classList.toggle("on", mode !== "off");
  b.textContent = mode === "one" ? "↻¹" : "↻";
  b.title = { off: "Répéter : non", all: "Répéter : tout", one: "Répéter : ce titre" }[mode];
}

function setAutoplay(on) {
  S.autoplay = on;
  localStorage.setItem("autoplay", on ? "1" : "0");
  $("#autoplayBtn").classList.toggle("on", on);
  if (on) prefetchUpcoming();
}

let loadSeq = 0;
async function loadCurrent(autoplay, retryFresh = false, resumeTime = 0) {
  const t = current();
  if (!t) return;
  if (!S.online && !isLocal(t)) {
    toast("Titre non téléchargé – passage au suivant");
    return next(true);
  }
  const seq = ++loadSeq;
  updateNowPlaying();

  // Chemin SYNCHRONE (0 ms) : essentiel sur iOS verrouillé pour ne jamais perdre la session audio !
  const syncSrc = !retryFresh ? getSyncAudioSrc(t) : null;
  if (syncSrc) {
    audio.dataset.retried = "0";
    audio.src = syncSrc;
    if (resumeTime > 0) {
      audio.addEventListener("loadedmetadata", () => { audio.currentTime = resumeTime; }, { once: true });
    }
    if (autoplay) {
      setStatusPill(isLocal(t) ? "" : "Chargement…");
      audio.play().catch((err) => console.warn("play sync err:", err));
      recordRecent(t);
    }
    saveSession();
    return;
  }

  // Chemin ASYNCHRONE : maintient AVAudioSession vivant avec SILENT_WAV pendant la requête réseau
  if (autoplay) {
    setStatusPill("Chargement…");
    if (IS_NATIVE || IS_PWA) {
      try {
        audio.src = SILENT_WAV;
        audio.loop = true;
        audio.play().catch(() => {});
      } catch { /* */ }
    }
  }

  try {
    let src = `/api/audio/${t.id}`;
    if (IS_NATIVE) {
      const localTrack = S.byId[t.id];
      if (localTrack && localTrack.audio_local) {
        src = localTrack.audio_local;
      } else {
        const stream = await IOSBackend.resolveStream(t.id, retryFresh);
        if (seq !== loadSeq) return;
        src = stream.url;
      }
    } else if (IS_PWA) {
      if (S.byId[t.id]) {
        const localUrl = await PWABackend.getLocalAudioUrl(t.id);
        if (seq !== loadSeq) return;
        if (!localUrl) throw new Error("Fichier local introuvable");
        src = localUrl;
      } else {
        const base = await PWABackend.getServerBase(retryFresh);
        if (seq !== loadSeq) return;
        if (!base) throw new Error("Mode hors-ligne");
        src = `${base}/api/audio/${t.id}`;
      }
    }
    audio.loop = false;
    audio.dataset.retried = retryFresh ? "1" : "0";
    audio.src = src;
    if (resumeTime > 0) {
      audio.addEventListener("loadedmetadata", () => { audio.currentTime = resumeTime; }, { once: true });
    }
    if (autoplay) {
      await audio.play().catch(() => {});
      recordRecent(t);
    }
  } catch (e) {
    audio.loop = false;
    if (seq !== loadSeq) return;
    setStatusPill("");
    toast(`Lecture impossible : ${t.title}`, true);
    S.errors++;
    if (S.errors < 5) setTimeout(() => next(true), 1000);
  }
  saveSession();
}

function recordRecent(t) {
  api("/api/recent", { method: "POST", body: { track: slim(t) } }).then(() => {
    if (!S.lib.recent) S.lib.recent = [];
    S.lib.recent = [slim(t), ...S.lib.recent.filter((r) => r.id !== t.id)];
  }).catch(() => {});
}

async function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.sleepStopAfterTrack) {
    S.sleepStopAfterTrack = false;
    audio.pause();
    updatePlayBtn();
    toast("🌙 Minuterie : lecture arrêtée");
    return;
  }
  if (auto && S.repeat === "one") {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    return;
  }

  // Avance vers le prochain titre disponible dans la file
  let idx = S.qi + 1;
  while (idx < S.queue.length) {
    if (S.online || isLocal(S.queue[idx])) {
      S.qi = idx;
      return loadCurrent(true);
    }
    idx++;
  }

  // Fin de la file atteinte !
  if (S.repeat === "all" || !auto) {
    for (let k = 0; k < S.queue.length; k++) {
      if (S.online || isLocal(S.queue[k])) {
        S.qi = k;
        return loadCurrent(true);
      }
    }
  }

  // Radio Auto : ne JAMAIS couper la musique quand une chanson / liste se termine !
  if (auto && S.autoplay) {
    if (S.online) {
      setStatusPill("Radio Auto…");
      try {
        audio.src = SILENT_WAV;
        audio.loop = true;
        audio.play().catch(() => {});
      } catch { /* */ }
      const added = await extendAutoplayQueue();
      audio.loop = false;
      if (added && S.qi + 1 < S.queue.length) {
        S.qi++;
        return loadCurrent(true);
      }
    }
    // Repli hors-ligne ou sans nouveaux résultats : reboucle sur la file disponible
    for (let k = 0; k < S.queue.length; k++) {
      if (S.online || isLocal(S.queue[k])) {
        S.qi = k;
        return loadCurrent(true);
      }
    }
  }

  audio.pause();
  updatePlayBtn();
}

function prev() {
  if (!S.queue.length) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  S.qi = S.qi > 0 ? S.qi - 1 : (S.queue.length - 1);
  loadCurrent(true);
}

function togglePlay() {
  if (!current()) {
    const src = S.lib.tracks.length ? S.lib.tracks : (S.lib.recent?.length ? S.lib.recent : liked());
    if (src.length) playList(src, 0);
    return;
  }
  const hasSrc = audio.getAttribute("src");
  if (!hasSrc || hasSrc === SILENT_WAV) return loadCurrent(true);
  audio.paused ? audio.play().catch(() => loadCurrent(true)) : audio.pause();
}

function addToQueue(t, nextUp) {
  if (!S.queue.length) return playList([t], 0);
  if (nextUp) S.queue.splice(S.qi + 1, 0, t); else S.queue.push(t);
  S.orig.push(t);
  renderQueue();
  saveSession();
  prefetchUpcoming();
  toast(nextUp ? "Lu juste après" : "Ajouté à la file d'attente");
}

function updatePlayBtn() {
  const paused = audio.paused || audio.getAttribute("src") === SILENT_WAV;
  const icon = paused ? "▶" : "❚❚";
  $("#playBtn").textContent = icon;
  $("#miniPlayBtn").textContent = icon;
  $("#player").classList.toggle("is-playing", !paused);
  $$(".eq").forEach((el) => el.classList.toggle("paused", paused));
}

function updateMediaPosition() {
  if (!("mediaSession" in navigator) || !navigator.mediaSession.setPositionState) return;
  const d = validDuration();
  if (d > 0) {
    try {
      navigator.mediaSession.setPositionState({
        duration: d,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(Math.max(0, audio.currentTime || 0), d),
      });
    } catch { /* */ }
  }
}

function updateNowPlaying() {
  const t = current();
  $("#npTitle").textContent = t ? t.title : "Aucun titre";
  $("#npArtist").textContent = t ? (t.artist || "Nghma") : "Choisissez une chanson";
  const img = $("#npThumb");
  delete img.dataset.fb;
  img.src = thumb(t);
  updateAmbientColor(t);
  applyPlaybackMode();
  if (t && (!$("#lyricsPanel").classList.contains("hidden") || isLocal(t))) {
    loadLyricsForTrack(t);
  }
  document.title = t ? `${t.title} • ${t.artist}` : "Nghma";
  if (t && "mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title,
        artist: t.artist || "Nghma",
        album: "Nghma",
        artwork: [{ src: new URL(thumb(t), location.href).href, sizes: "512x512" }],
      });
    } catch { /* */ }
  }
  updateStates();
  renderQueue();
}

function saveSession() {
  try {
    localStorage.setItem("session", JSON.stringify({ queue: S.queue.slice(0, 80).map(slim), qi: S.qi }));
  } catch { /* */ }
}

function restoreSession() {
  try {
    const s = JSON.parse(localStorage.getItem("session") || "null");
    if (s && s.queue && s.queue.length) {
      S.queue = s.queue; S.orig = s.queue.slice(); S.qi = Math.min(Math.max(0, s.qi), s.queue.length - 1);
      updateNowPlaying();
    }
  } catch { /* */ }
}

/* ---- Watchdog anti-blocage réseau & événements audio */
let stallTimer = null;
let prefetchedNearEnd = false;

function clearStallWatchdog() {
  if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
}

function armStallWatchdog() {
  clearStallWatchdog();
  const t = current();
  if (!t || audio.paused || !S.online || isLocal(t)) return;
  const stuckAt = audio.currentTime || 0;
  stallTimer = setTimeout(() => {
    if (!audio.paused && Math.abs((audio.currentTime || 0) - stuckAt) < 0.3 && current()?.id === t.id) {
      if (IS_NATIVE) IOSBackend.invalidateStream(t.id);
      loadCurrent(true, true, stuckAt);
    }
  }, 10000);
}

audio.addEventListener("play", updatePlayBtn);
audio.addEventListener("pause", () => { clearStallWatchdog(); updatePlayBtn(); });
audio.addEventListener("playing", () => {
  clearStallWatchdog();
  if (audio.getAttribute("src") === SILENT_WAV) return;
  setStatusPill("");
  S.errors = 0;
  prefetchedNearEnd = false;
  updatePlayBtn();
  updateMediaPosition();
  prefetchUpcoming();
});
audio.addEventListener("waiting", () => {
  if (audio.getAttribute("src") === SILENT_WAV) return;
  setStatusPill("Chargement…");
  armStallWatchdog();
});
audio.addEventListener("stalled", armStallWatchdog);
audio.addEventListener("loadedmetadata", updateMediaPosition);
audio.addEventListener("ended", () => {
  clearStallWatchdog();
  if (audio.getAttribute("src") === SILENT_WAV) return;
  next(true);
});
audio.addEventListener("error", () => {
  clearStallWatchdog();
  const t = current();
  if (!audio.getAttribute("src") || audio.getAttribute("src") === SILENT_WAV || !t) return;
  if ((IS_NATIVE || IS_PWA) && !isLocal(t) && audio.dataset.retried !== "1") {
    const resumeAt = audio.currentTime > 2 ? audio.currentTime : 0;
    if (IS_NATIVE) IOSBackend.invalidateStream(t.id);
    loadCurrent(true, true, resumeAt);
    return;
  }
  S.errors++;
  setStatusPill("");
  toast(`Lecture impossible : ${t.title}`, true);
  if (S.errors < 5) setTimeout(() => next(true), 1000);
  else { S.errors = 0; audio.pause(); }
});
audio.addEventListener("timeupdate", () => {
  if (seeking || audio.getAttribute("src") === SILENT_WAV) return;
  const d = validDuration();
  const cur = audio.currentTime || 0;
  $("#curTime").textContent = fmt(cur);
  $("#durTime").textContent = fmt(d);
  const v = d ? Math.min(1000, (cur / d) * 1000) : 0;
  const pct = (v / 10) + "%";
  seekBar.value = v;
  seekBar.style.setProperty("--p", pct);
  $("#miniBar").style.width = pct;

  // Pré-charge la chanson suivante 25 secondes avant la fin
  if (d > 30 && d - cur <= 25 && !prefetchedNearEnd) {
    prefetchedNearEnd = true;
    prefetchUpcoming();
  }
  syncActiveLyricLine(cur);
  // Minuterie de veille
  if (S.sleepEnd && Date.now() >= S.sleepEnd) {
    S.sleepEnd = 0;
    audio.pause();
    updatePlayBtn();
    $("#sleepBtn").classList.remove("on");
    $("#mobSleepBtn").classList.remove("on");
    toast("🌙 Minuterie : bonne nuit !");
  }
});

const seekBar = $("#seekBar");
let seeking = false;
seekBar.addEventListener("input", () => {
  seeking = true;
  const d = validDuration();
  seekBar.style.setProperty("--p", seekBar.value / 10 + "%");
  $("#curTime").textContent = fmt((seekBar.value / 1000) * d);
});
seekBar.addEventListener("change", () => {
  const d = validDuration();
  if (d) {
    audio.currentTime = (seekBar.value / 1000) * d;
    updateMediaPosition();
  }
  seeking = false;
});

const vol = $("#volume");
function setVolume(v) {
  vol.value = v;
  audio.volume = v / 100;
  audio.muted = false;
  vol.style.setProperty("--p", v + "%");
  $("#muteBtn").textContent = v == 0 ? "🔇" : v < 50 ? "🔉" : "🔊";
  localStorage.setItem("volume", v);
}
vol.addEventListener("input", () => setVolume(+vol.value));
$("#muteBtn").addEventListener("click", () => {
  audio.muted = !audio.muted;
  $("#muteBtn").textContent = audio.muted ? "🔇" : "🔊";
  vol.style.setProperty("--p", (audio.muted ? 0 : vol.value) + "%");
});

function openSleepMenu(e) {
  e.stopPropagation();
  const setTimer = (mins, afterTrack = false) => {
    S.sleepStopAfterTrack = afterTrack;
    S.sleepEnd = mins ? Date.now() + mins * 60000 : 0;
    const active = Boolean(mins || afterTrack);
    $("#sleepBtn").classList.toggle("on", active);
    $("#mobSleepBtn").classList.toggle("on", active);
    if (afterTrack) toast("🌙 Arrêt à la fin de ce titre");
    else if (mins) toast(`🌙 Arrêt dans ${mins} minutes`);
    else toast("Minuterie désactivée");
  };
  showCustomMenu(e, [
    ["🌙 15 minutes", () => setTimer(15)],
    ["🌙 30 minutes", () => setTimer(30)],
    ["🌙 60 minutes", () => setTimer(60)],
    ["⏭ Fin du titre actuel", () => setTimer(0, true)],
    "-",
    ["✕ Désactiver la minuterie", () => setTimer(0, false)],
  ]);
}

$("#playBtn").addEventListener("click", togglePlay);
$("#miniPlayBtn").addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
$("#nextBtn").addEventListener("click", () => next(false));
$("#miniNextBtn").addEventListener("click", (e) => { e.stopPropagation(); next(false); });
$("#prevBtn").addEventListener("click", prev);
$("#shuffleBtn").addEventListener("click", () => setShuffle(!S.shuffle));
$("#repeatBtn").addEventListener("click", () =>
  setRepeat({ off: "all", all: "one", one: "off" }[S.repeat]));
$("#autoplayBtn").addEventListener("click", () => {
  setAutoplay(!S.autoplay);
  toast(S.autoplay ? "∞ Radio Auto activée : lecture continue" : "Radio Auto désactivée");
});
$("#sleepBtn").addEventListener("click", openSleepMenu);
$("#mobSleepBtn").addEventListener("click", openSleepMenu);
$("#npLike").addEventListener("click", (e) => { e.stopPropagation(); toggleLike(current()); });

$("#nowTap").addEventListener("click", (e) => {
  if (!isMobile() || e.target.closest("button")) return;
  if (current()) $("#player").classList.add("expanded");
});
$("#collapsePlayer").addEventListener("click", () => $("#player").classList.remove("expanded"));

/* ============================================================ Paroles Karaoké (LRCLIB + Cache Hors-ligne) & Modes Vitesse */
let currentLyrics = { id: "", synced: [], plain: "" };
let activeLyricIdx = -1;
let speedMode = { rate: 1, pitch: true, label: "1×" };

function applyPlaybackMode() {
  try {
    audio.preservesPitch = speedMode.pitch;
    audio.mozPreservesPitch = speedMode.pitch;
    audio.webkitPreservesPitch = speedMode.pitch;
    audio.playbackRate = speedMode.rate;
  } catch { /* */ }
}

function openSpeedMenu(e) {
  e.stopPropagation();
  const setMode = (rate, pitch, label, msg) => {
    speedMode = { rate, pitch, label };
    const b = $("#speedBtn");
    b.textContent = label;
    b.classList.toggle("on", rate !== 1);
    applyPlaybackMode();
    updateMediaPosition();
    toast(msg);
  };
  showCustomMenu(e, [
    ["🐢 0.85× Slowed (Grave / Chill)", () => setMode(0.85, false, "0.85×", "🐢 Mode Slowed activé")],
    ["🎵 1.0× Normal (Original)", () => setMode(1, true, "1×", "🎵 Vitesse normale")],
    ["🔥 1.15× Nightcore (Énergique)", () => setMode(1.15, false, "1.15×", "🔥 Mode Nightcore activé")],
    ["⏩ 1.25× Rapide (Voix préservée)", () => setMode(1.25, true, "1.25×", "⏩ Vitesse 1.25×")],
    ["⏩ 1.5× Très rapide", () => setMode(1.5, true, "1.5×", "⏩ Vitesse 1.5×")],
  ]);
}

function cleanLyricsQuery(t) {
  let raw = `${t.artist || ""} ${t.title || ""}`
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .replace(/\b(official|music|video|audio|lyrics|paroles|clip|officiel|hd|4k|feat\.?|ft\.?)\b/gi, " ")
    .replace(/[|•\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return raw || t.title || "";
}

function parseLRC(lrcText) {
  const lines = [];
  for (const row of String(lrcText || "").split("\n")) {
    const m = row.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
    if (m) {
      const sec = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
      const text = m[3].trim();
      if (text) lines.push({ t: sec, text });
    }
  }
  lines.sort((a, b) => a.t - b.t);
  return lines;
}

async function fetchLyricsData(t) {
  if (!t || !t.id) return null;
  try {
    const cached = localStorage.getItem("lyr_" + t.id);
    if (cached) return JSON.parse(cached);
  } catch { /* */ }
  if (!S.online) return null;
  const q = cleanLyricsQuery(t);
  if (!q) return null;
  const r = await fetch("https://lrclib.net/api/search?q=" + encodeURIComponent(q));
  if (!r.ok) return null;
  const arr = await r.json();
  if (!Array.isArray(arr) || !arr.length) return null;
  const best = arr.find((x) => x.syncedLyrics) || arr.find((x) => x.plainLyrics);
  if (!best) return null;
  const obj = {
    synced: best.syncedLyrics ? parseLRC(best.syncedLyrics) : [],
    plain: best.plainLyrics || "",
  };
  try { localStorage.setItem("lyr_" + t.id, JSON.stringify(obj)); } catch { /* quota */ }
  return obj;
}

function cacheLyricsInBackground(t) {
  fetchLyricsData(t).catch(() => {});
}

async function loadLyricsForTrack(t) {
  const box = $("#lyricsBody");
  if (!t) {
    box.innerHTML = '<div class="empty">Lancez un titre pour afficher ses paroles.</div>';
    return;
  }
  if (currentLyrics.id === t.id && (currentLyrics.synced.length || currentLyrics.plain)) {
    renderLyricsDOM();
    return;
  }
  currentLyrics = { id: t.id, synced: [], plain: "" };
  activeLyricIdx = -1;
  box.innerHTML = '<div class="spinner"></div>';
  try {
    const data = await fetchLyricsData(t);
    if (current()?.id !== t.id) return;
    if (!data || (!data.synced.length && !data.plain)) {
      box.innerHTML = `<div class="empty">Paroles introuvables pour « ${esc(t.title)} ».</div>`;
      return;
    }
    currentLyrics = { id: t.id, synced: data.synced || [], plain: data.plain || "" };
    renderLyricsDOM();
  } catch {
    box.innerHTML = '<div class="empty">Impossible de charger les paroles.</div>';
  }
}

function renderLyricsDOM() {
  const box = $("#lyricsBody");
  if (currentLyrics.synced.length) {
    box.innerHTML = currentLyrics.synced.map((l, idx) =>
      `<div class="lyric-line" data-idx="${idx}" data-t="${l.t}">${esc(l.text)}</div>`
    ).join("");
    syncActiveLyricLine(audio.currentTime || 0, true);
  } else if (currentLyrics.plain) {
    box.innerHTML = `<div class="lyric-line plain">${esc(currentLyrics.plain)}</div>`;
  }
}

$("#lyricsBody").addEventListener("click", (e) => {
  const line = e.target.closest(".lyric-line[data-t]");
  if (!line) return;
  audio.currentTime = parseFloat(line.dataset.t);
  if (audio.paused) audio.play().catch(() => {});
});

function syncActiveLyricLine(curTime, forceScroll = false) {
  if ($("#lyricsPanel").classList.contains("hidden") || !currentLyrics.synced.length) return;
  const arr = currentLyrics.synced;
  let idx = -1;
  for (let i = 0; i < arr.length; i++) {
    if (curTime + 0.25 >= arr[i].t) idx = i;
    else break;
  }
  if (idx === activeLyricIdx && !forceScroll) return;
  activeLyricIdx = idx;
  const nodes = $$(".lyric-line", $("#lyricsBody"));
  nodes.forEach((n, k) => n.classList.toggle("active", k === idx));
  if (idx >= 0 && nodes[idx]) {
    nodes[idx].scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function toggleLyricsPanel() {
  const panel = $("#lyricsPanel");
  const opening = panel.classList.contains("hidden");
  if (opening) {
    $("#queuePanel").classList.add("hidden");
    $("#queueBtn").classList.remove("on");
    panel.classList.remove("hidden");
    $("#lyricsBtn").classList.add("on");
    $("#mobLyricsBtn").classList.add("on");
    loadLyricsForTrack(current());
  } else {
    panel.classList.add("hidden");
    $("#lyricsBtn").classList.remove("on");
    $("#mobLyricsBtn").classList.remove("on");
  }
}

$("#speedBtn").addEventListener("click", openSpeedMenu);
$("#lyricsBtn").addEventListener("click", toggleLyricsPanel);
$("#mobLyricsBtn").addEventListener("click", toggleLyricsPanel);
$("#closeLyrics").addEventListener("click", toggleLyricsPanel);

$("#queueBtn").addEventListener("click", () => {
  $("#lyricsPanel").classList.add("hidden");
  $("#lyricsBtn").classList.remove("on");
  $("#mobLyricsBtn").classList.remove("on");
  $("#queuePanel").classList.toggle("hidden");
  $("#queueBtn").classList.toggle("on");
  renderQueue();
});
$("#closeQueue").addEventListener("click", () => {
  $("#queuePanel").classList.add("hidden");
  $("#queueBtn").classList.remove("on");
});
$("#clearQueue").addEventListener("click", () => {
  const c = current();
  S.queue = c ? [c] : []; S.orig = S.queue.slice(); S.qi = c ? 0 : -1;
  renderQueue(); saveSession();
});
$("#newPlaylist").addEventListener("click", () => createPlaylist());
$("#importPlaylistBtn").addEventListener("click", () => importYoutubePlaylist());

if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  try {
    ms.setActionHandler("play", () => audio.play().catch(() => loadCurrent(true)));
    ms.setActionHandler("pause", () => audio.pause());
    ms.setActionHandler("nexttrack", () => next(false));
    ms.setActionHandler("previoustrack", prev);
    ms.setActionHandler("seekto", (d) => {
      if (d.seekTime != null) {
        audio.currentTime = d.seekTime;
        updateMediaPosition();
      }
    });
  } catch { /* */ }
}

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (e.code === "ArrowRight" && e.ctrlKey) next(false);
  else if (e.code === "ArrowLeft" && e.ctrlKey) prev();
  else if (e.code === "ArrowRight") audio.currentTime = Math.min(validDuration(), audio.currentTime + 5);
  else if (e.code === "ArrowLeft") audio.currentTime = Math.max(0, audio.currentTime - 5);
  else if (e.code === "ArrowUp") { e.preventDefault(); setVolume(Math.min(100, +vol.value + 5)); }
  else if (e.code === "ArrowDown") { e.preventDefault(); setVolume(Math.max(0, +vol.value - 5)); }
});

/* ------------------------------------------------------------ rendu : listes */
let listSeq = 0;
function trackList(list, ctx = {}) {
  const lid = "l" + (++listSeq);
  S.lists[lid] = { list, ctx };
  if (!list.length) return `<div class="empty">${ctx.empty || "Rien ici pour l'instant."}</div>`;
  const c = current();
  return `<div class="tracks" data-lid="${lid}">
    <div class="tr head"><div class="num">#</div><div>Titre</div><div class="dur">⏱</div><div></div></div>
    ${list.map((t, i) => {
      const isCur = c && c.id === t.id;
      return `
      <div class="tr ${isCur ? "playing" : ""} ${!S.online && !isLocal(t) ? "unavailable" : ""}" data-i="${i}" data-id="${esc(t.id)}">
        <div class="num"><span class="num-slot">${isCur ? eqHTML() : `<span class="n-idx">${i + 1}</span>`}</span><button data-act="play" title="Lire">▶</button></div>
        <div class="info"><img loading="lazy" src="${esc(thumb(t))}" alt="">
          <div class="meta"><div class="title ellipsis">${esc(t.title)}</div>
          <div class="artist ellipsis">${esc(t.artist)}</div></div></div>
        <div class="dur">${t.duration ? fmt(t.duration) : ""}</div>
        <div class="ops">
          <button class="icon-btn likebtn ${isLiked(t.id) ? "on" : ""}" data-id="${esc(t.id)}" data-act="like" title="J'aime">${isLiked(t.id) ? "♥" : "♡"}</button>
          <span class="dlslot" data-id="${esc(t.id)}">${dlButtonHTML(t.id)}</span>
          <button class="icon-btn" data-act="more" title="Plus d'options">⋯</button>
        </div>
      </div>`;
    }).join("")}
  </div>`;
}

function cards(list, ctx = {}) {
  const lid = "l" + (++listSeq);
  S.lists[lid] = { list, ctx };
  return `<div class="cards" data-lid="${lid}">${list.map((t, i) => `
    <div class="card" data-i="${i}" data-act="play">
      <img loading="lazy" src="${esc(thumb(t))}" alt="">
      <div class="t ellipsis">${esc(t.title)}</div><div class="a ellipsis">${esc(t.artist)}</div>
      <button class="fab" data-act="play">▶</button>
    </div>`).join("")}</div>`;
}

view.addEventListener("click", (e) => {
  const box = e.target.closest("[data-lid]");
  const row = e.target.closest("[data-i]");
  if (!box || !row || !S.lists[box.dataset.lid]) return;
  const { list, ctx } = S.lists[box.dataset.lid];
  const i = +row.dataset.i;
  const t = list[i];
  const actEl = e.target.closest("[data-act]");
  const act = actEl ? actEl.dataset.act : (isMobile() && row.classList.contains("tr") ? "play" : null);
  if (!act) return;
  if (act === "play") {
    if (ctx.single) playList([t], 0); else playList(list, i);
  } else if (act === "like") toggleLike(t);
  else if (act === "dl") download(t);
  else if (act === "dlmenu" || act === "more") openMenu(e, t, ctx);
});
view.addEventListener("dblclick", (e) => {
  const row = e.target.closest(".tr[data-i]");
  const box = e.target.closest("[data-lid]");
  if (!row || !box || e.target.closest("button") || !S.lists[box.dataset.lid]) return;
  const { list } = S.lists[box.dataset.lid];
  playList(list, +row.dataset.i);
});
view.addEventListener("contextmenu", (e) => {
  const row = e.target.closest("[data-i]");
  const box = e.target.closest("[data-lid]");
  if (!row || !box || !S.lists[box.dataset.lid]) return;
  e.preventDefault();
  const { list, ctx } = S.lists[box.dataset.lid];
  openMenu(e, list[+row.dataset.i], ctx);
});

/* ------------------------------------------------------------ menu contextuel */
const menu = $("#menu");
function showCustomMenu(e, items) {
  menu.innerHTML = "";
  items.forEach((it) => {
    if (it === "-") { menu.insertAdjacentHTML("beforeend", '<div class="sep"></div>'); return; }
    const b = document.createElement("button");
    b.textContent = it[0];
    b.onclick = () => { closeMenu(); Promise.resolve(it[1]()).catch((er) => toast(er.message, true)); };
    menu.appendChild(b);
  });
  menu.classList.remove("hidden");
  if (!isMobile()) {
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(e.clientX || innerWidth - 260, innerWidth - r.width - 8) + "px";
    menu.style.top = Math.min(e.clientY || innerHeight - 300, innerHeight - r.height - 8) + "px";
  }
}

function openMenu(e, t, ctx = {}) {
  e.stopPropagation();
  const items = [
    ["▶ Lire ensuite", () => addToQueue(t, true)],
    ["☰ Ajouter à la file d'attente", () => addToQueue(t, false)],
    "-",
    [isLiked(t.id) ? "♡ Retirer des titres likés" : "♥ Ajouter aux titres likés", () => toggleLike(t)],
  ];
  if (isLocal(t)) items.push(["🗑 Supprimer le téléchargement", () => removeDownload(t)]);
  else items.push(["⤓ Télécharger (hors-ligne)", () => download(t)]);
  if (t.artist && S.online) {
    items.push([`🔍 Plus de « ${t.artist.slice(0, 22)} »`, () => { S.search.q = t.artist; go("search"); doSearch(); }]);
  }
  if (ctx.playlist && ctx.playlist !== "liked")
    items.push(["✕ Retirer de cette playlist", () => removeFromPlaylist(ctx.playlist, t)]);
  items.push("-", ["＋ Nouvelle playlist…", () => createPlaylist(t)]);
  for (const [id, p] of Object.entries(S.lib.playlists)) {
    if (id !== "liked") items.push([`♫ Ajouter à « ${p.name} »`, () => addToPlaylist(id, t)]);
  }
  showCustomMenu(e, items);
}
function closeMenu() { menu.classList.add("hidden"); }
document.addEventListener("click", (e) => { if (!menu.contains(e.target)) closeMenu(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
$("#main").addEventListener("scroll", closeMenu);

async function removeDownload(t) {
  if (current() && current().id === t.id && !S.online) audio.pause();
  await api(`/api/library/${t.id}`, { method: "DELETE" });
  await loadLibrary();
  toast("Téléchargement supprimé");
  if (S.view === "library" || S.view === "home") render(); else updateStates();
}

async function removeFromPlaylist(pid, t) {
  await api(`/api/playlists/${pid}/remove`, { method: "POST", body: { track: slim(t) } });
  await loadLibrary();
  render();
}

/* ------------------------------------------------------------ file d'attente */
function renderQueue() {
  if ($("#queuePanel").classList.contains("hidden")) return;
  const box = $("#queueList");
  if (!S.queue.length) { box.innerHTML = '<div class="empty">File vide</div>'; return; }
  const row = (t, k) => `<div class="q-item ${k === S.qi ? "cur" : ""}" data-k="${k}">
      <img src="${esc(thumb(t))}" alt=""><div class="qm"><div class="qt ellipsis">${esc(t.title)}</div>
      <div class="muted small ellipsis">${esc(t.artist)}</div></div>
      ${k === S.qi ? eqHTML() : (isLocal(t) ? '<span class="dl-done small" title="Téléchargé">⬇</span>' : "")}</div>`;
  const cur = current();
  box.innerHTML = `<div class="q-label">En cours</div>${cur ? row(cur, S.qi) : ""}
    <div class="q-label">Ensuite ${S.autoplay ? '<span class="muted" style="font-weight:400">• ∞ Radio Auto</span>' : ""}</div>
    ${S.queue.map((t, k) => (k > S.qi ? row(t, k) : "")).join("") || '<div class="muted small">La Radio Auto ajoutera des titres à la fin</div>'}`;
}
$("#queueList").addEventListener("click", (e) => {
  const it = e.target.closest(".q-item");
  if (!it) return;
  S.qi = +it.dataset.k;
  loadCurrent(true);
});

/* ------------------------------------------------------------ vues */
const GENRES = [
  ["Top Maroc", "top hits maroc 2026", "linear-gradient(135deg,#e8115b,#9b0b3c)"],
  ["Rap marocain", "rap marocain", "linear-gradient(135deg,#8b5cf6,#4c1d95)"],
  ["Raï", "rai music", "linear-gradient(135deg,#2563eb,#1e1b4b)"],
  ["Chaabi", "chaabi marocain", "linear-gradient(135deg,#db2777,#831843)"],
  ["Gnaoua", "gnawa music", "linear-gradient(135deg,#0d9488,#134e4a)"],
  ["Pop Hits", "top pop hits", "linear-gradient(135deg,#16a34a,#14532d)"],
  ["Rap français", "rap français hits", "linear-gradient(135deg,#ea580c,#7c2d12)"],
  ["Musique arabe", "arabic hits", "linear-gradient(135deg,#d97706,#78350f)"],
  ["Lo-fi / Chill", "lofi chill beats", "linear-gradient(135deg,#38bdf8,#0369a1)"],
  ["Coran", "quran recitation", "linear-gradient(135deg,#10b981,#064e3b)"],
  ["Afro / Amapiano", "afrobeats amapiano hits", "linear-gradient(135deg,#f43f5e,#881337)"],
  ["Workout", "workout music mix", "linear-gradient(135deg,#52525b,#18181b)"],
];

function go(v) {
  S.view = v;
  $("#player").classList.remove("expanded");
  $$("#sidebar [data-view]").forEach((a) => a.classList.toggle("active", a.dataset.view === v));
  render();
  $("#main").scrollTop = 0;
}
document.getElementById("sidebar").addEventListener("click", (e) => {
  const a = e.target.closest("[data-view]");
  if (a) go(a.dataset.view);
});

function render() {
  S.lists = {};
  const v = S.view;
  if (v === "home") return renderHome();
  if (v === "search") return renderSearch();
  if (v === "library") return renderLibrary();
  if (v === "playlists") return renderPlaylistsPage();
  if (v.startsWith("playlist:")) return renderPlaylist(v.slice(9));
}

function renderHome() {
  let recent = (S.lib.recent || []).slice(0, 12);
  if (!S.online) recent = recent.filter(isLocal);
  const dl = S.lib.tracks.slice(0, 12);
  view.innerHTML = `
    ${S.online ? `<div class="search-row" style="margin-bottom:8px">
      <div class="searchbox"><span>⌕</span>
        <input id="homeSearch" type="search" enterkeyhint="search" placeholder="Artistes, chansons, albums…"></div>
      <button class="btn" id="homeImportBtn" title="Importer une playlist YouTube">🔗 Importer Playlist</button>
    </div>` : ""}
    ${recent.length ? `<div class="sec-head"><h2>Écoutés récemment</h2></div>${cards(recent)}` : ""}
    ${dl.length ? `<div class="sec-head"><h2>Disponibles hors-ligne</h2><button class="link" id="seeAllDl">Tout voir</button></div>${cards(dl)}` : ""}
    ${S.online ? `<h2>Explorer par ambiance</h2><div class="genres">${GENRES.map(([n, , bg], i) =>
      `<div class="genre" style="background:${bg}" data-g="${i}">${esc(n)}</div>`).join("")}</div>` : ""}
    ${!recent.length && !dl.length && !S.online ? `<div class="empty">Vous êtes hors-ligne et aucun titre n'est téléchargé.<br>Connectez-vous pour rechercher et enregistrer vos musiques.</div>` : ""}`;
  const hs = $("#homeSearch");
  if (hs) hs.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && hs.value.trim()) { S.search.q = hs.value.trim(); hs.blur(); go("search"); doSearch(); }
  });
  const hib = $("#homeImportBtn");
  if (hib) hib.onclick = () => importYoutubePlaylist();
  const sad = $("#seeAllDl");
  if (sad) sad.onclick = () => go("library");
  $$(".genre", view).forEach((g) => g.addEventListener("click", () => {
    S.search.q = GENRES[+g.dataset.g][1]; go("search"); doSearch();
  }));
}

function renderSearch() {
  view.innerHTML = `
    <div class="search-row">
      <div class="searchbox"><span>⌕</span>
        <input id="q" type="search" enterkeyhint="search" placeholder="Artistes, titres…" value="${esc(S.search.q)}" ${S.online ? "" : "disabled"}></div>
      ${S.online ? `<button class="btn" id="srchImportBtn">🔗 Importer Playlist</button>` : ""}
    </div>
    <div class="chips">${GENRES.slice(0, 8).map(([n, q]) =>
      `<button class="chip ${S.search.q === q ? "active" : ""}" data-q="${esc(q)}">${esc(n)}</button>`).join("")}</div>
    <div id="results"></div>`;
  const q = $("#q");
  if (!isMobile() || !S.search.q) q.focus();
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { S.search.q = q.value.trim(); q.blur(); doSearch(); }
  });
  const sib = $("#srchImportBtn");
  if (sib) sib.onclick = () => importYoutubePlaylist();
  $$(".chip", view).forEach((c) => c.addEventListener("click", () => {
    S.search.q = c.dataset.q; q.value = c.dataset.q; doSearch();
  }));
  renderResults();
}

function renderResults() {
  const box = $("#results");
  if (!box) return;
  if (!S.online) {
    box.innerHTML = `<div class="empty">La recherche nécessite internet.<br>Vos titres téléchargés restent disponibles dans « Téléchargés ».</div>`;
    return;
  }
  if (S.search.loading) { box.innerHTML = '<div class="spinner"></div>'; return; }
  if (S.search.error) { box.innerHTML = `<div class="empty">Erreur : ${esc(S.search.error)}</div>`; return; }
  if (!S.search.q) { box.innerHTML = ""; return; }
  const res = S.search.results;
  const missing = res.filter((t) => !isLocal(t)).length;
  box.innerHTML = `
    <div class="sec-head">
      <h2>Résultats pour « ${esc(S.search.q)} »</h2>
      ${res.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn accent-btn" id="srchPlayAll">▶ Tout lire</button>
        ${missing ? `<button class="btn" id="srchDlAll">⤓ Tout télécharger (${missing})</button>` : ""}
      </div>` : ""}
    </div>` + trackList(res, { empty: "Aucun résultat." });
  const pa = $("#srchPlayAll");
  if (pa) pa.onclick = () => playList(res, 0, false);
  const da = $("#srchDlAll");
  if (da) da.onclick = () => downloadMany(res);
}

let searchSeq = 0;
async function doSearch() {
  const q = S.search.q;
  if (!q) return;
  const my = ++searchSeq;
  S.search.loading = true; S.search.error = null;
  renderResults();
  try {
    const r = await api("/api/search?q=" + encodeURIComponent(q));
    if (my !== searchSeq) return;
    S.search.results = r.results;
  } catch (e) {
    if (my !== searchSeq) return;
    S.search.error = e.message; S.search.results = [];
  }
  S.search.loading = false;
  if (S.view === "search") renderResults();
}

function renderLibrary() {
  const tr = S.lib.tracks;
  const size = tr.reduce((a, t) => a + (t.size || 0), 0);
  view.innerHTML = `
    <div class="hero"><div class="art" style="background:linear-gradient(135deg,#1ed760,#047857)">⬇</div>
      <div><div class="kind">Hors-ligne</div><h1>Téléchargés</h1>
      <div class="muted">${tr.length} titre(s) • ${(size / 1048576).toFixed(1)} Mo • écoute sans Wi-Fi</div></div></div>
    <div class="actions">
      <button class="btn-play" id="playAll" title="Tout lire">▶</button>
      <button class="icon-btn big ${S.shuffle ? "on" : ""}" id="shufAll" title="Lecture aléatoire">⤮</button>
      ${tr.length > 3 ? `<div class="filter-bar"><span>⌕</span><input id="libFilter" type="search" placeholder="Filtrer vos titres…"></div>` : ""}
      <button class="btn" id="exportLibBtn" title="Sauvegarder vos playlists en JSON">💾 Sauvegarder</button>
      <label class="muted small" style="margin-left:auto;display:flex;gap:6px;align-items:center;cursor:pointer">
        <input type="checkbox" id="autoDL" ${S.autoDL ? "checked" : ""}> Télécharger auto. les likés</label>
    </div>
    <div id="libTrackBox">${trackList(tr, { empty: "Aucun titre téléchargé. Appuyez sur ⤓ à côté d'une chanson ou sur « Tout télécharger »." })}</div>
    <p class="muted small" style="margin-top:24px">Stockage : ${esc(S.lib.path || "")}</p>`;
  $("#playAll").onclick = () => tr.length && playList(tr, 0, false);
  $("#shufAll").onclick = () => tr.length && playList(tr, Math.floor(Math.random() * tr.length), true);
  $("#autoDL").onchange = (e) => {
    S.autoDL = e.target.checked; localStorage.setItem("autoDL", S.autoDL ? "1" : "0");
  };
  const lf = $("#libFilter");
  if (lf) lf.addEventListener("input", () => {
    const q = lf.value.trim().toLowerCase();
    const filtered = q ? tr.filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(q)) : tr;
    $("#libTrackBox").innerHTML = trackList(filtered, { empty: "Aucun titre ne correspond au filtre." });
  });
  $("#exportLibBtn").onclick = () => {
    const blob = new Blob([JSON.stringify({ playlists: S.lib.playlists, exportedAt: new Date().toISOString() }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "nghma-playlists-backup.json";
    a.click();
    toast("💾 Sauvegarde exportée !");
  };
}

function renderPlaylistsPage() {
  const pls = Object.entries(S.lib.playlists || {}).filter(([id]) => id !== "liked");
  view.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:18px">
      <h1 style="margin:0">Mes playlists</h1>
      <div style="display:flex;gap:8px">
        ${S.online ? `<button class="btn" id="mobImportPl">🔗 Importer</button>` : ""}
        <button class="btn accent-btn" id="mobNewPl">＋ Créer</button>
      </div>
    </div>
    ${pls.length ? `<div class="cards">${pls.map(([id, p]) => `
      <div class="card" data-pl="${esc(id)}">
        <div style="width:100%;aspect-ratio:1;border-radius:10px;background:linear-gradient(135deg,#27272a,#52525b);display:grid;place-items:center;font-size:44px">♫</div>
        <div class="t ellipsis">${esc(p.name)}</div>
        <div class="a">${p.tracks.length} titre(s)</div>
      </div>`).join("")}</div>` : `<div class="empty">Aucune playlist personnalisée.<br>Créez-en une ou importez un lien de playlist YouTube !</div>`}`;
  $("#mobNewPl").onclick = () => createPlaylist();
  const mip = $("#mobImportPl");
  if (mip) mip.onclick = () => importYoutubePlaylist();
  $$("[data-pl]", view).forEach((el) => el.addEventListener("click", () => go("playlist:" + el.dataset.pl)));
}

function renderPlaylist(pid) {
  const p = S.lib.playlists[pid];
  if (!p) return go("home");
  const tr = p.tracks;
  const isLikedPl = pid === "liked";
  const missing = tr.filter((t) => !isLocal(t)).length;
  view.innerHTML = `
    <div class="hero"><div class="art" ${isLikedPl ? 'style="background:linear-gradient(135deg,#6366f1,#ec4899)"' : 'style="background:linear-gradient(135deg,#334155,#64748b)"'}>${isLikedPl ? "♥" : "♫"}</div>
      <div><div class="kind">Playlist</div><h1>${esc(p.name)}</h1>
      <div class="muted">${tr.length} titre(s) • ${tr.length - missing} téléchargé(s)</div></div></div>
    <div class="actions">
      <button class="btn-play" id="plPlay" title="Lire">▶</button>
      <button class="icon-btn big ${S.shuffle ? "on" : ""}" id="plShuf" title="Lecture aléatoire">⤮</button>
      ${tr.length > 3 ? `<div class="filter-bar"><span>⌕</span><input id="plFilter" type="search" placeholder="Filtrer cette playlist…"></div>` : ""}
      ${missing && S.online ? `<button class="btn accent-btn" id="plDl">⤓ Tout télécharger (${missing})</button>` : ""}
      ${isLikedPl ? "" : `<button class="btn" id="plRename">Renommer</button><button class="btn danger" id="plDel">Supprimer</button>`}
    </div>
    <div id="plTrackBox">${trackList(tr, { playlist: pid, empty: isLikedPl ? "Appuyez sur ♡ pour ajouter vos titres préférés ici." : "Ajoutez des titres via le menu ⋯ d'une chanson." })}</div>`;
  $("#plPlay").onclick = () => tr.length && playList(tr, 0, false);
  $("#plShuf").onclick = () => tr.length && playList(tr, Math.floor(Math.random() * tr.length), true);
  const pf = $("#plFilter");
  if (pf) pf.addEventListener("input", () => {
    const q = pf.value.trim().toLowerCase();
    const filtered = q ? tr.filter((t) => `${t.title} ${t.artist}`.toLowerCase().includes(q)) : tr;
    $("#plTrackBox").innerHTML = trackList(filtered, { playlist: pid, empty: "Aucun titre ne correspond au filtre." });
  });
  const dl = $("#plDl");
  if (dl) dl.onclick = () => downloadMany(tr);
  const rn = $("#plRename");
  if (rn) rn.onclick = async () => {
    const name = await openModal({ title: "Renommer la playlist", initial: p.name });
    if (!name) return;
    await api(`/api/playlists/${pid}/rename`, { method: "POST", body: { name } });
    await loadLibrary(); render();
  };
  const del = $("#plDel");
  if (del) del.onclick = async () => {
    const ok = await openModal({ title: "Supprimer la playlist", confirmText: `Supprimer « ${p.name} » ?` });
    if (!ok) return;
    await api(`/api/playlists/${pid}`, { method: "DELETE" });
    await loadLibrary(); go(isMobile() ? "playlists" : "home");
  };
}

/* ------------------------------------------------------------ démarrage */
(async function init() {
  setVolume(+(localStorage.getItem("volume") || 80));
  setRepeat(S.repeat);
  setAutoplay(S.autoplay);
  $("#shuffleBtn").classList.toggle("on", S.shuffle);
  await loadLibrary();
  await checkOnline();
  restoreSession();
  render();
  try { S.downloads = await api("/api/downloads"); } catch { /* */ }
  if (Object.values(S.downloads).some((d) => d.status === "downloading")) pollDownloads();
  setInterval(checkOnline, 10000);
  addEventListener("online", checkOnline);
  addEventListener("offline", checkOnline);
})();
