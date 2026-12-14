/* Nghma - lecteur de musique façon Spotify, avec écoute hors-ligne */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const audio = $("#audio");
const view = $("#view");

const S = {
  lib: { tracks: [], playlists: {}, recent: [] },
  byId: {},              // titres téléchargés
  downloads: {},
  online: navigator.onLine,
  queue: [], orig: [], qi: -1,
  shuffle: localStorage.getItem("shuffle") === "1",
  repeat: localStorage.getItem("repeat") || "off",   // off | all | one
  view: "home",
  search: { q: "", results: [], loading: false },
  lists: {},             // listes affichées (pour délégation d'événements)
  errors: 0,
  autoDL: localStorage.getItem("autoDL") !== "0",
};

/* ------------------------------------------------------------ utilitaires */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const isLocal = (t) => !!(t && S.byId[t.id]);
const thumb = (t) => {
  if (!t) return "/icon.svg";
  const l = S.byId[t.id];
  if (l && l.thumb_local) return l.thumb_local;
  return S.online && t.thumb ? t.thumb : "/icon.svg";
};
const slim = (t) => ({ id: t.id, title: t.title, artist: t.artist, duration: t.duration, thumb: t.thumb });
const liked = () => (S.lib.playlists.liked || { tracks: [] }).tracks;
const isLiked = (id) => liked().some((t) => t.id === id);
const current = () => S.queue[S.qi];

async function api(path, opts = {}) {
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

/* ------------------------------------------------------------ téléchargements */
let dlTimer = null;
async function download(t, quiet = false) {
  if (isLocal(t)) return;
  if (!S.online) { if (!quiet) toast("Pas de connexion internet", true); return; }
  try {
    S.downloads[t.id] = await api(`/api/download/${t.id}`, { method: "POST", body: slim(t) });
    if (!quiet) toast(`Téléchargement : ${t.title}`);
    updateStates();
    pollDownloads();
  } catch (e) { toast(e.message, true); }
}

function pollDownloads() {
  if (dlTimer) return;
  dlTimer = setInterval(async () => {
    try {
      const prev = S.downloads;
      S.downloads = await api("/api/downloads");
      let finished = false;
      for (const [id, d] of Object.entries(S.downloads)) {
        const was = prev[id] && prev[id].status;
        if (d.status === "done" && was === "downloading") finished = true;
        if (d.status === "error" && was === "downloading") toast(`Échec : ${d.title}`, true);
      }
      if (finished) {
        await loadLibrary();
        if (S.view === "library" || S.view === "home") render();
      }
      updateStates();
      if (!Object.values(S.downloads).some((d) => d.status === "downloading")) {
        clearInterval(dlTimer); dlTimer = null;
      }
    } catch { /* serveur occupé */ }
  }, 1000);
}

function dlButtonHTML(id) {
  if (S.byId[id]) return `<button class="icon-btn dl-done" data-act="dlmenu" title="Téléchargé">⬇</button>`;
  const d = S.downloads[id];
  if (d && d.status === "downloading") return `<span class="prog">${Math.round(d.progress)}%</span>`;
  return `<button class="icon-btn" data-act="dl" title="Télécharger pour écouter hors-ligne">⤓</button>`;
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
    el.classList.toggle("playing", !!c && el.dataset.id === c.id);
    el.classList.toggle("unavailable", !S.online && !S.byId[el.dataset.id]);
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
    toast(on ? "Retiré des titres likés" : "Ajouté aux titres likés");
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
  const name = prompt("Nom de la playlist :", "Ma playlist");
  if (name === null) return;
  const { id } = await api("/api/playlists", { method: "POST", body: { name } });
  if (withTrack) await addToPlaylist(id, withTrack);
  await loadLibrary();
  go("playlist:" + id);
}

function renderPlaylists() {
  const box = $("#playlists");
  const pls = Object.entries(S.lib.playlists || {}).filter(([id]) => id !== "liked");
  box.innerHTML = pls.map(([id, p]) => `
    <a class="pl-item ${S.view === "playlist:" + id ? "active" : ""}" data-view="playlist:${id}">
      <span class="cover">♫</span><span class="ellipsis">${esc(p.name)}<br>
      <span class="muted small">${p.tracks.length} titre(s)</span></span></a>`).join("")
    || `<div class="muted small" style="padding:8px 12px">Créez votre première playlist avec ＋</div>`;
}

/* ------------------------------------------------------------ lecture */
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
}

