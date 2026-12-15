"""Nghma - backend local : recherche, streaming, telechargement et bibliotheque hors-ligne."""
import json
import mimetypes
import os
import re
import shutil
import socket
import threading
import time
import traceback
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import yt_dlp

APP_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(APP_DIR, "web")
DATA_DIR = os.path.expanduser("~/Music/Nghma")
TRACKS_DIR = os.path.join(DATA_DIR, "tracks")
DB_FILE = os.path.join(DATA_DIR, "library.json")
os.makedirs(TRACKS_DIR, exist_ok=True)

ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

_db_lock = threading.Lock()
_stream_cache = {}          # id -> (expires_at, url, headers, ext)
_stream_lock = threading.Lock()
_downloads = {}             # id -> {"status","progress","title","error"}
_dl_sem = threading.Semaphore(2)


def extract_playlist_url(url_str, limit=60):
    opts = {"quiet": True, "skip_download": True, "extract_flat": True, "playlistend": limit}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url_str, download=False)
    title = (info.get("title") or "Playlist importée").strip()[:80]
    entries = info.get("entries") or ([info] if info.get("id") else [])
    tracks = []
    for e in entries:
        if not e or not e.get("id") or not ID_RE.match(e["id"]):
            continue
        dur = e.get("duration") or 0
        if dur and dur > 60 * 60:
            continue
        tracks.append(_entry_to_track(e))
    return title, tracks


# ----------------------------------------------------------------- base de donnees
def _default_db():
    return {"tracks": {}, "playlists": {"liked": {"name": "Titres likés", "tracks": []}},
            "recent": []}


def load_db():
    with _db_lock:
        try:
            with open(DB_FILE, encoding="utf-8") as f:
                db = json.load(f)
        except (OSError, ValueError):
            db = _default_db()
        base = _default_db()
        for k, v in base.items():
            db.setdefault(k, v)
        db["playlists"].setdefault("liked", base["playlists"]["liked"])
        return db


def save_db(db):
    with _db_lock:
        tmp = DB_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(db, f, ensure_ascii=False, indent=1)
        os.replace(tmp, DB_FILE)


def local_audio_path(vid):
    for name in os.listdir(TRACKS_DIR):
        if name.startswith(vid + ".") and not name.endswith((".part", ".jpg", ".ytdl", ".json")):
            return os.path.join(TRACKS_DIR, name)
    return None


def track_meta(vid):
    """Meta-donnees connues (bibliotheque) d'un titre."""
    return load_db()["tracks"].get(vid)


# ----------------------------------------------------------------- utilitaires reseau
def is_online():
    try:
        socket.create_connection(("www.youtube.com", 443), timeout=3).close()
        return True
    except OSError:
        return False


def _thumb(entry):
    vid = entry.get("id")
    thumbs = entry.get("thumbnails") or []
    if thumbs:
        best = sorted(thumbs, key=lambda t: (t.get("width") or 0))[-1]
        if best.get("url"):
            return best["url"]
    return f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"


def _clean_artist(entry):
    artist = entry.get("artist") or entry.get("uploader") or entry.get("channel") or ""
    return re.sub(r"\s*-\s*Topic$", "", artist)


def _entry_to_track(e):
    return {
        "id": e.get("id"),
        "title": e.get("title") or "Sans titre",
        "artist": _clean_artist(e),
        "duration": int(e.get("duration") or 0),
        "thumb": _thumb(e),
    }


def search(query, limit=25):
    opts = {"quiet": True, "skip_download": True, "extract_flat": True, "noplaylist": True}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
    out = []
    for e in info.get("entries") or []:
        if not e or not e.get("id") or not ID_RE.match(e["id"]):
            continue
        dur = e.get("duration") or 0
        if dur and dur > 60 * 60:      # ignore les videos tres longues (live, mix de 10h)
            continue
        if e.get("live_status") in ("is_live", "is_upcoming"):
            continue
        out.append(_entry_to_track(e))
    return out


AUDIO_FORMAT = "bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best"


def resolve_stream(vid):
    with _stream_lock:
        c = _stream_cache.get(vid)
        if c and c[0] > time.time():
            return c
    opts = {"quiet": True, "skip_download": True, "format": AUDIO_FORMAT, "noplaylist": True}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False)
    fmt = info
    if info.get("requested_formats"):
        fmt = info["requested_formats"][0]
    url = fmt.get("url")
    if not url:
        raise RuntimeError("Aucun flux audio trouvé")
    headers = dict(fmt.get("http_headers") or info.get("http_headers") or {})
    headers.setdefault("User-Agent", UA)
    entry = (time.time() + 60 * 60 * 4, url, headers, fmt.get("ext") or "m4a")
    with _stream_lock:
        _stream_cache[vid] = entry
    return entry