function setRepeat(mode) {
  S.repeat = mode;
  localStorage.setItem("repeat", mode);
  const b = $("#repeatBtn");
  b.classList.toggle("on", mode !== "off");
  b.textContent = mode === "one" ? "↻¹" : "↻";
  b.title = { off: "Répéter : non", all: "Répéter : tout", one: "Répéter : ce titre" }[mode];
}

function loadCurrent(autoplay) {
  const t = current();
  if (!t) return;
  if (!S.online && !isLocal(t)) {
    toast("Titre non téléchargé – passage au suivant");
    return next(true);
  }
  audio.src = `/api/audio/${t.id}`;
  updateNowPlaying();
  if (autoplay) {
    $("#npStatus").textContent = isLocal(t) ? "" : "Chargement…";
    audio.play().catch(() => {});
    api("/api/recent", { method: "POST", body: { track: slim(t) } }).then(() => {
      if (!S.lib.recent) S.lib.recent = [];
      S.lib.recent = [slim(t), ...S.lib.recent.filter((r) => r.id !== t.id)];
    }).catch(() => {});
  }
  saveSession();
}

function next(auto = false) {
  if (!S.queue.length) return;
  if (auto && S.repeat === "one") { audio.currentTime = 0; audio.play(); return; }
  let tries = S.queue.length;
  while (tries-- > 0) {
    if (S.qi < S.queue.length - 1) S.qi++;
    else if (S.repeat === "all" || !auto) S.qi = 0;
    else { audio.pause(); updatePlayBtn(); return; }
    if (S.online || isLocal(current())) return loadCurrent(true);
  }
  toast("Aucun titre disponible hors-ligne", true);
}

function prev() {
  if (!S.queue.length) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  S.qi = S.qi > 0 ? S.qi - 1 : (S.repeat === "all" ? S.queue.length - 1 : 0);
  loadCurrent(true);
}

function togglePlay() {
  if (!current()) {
    const src = S.lib.tracks.length ? S.lib.tracks : liked();
    if (src.length) playList(src, 0);
    return;
  }
  if (!audio.src) return loadCurrent(true);
  audio.paused ? audio.play().catch(() => {}) : audio.pause();
}

function addToQueue(t, nextUp) {
  if (!S.queue.length) return playList([t], 0);
  if (nextUp) S.queue.splice(S.qi + 1, 0, t); else S.queue.push(t);
  S.orig.push(t);
  renderQueue();
  saveSession();
  toast(nextUp ? "Lu juste après" : "Ajouté à la file d'attente");
}

function updatePlayBtn() {
  $("#playBtn").textContent = audio.paused ? "▶" : "❚❚";
}

function updateNowPlaying() {
  const t = current();
  $("#npTitle").textContent = t ? t.title : "Aucun titre";
  $("#npArtist").textContent = t ? t.artist : "";
  $("#npThumb").src = thumb(t);
  document.title = t ? `${t.title} • ${t.artist}` : "Nghma";
  if (t && "mediaSession" in navigator) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title, artist: t.artist, album: "Nghma",
        artwork: [{ src: new URL(thumb(t), location.href).href, sizes: "512x512" }],
      });
    } catch { /* non supporté */ }
  }
  updateStates();
  renderQueue();
}

function saveSession() {
  try {
    localStorage.setItem("session", JSON.stringify({ queue: S.queue.map(slim), qi: S.qi }));
  } catch { /* quota */ }
}

function restoreSession() {
  try {
    const s = JSON.parse(localStorage.getItem("session") || "null");
    if (s && s.queue && s.queue.length) {
      S.queue = s.queue; S.orig = s.queue.slice(); S.qi = Math.min(s.qi, s.queue.length - 1);
      updateNowPlaying();
    }
  } catch { /* corrompu */ }
}

/* ---- événements audio */
audio.addEventListener("play", updatePlayBtn);
audio.addEventListener("pause", updatePlayBtn);
audio.addEventListener("playing", () => { $("#npStatus").textContent = ""; S.errors = 0; });
audio.addEventListener("waiting", () => { $("#npStatus").textContent = "Chargement…"; });
audio.addEventListener("ended", () => next(true));
audio.addEventListener("error", () => {
  if (!audio.src || !current()) return;
  S.errors++;
  $("#npStatus").textContent = "";
  toast(`Lecture impossible : ${current().title}`, true);
  if (S.errors < 4) setTimeout(() => next(true), 1200);
  else { S.errors = 0; audio.pause(); }
});
audio.addEventListener("timeupdate", () => {
  if (seeking) return;
  const d = audio.duration || current()?.duration || 0;
  $("#curTime").textContent = fmt(audio.currentTime);
  $("#durTime").textContent = fmt(d);
  const v = d ? (audio.currentTime / d) * 1000 : 0;
  seekBar.value = v;
  seekBar.style.setProperty("--p", v / 10 + "%");
});

const seekBar = $("#seekBar");
let seeking = false;
seekBar.addEventListener("input", () => {
  seeking = true;
  const d = audio.duration || current()?.duration || 0;
  seekBar.style.setProperty("--p", seekBar.value / 10 + "%");
  $("#curTime").textContent = fmt((seekBar.value / 1000) * d);
});
seekBar.addEventListener("change", () => {
  const d = audio.duration || current()?.duration || 0;
  if (d) audio.currentTime = (seekBar.value / 1000) * d;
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

$("#playBtn").addEventListener("click", togglePlay);
$("#nextBtn").addEventListener("click", () => next(false));
$("#prevBtn").addEventListener("click", prev);
$("#shuffleBtn").addEventListener("click", () => setShuffle(!S.shuffle));
$("#repeatBtn").addEventListener("click", () =>
  setRepeat({ off: "all", all: "one", one: "off" }[S.repeat]));
$("#npLike").addEventListener("click", () => toggleLike(current()));
$("#queueBtn").addEventListener("click", () => {
  $("#queuePanel").classList.toggle("hidden");
  $("#queueBtn").classList.toggle("on");
  renderQueue();
});
$("#clearQueue").addEventListener("click", () => {
  const c = current();
  S.queue = c ? [c] : []; S.orig = S.queue.slice(); S.qi = c ? 0 : -1;
  renderQueue(); saveSession();
});
$("#newPlaylist").addEventListener("click", () => createPlaylist());

if ("mediaSession" in navigator) {
  const ms = navigator.mediaSession;
  try {
    ms.setActionHandler("play", () => audio.play());
    ms.setActionHandler("pause", () => audio.pause());
    ms.setActionHandler("nexttrack", () => next(false));
    ms.setActionHandler("previoustrack", prev);
  } catch { /* non supporté */ }
}

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.code === "Space") { e.preventDefault(); togglePlay(); }
  else if (e.code === "ArrowRight" && e.ctrlKey) next(false);
  else if (e.code === "ArrowLeft" && e.ctrlKey) prev();
  else if (e.code === "ArrowRight") audio.currentTime = Math.min((audio.duration || 0), audio.currentTime + 5);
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
    ${list.map((t, i) => `
      <div class="tr ${c && c.id === t.id ? "playing" : ""} ${!S.online && !isLocal(t) ? "unavailable" : ""}" data-i="${i}" data-id="${esc(t.id)}">
        <div class="num"><span>${i + 1}</span><button data-act="play" title="Lire">▶</button></div>
        <div class="info"><img loading="lazy" src="${esc(thumb(t))}" alt="">
          <div class="meta"><div class="title ellipsis">${esc(t.title)}</div>
          <div class="artist ellipsis">${esc(t.artist)}</div></div></div>
        <div class="dur">${t.duration ? fmt(t.duration) : ""}</div>
        <div class="ops">
          <button class="icon-btn likebtn ${isLiked(t.id) ? "on" : ""}" data-id="${esc(t.id)}" data-act="like" title="J'aime">${isLiked(t.id) ? "♥" : "♡"}</button>
          <span class="dlslot" data-id="${esc(t.id)}">${dlButtonHTML(t.id)}</span>
          <button class="icon-btn" data-act="more" title="Plus d'options">⋯</button>
        </div>
      </div>`).join("")}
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
  const actEl = e.target.closest("[data-act]");
  const box = e.target.closest("[data-lid]");
  const row = e.target.closest("[data-i]");
  if (!actEl || !box || !row || !S.lists[box.dataset.lid]) return;
  const { list, ctx } = S.lists[box.dataset.lid];
  const i = +row.dataset.i;
  const t = list[i];
  const act = actEl.dataset.act;
  if (act === "play") {
    if (ctx.single) playList([t], 0); else playList(list, i);
  } else if (act === "like") toggleLike(t);
  else if (act === "dl") download(t);
  else if (act === "dlmenu") openMenu(e, t, ctx);
  else if (act === "more") openMenu(e, t, ctx);
});
view.addEventListener("dblclick", (e) => {
  const row = e.target.closest(".tr[data-i]");
  const box = e.target.closest("[data-lid]");
  if (!row || !box || e.target.closest("button")) return;
  const { list } = S.lists[box.dataset.lid];
  playList(list, +row.dataset.i);
});
view.addEventListener("contextmenu", (e) => {
  const row = e.target.closest("[data-i]");
  const box = e.target.closest("[data-lid]");
  if (!row || !box) return;
  e.preventDefault();
  const { list, ctx } = S.lists[box.dataset.lid];
  openMenu(e, list[+row.dataset.i], ctx);
});