# ----------------------------------------------------------------- telechargement
def _download_worker(vid, meta):
    st = _downloads[vid]

    def hook(d):
        if d.get("status") == "downloading":
            total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
            if total:
                st["progress"] = round(d.get("downloaded_bytes", 0) * 100 / total, 1)
        elif d.get("status") == "finished":
            st["progress"] = 100

    try:
        with _dl_sem:
            opts = {
                "quiet": True, "noprogress": True, "format": AUDIO_FORMAT, "noplaylist": True,
                "outtmpl": os.path.join(TRACKS_DIR, "%(id)s.%(ext)s"),
                "progress_hooks": [hook], "retries": 5, "fragment_retries": 5,
                "continuedl": True, "overwrites": False,
            }
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=True)
        path = local_audio_path(vid)
        if not path:
            raise RuntimeError("Fichier introuvable après téléchargement")
        track = _entry_to_track(info)
        for k in ("title", "artist", "thumb"):          # garde les infos vues dans l'UI
            if meta.get(k):
                track[k] = meta[k]
        # pochette locale pour l'ecoute hors-ligne
        thumb_path = os.path.join(TRACKS_DIR, vid + ".jpg")
        for turl in (f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg", track["thumb"]):
            try:
                req = urllib.request.Request(turl, headers={"User-Agent": UA})
                with urllib.request.urlopen(req, timeout=20) as r, open(thumb_path, "wb") as f:
                    shutil.copyfileobj(r, f)
                break
            except Exception:
                continue
        track["file"] = os.path.basename(path)
        track["added"] = int(time.time())
        track["size"] = os.path.getsize(path)
        db = load_db()
        db["tracks"][vid] = track
        save_db(db)
        st.update(status="done", progress=100)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        st.update(status="error", error=str(e)[:300])
        for name in os.listdir(TRACKS_DIR):
            if name.startswith(vid + ".") and name.endswith((".part", ".ytdl")):
                try:
                    os.remove(os.path.join(TRACKS_DIR, name))
                except OSError:
                    pass


def start_download(vid, meta):
    if vid in load_db()["tracks"] and local_audio_path(vid):
        return {"status": "done", "progress": 100}
    cur = _downloads.get(vid)
    if cur and cur["status"] == "downloading":
        return cur
    _downloads[vid] = {"status": "downloading", "progress": 0,
                       "title": meta.get("title", vid), "error": None}
    threading.Thread(target=_download_worker, args=(vid, meta), daemon=True).start()
    return _downloads[vid]


def delete_track(vid):
    db = load_db()
    db["tracks"].pop(vid, None)
    save_db(db)
    for name in os.listdir(TRACKS_DIR):
        if name.startswith(vid + "."):
            try:
                os.remove(os.path.join(TRACKS_DIR, name))
            except OSError:
                pass
    _downloads.pop(vid, None)


# ----------------------------------------------------------------- serveur HTTP
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Nghma"

    def log_message(self, fmt, *args):  # silencieux
        pass

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS, HEAD")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    # -- helpers
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _err(self, msg, code=400):
        self._json({"error": msg}, code)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return {}

    def _send_file(self, path, ctype=None, cache=True):
        size = os.path.getsize(path)
        ctype = ctype or mimetypes.guess_type(path)[0] or "application/octet-stream"
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        m = re.match(r"bytes=(\d*)-(\d*)", rng or "")
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            else:
                start = max(0, size - int(m.group(2)))
            if start >= size:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        length = end - start + 1
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", "max-age=86400" if cache else "no-store")
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                remaining -= len(chunk)

    def _proxy_stream(self, vid, retry=True):
        _, url, headers, ext = resolve_stream(vid)
        h = dict(headers)
        rng = self.headers.get("Range")
        h["Range"] = rng or "bytes=0-"
        req = urllib.request.Request(url, headers=h)
        try:
            resp = urllib.request.urlopen(req, timeout=120)
        except urllib.error.HTTPError as e:
            if e.code == 416:
                self.send_response(416)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if retry and e.code in (403, 410):
                with _stream_lock:
                    _stream_cache.pop(vid, None)
                return self._proxy_stream(vid, retry=False)
            raise
        with resp:
            code = resp.status
            if code == 206 and not rng:
                code = 200
            self.send_response(code)
            ctype = "audio/mp4" if ext in ("m4a", "mp4") else "audio/webm"
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            for k in ("Content-Length", "Content-Range"):
                v = resp.headers.get(k)
                if v and not (k == "Content-Range" and code == 200):
                    self.send_header(k, v)
            self.end_headers()
            if self.command == "HEAD":
                return
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return

    # -- routes
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            u = urllib.parse.urlparse(self.path)
            p, q = u.path, urllib.parse.parse_qs(u.query)
            if not p.startswith("/api/"):
                rel = "index.html" if p in ("/", "/index.html") else p.lstrip("/").split("/")[-1]
                f = os.path.join(WEB_DIR, rel)
                if os.path.isfile(f):
                    return self._send_file(f, cache=False)
                return self._err("introuvable", 404)
            if p == "/api/online":
                return self._json({"online": is_online()})
            if p == "/api/search":
                query = (q.get("q") or [""])[0].strip()
                if not query:
                    return self._json({"results": []})
                return self._json({"results": search(query)})
            if p == "/api/library":
                db = load_db()
                tracks = [t for vid, t in db["tracks"].items() if local_audio_path(vid)]
                tracks.sort(key=lambda t: t.get("added", 0), reverse=True)
                for t in tracks:
                    t["local"] = True
                    if os.path.exists(os.path.join(TRACKS_DIR, t["id"] + ".jpg")):
                        t["thumb_local"] = f"/api/thumb/{t['id']}"
                return self._json({"tracks": tracks, "playlists": db["playlists"],
                                   "recent": db["recent"][:30],
                                   "path": DATA_DIR})
            if p == "/api/downloads":
                return self._json(_downloads)
            m = re.match(r"^/api/(audio|thumb|cover)/([A-Za-z0-9_-]+)$", p)
            if m:
                kind, vid = m.groups()
                if not ID_RE.match(vid):
                    return self._err("id invalide")
                if kind == "thumb":
                    f = os.path.join(TRACKS_DIR, vid + ".jpg")
                    return self._send_file(f, "image/jpeg") if os.path.exists(f) else self._err("", 404)
                if kind == "cover":
                    f = os.path.join(TRACKS_DIR, vid + ".jpg")
                    if os.path.exists(f):
                        return self._send_file(f, "image/jpeg")
                    req = urllib.request.Request(f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg", headers={"User-Agent": UA})
                    with urllib.request.urlopen(req, timeout=15) as r:
                        data = r.read()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                local = local_audio_path(vid)
                if local:
                    return self._send_file(local)
                return self._proxy_stream(vid)
            return self._err("introuvable", 404)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            try:
                self._err(str(e)[:300], 500)
            except Exception:
                pass

    def do_POST(self):
        try:
            p = urllib.parse.urlparse(self.path).path
            body = self._body()
            m = re.match(r"^/api/download/([A-Za-z0-9_-]+)$", p)
            if m and ID_RE.match(m.group(1)):
                return self._json(start_download(m.group(1), body))
            if p == "/api/recent":
                t = body.get("track") or {}
                if not ID_RE.match(t.get("id", "")):
                    return self._err("id invalide")
                db = load_db()
                db["recent"] = [t] + [r for r in db["recent"] if r.get("id") != t["id"]]
                db["recent"] = db["recent"][:50]
                save_db(db)
                return self._json({"ok": True})
            if p == "/api/playlists":           # creer
                name = (body.get("name") or "").strip()[:80] or "Nouvelle playlist"
                db = load_db()
                pid = f"pl{int(time.time() * 1000)}"
                db["playlists"][pid] = {"name": name, "tracks": []}
                save_db(db)
                return self._json({"id": pid})
            if p == "/api/import-playlist":
                url_str = (body.get("url") or "").strip()
                if not url_str.startswith(("http://", "https://")):
                    return self._err("Lien invalide")
                name, tracks = extract_playlist_url(url_str)
                if not tracks:
                    return self._err("Aucun titre trouvé dans ce lien")
                db = load_db()
                pid = f"pl{int(time.time() * 1000)}"
                db["playlists"][pid] = {"name": name, "tracks": tracks}
                save_db(db)
                return self._json({"id": pid, "name": name, "count": len(tracks)})
            m = re.match(r"^/api/playlists/([A-Za-z0-9_-]+)/(add|remove|rename)$", p)
            if m:
                pid, action = m.groups()
                db = load_db()
                pl = db["playlists"].get(pid)
                if not pl:
                    return self._err("playlist inconnue", 404)
                if action == "rename":
                    pl["name"] = (body.get("name") or pl["name"]).strip()[:80]
                else:
                    t = body.get("track") or {}
                    if not ID_RE.match(t.get("id", "")):
                        return self._err("id invalide")
                    pl["tracks"] = [x for x in pl["tracks"] if x.get("id") != t["id"]]
                    if action == "add":
                        keep = {k: t.get(k) for k in ("id", "title", "artist", "duration", "thumb")}
                        pl["tracks"].insert(0, keep)
                save_db(db)
                return self._json({"ok": True, "playlist": pl})
            return self._err("introuvable", 404)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            self._err(str(e)[:300], 500)

    def do_DELETE(self):
        p = urllib.parse.urlparse(self.path).path
        m = re.match(r"^/api/library/([A-Za-z0-9_-]+)$", p)
        if m and ID_RE.match(m.group(1)):
            delete_track(m.group(1))
            return self._json({"ok": True})
        m = re.match(r"^/api/playlists/([A-Za-z0-9_-]+)$", p)
        if m and m.group(1) != "liked":
            db = load_db()
            db["playlists"].pop(m.group(1), None)
            save_db(db)
            return self._json({"ok": True})
        self._err("introuvable", 404)


def make_server(port):
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    return srv