/* ------------------------------------------------------------ menu contextuel */
const menu = $("#menu");
function openMenu(e, t, ctx = {}) {
  e.stopPropagation();
  const items = [
    ["Lire ensuite", () => addToQueue(t, true)],
    ["Ajouter à la file d'attente", () => addToQueue(t, false)],
    "-",
    [isLiked(t.id) ? "Retirer des titres likés" : "Ajouter aux titres likés", () => toggleLike(t)],
  ];
  if (isLocal(t)) items.push(["Supprimer le téléchargement", () => removeDownload(t)]);
  else items.push(["Télécharger (hors-ligne)", () => download(t)]);
  if (ctx.playlist && ctx.playlist !== "liked")
    items.push(["Retirer de cette playlist", () => removeFromPlaylist(ctx.playlist, t)]);
  items.push("-", ["＋ Nouvelle playlist…", () => createPlaylist(t)]);
  for (const [id, p] of Object.entries(S.lib.playlists)) {
    if (id !== "liked") items.push([`Ajouter à « ${p.name} »`, () => addToPlaylist(id, t)]);
  }
  menu.innerHTML = "";
  items.forEach((it) => {
    if (it === "-") { menu.insertAdjacentHTML("beforeend", '<div class="sep"></div>'); return; }
    const b = document.createElement("button");
    b.textContent = it[0];
    b.onclick = () => { closeMenu(); Promise.resolve(it[1]()).catch((er) => toast(er.message, true)); };
    menu.appendChild(b);
  });
  menu.classList.remove("hidden");
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.min(e.clientX, innerWidth - r.width - 8) + "px";
  menu.style.top = Math.min(e.clientY, innerHeight - r.height - 8) + "px";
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
      ${isLocal(t) ? '<span class="dl-done small" title="Téléchargé">⬇</span>' : ""}</div>`;
  const cur = current();
  box.innerHTML = `<div class="q-label">En cours</div>${cur ? row(cur, S.qi) : ""}
    <div class="q-label">Ensuite</div>
    ${S.queue.map((t, k) => (k > S.qi ? row(t, k) : "")).join("") || '<div class="muted small">Rien ensuite</div>'}`;
}
$("#queueList").addEventListener("click", (e) => {
  const it = e.target.closest(".q-item");
  if (!it) return;
  S.qi = +it.dataset.k;
  loadCurrent(true);
});

/* ------------------------------------------------------------ vues */
const GENRES = [
  ["Top Maroc", "top hits maroc 2026", "#e8115b"], ["Rap marocain", "rap marocain", "#8d67ab"],
  ["Raï", "rai music", "#1e3264"], ["Chaabi", "chaabi marocain", "#e1118c"],
  ["Gnaoua", "gnawa music", "#477d95"], ["Pop internationale", "top pop hits", "#148a08"],
  ["Rap français", "rap français hits", "#bc5900"], ["Musique arabe", "arabic hits", "#ba5d07"],
  ["Lo-fi / Chill", "lofi chill beats", "#509bf5"], ["Coran", "quran recitation", "#27856a"],
  ["Afro / Amapiano", "afrobeats amapiano hits", "#dc148c"], ["Workout", "workout music mix", "#777777"],
];

function go(v) {
  S.view = v;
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
  if (v.startsWith("playlist:")) return renderPlaylist(v.slice(9));
}

function renderHome() {
  let recent = (S.lib.recent || []).slice(0, 12);
  if (!S.online) recent = recent.filter(isLocal);
  const dl = S.lib.tracks.slice(0, 12);
  view.innerHTML = `
    ${S.online ? `<div class="searchbox" style="margin-bottom:8px"><span>⌕</span>
      <input id="homeSearch" placeholder="Que voulez-vous écouter ?"></div>` : ""}
    ${recent.length ? `<h2>Écoutés récemment</h2>${cards(recent)}` : ""}
    ${dl.length ? `<h2>Disponibles hors-ligne</h2>${cards(dl)}` : ""}
    ${S.online ? `<h2>Parcourir</h2><div class="genres">${GENRES.map(([n, , c], i) =>
      `<div class="genre" style="background:${c}" data-g="${i}">${esc(n)}</div>`).join("")}</div>` : ""}
    ${!recent.length && !dl.length && !S.online ? `<div class="empty">Vous êtes hors-ligne et rien n'est encore téléchargé.<br>Connectez-vous pour rechercher et télécharger des titres.</div>` : ""}`;
  const hs = $("#homeSearch");
  if (hs) hs.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && hs.value.trim()) { S.search.q = hs.value.trim(); go("search"); doSearch(); }
  });
  $$(".genre", view).forEach((g) => g.addEventListener("click", () => {
    S.search.q = GENRES[+g.dataset.g][1]; go("search"); doSearch();
  }));
}

function renderSearch() {
  view.innerHTML = `
    <div class="searchbox"><span>⌕</span>
      <input id="q" placeholder="Artistes, titres…" value="${esc(S.search.q)}" ${S.online ? "" : "disabled"}></div>
    <div class="chips">${GENRES.slice(0, 8).map(([n, q]) =>
      `<button class="chip" data-q="${esc(q)}">${esc(n)}</button>`).join("")}</div>
    <div id="results"></div>`;
  const q = $("#q");
  q.focus();
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { S.search.q = q.value.trim(); doSearch(); }
  });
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
  box.innerHTML = `<h2>Résultats pour « ${esc(S.search.q)} »</h2>` +
    trackList(S.search.results, { empty: "Aucun résultat." });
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
    <div class="hero"><div class="art" style="background:linear-gradient(135deg,#1ed760,#0b6b3a)">⬇</div>
      <div><div class="kind">Bibliothèque</div><h1>Téléchargés</h1>
      <div class="muted">${tr.length} titre(s) • ${(size / 1048576).toFixed(0)} Mo • disponibles sans internet</div></div></div>
    <div class="actions">
      <button class="btn-play" id="playAll" title="Tout lire">▶</button>
      <button class="icon-btn big ${S.shuffle ? "on" : ""}" id="shufAll" title="Lecture aléatoire">⤮</button>
      <label class="muted small" style="margin-left:auto;display:flex;gap:6px;align-items:center;cursor:pointer">
        <input type="checkbox" id="autoDL" ${S.autoDL ? "checked" : ""}> Télécharger automatiquement les titres likés</label>
    </div>
    ${trackList(tr, { empty: "Aucun titre téléchargé. Cliquez sur ⤓ à côté d'un titre pour l'écouter hors-ligne." })}
    <p class="muted small" style="margin-top:24px">Dossier : ${esc(S.lib.path || "")}</p>`;
  $("#playAll").onclick = () => tr.length && playList(tr, 0, false);
  $("#shufAll").onclick = () => tr.length && playList(tr, Math.floor(Math.random() * tr.length), true);
  $("#autoDL").onchange = (e) => {
    S.autoDL = e.target.checked; localStorage.setItem("autoDL", S.autoDL ? "1" : "0");
  };
}

function renderPlaylist(pid) {
  const p = S.lib.playlists[pid];
  if (!p) return go("home");
  const tr = p.tracks;
  const isLikedPl = pid === "liked";
  const missing = tr.filter((t) => !isLocal(t)).length;
  view.innerHTML = `
    <div class="hero"><div class="art" ${isLikedPl ? "" : 'style="background:linear-gradient(135deg,#333,#777)"'}>${isLikedPl ? "♥" : "♫"}</div>
      <div><div class="kind">Playlist</div><h1>${esc(p.name)}</h1>
      <div class="muted">${tr.length} titre(s) • ${tr.length - missing} téléchargé(s)</div></div></div>
    <div class="actions">
      <button class="btn-play" id="plPlay" title="Lire">▶</button>
      <button class="icon-btn big ${S.shuffle ? "on" : ""}" id="plShuf" title="Lecture aléatoire">⤮</button>
      ${missing && S.online ? `<button class="btn" id="plDl">⤓ Tout télécharger (${missing})</button>` : ""}
      ${isLikedPl ? "" : `<button class="btn" id="plRename">Renommer</button><button class="btn danger" id="plDel">Supprimer</button>`}
    </div>
    ${trackList(tr, { playlist: pid, empty: isLikedPl ? "Appuyez sur ♡ pour ajouter des titres ici." : "Ajoutez des titres via le menu ⋯ d'une chanson." })}`;
  $("#plPlay").onclick = () => tr.length && playList(tr, 0, false);
  $("#plShuf").onclick = () => tr.length && playList(tr, Math.floor(Math.random() * tr.length), true);
  const dl = $("#plDl");
  if (dl) dl.onclick = () => { tr.filter((t) => !isLocal(t)).forEach((t) => download(t, true)); toast(`${missing} téléchargement(s) lancé(s)`); };
  const rn = $("#plRename");
  if (rn) rn.onclick = async () => {
    const name = prompt("Nouveau nom :", p.name);
    if (!name) return;
    await api(`/api/playlists/${pid}/rename`, { method: "POST", body: { name } });
    await loadLibrary(); render();
  };
  const del = $("#plDel");
  if (del) del.onclick = async () => {
    if (!confirm(`Supprimer la playlist « ${p.name} » ?`)) return;
    await api(`/api/playlists/${pid}`, { method: "DELETE" });
    await loadLibrary(); go("home");
  };
}

/* ------------------------------------------------------------ démarrage */
(async function init() {
  setVolume(+(localStorage.getItem("volume") || 80));
  setRepeat(S.repeat);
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
