import { renderAdsPanel, renderRevenuePanel, renderPayoutsPanel, renderStatsPanel, renderSettingsPanel } from "./admin-monetisation.js";
import { renderDistributionPanel } from "./admin-distribution.js";
import { CATEGORY_TAGS } from "./preferences.js";

function categorySelect(track) {
  const current = track.category || "music";
  return `<select class="mm-admin-category" data-admin-category="${escapeHtml(track.key)}" aria-label="Type de contenu de ${escapeHtml(track.title)}" title="Type de contenu">${Object.entries(CATEGORY_TAGS).map(([value, label]) => `<option value="${value}" ${value === current ? "selected" : ""}>${label}</option>`).join("")}</select>`;
}

// Catalogue administration page, mounted inside the main app shell.
// The UPLOAD_TOKEN is kept in memory only: it is never written to storage,
// so closing or reloading the tab locks the page again.

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const AUDIO_EXTENSIONS = /\.(mp3|m4a|aac|ogg|oga|wav|flac|webm)$/i;

let root = null;
let options = {};
let token = "";
// Treasurer mode: no admin key, the signed-in account must have the treasurer role.
let treasury = false;
// Set when the treasury routes refused this account (role removed meanwhile).
let treasuryDenied = "";
let editingKey = "";
let filter = "";
let uploading = false;
let tab = "catalogue";

const TABS = [
  ["catalogue", "Catalogue"],
  ["distribution", "Distribution"],
  ["ads", "Publicités"],
  ["revenue", "Revenus"],
  ["payouts", "Paiements"],
  ["stats", "Écoutes"],
  ["settings", "Réglages"]
];

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}
function formatSize(bytes = 0) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} Mo`;
  return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
}
function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" });
}
function tracks() {
  return options.getTracks ? options.getTracks() : [];
}

async function api(path, init = {}) {
  const response = await fetch(path, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    lock("Clé refusée ou expirée. Saisis-la à nouveau.");
    throw new Error("Accès refusé.");
  }
  if (!response.ok) throw new Error(data.error || "L’opération a échoué.");
  return data;
}

async function treasuryApi(path, init = {}) {
  const response = await fetch(path, { ...init, credentials: "same-origin" });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 || response.status === 403) {
    lock(data.error || "Accès refusé.");
    throw new Error(data.error || "Accès refusé.");
  }
  if (!response.ok) throw new Error(data.error || "L’opération a échoué.");
  return data;
}

function lock(message = "") {
  if (options.treasurerOnly && treasury) treasuryDenied = message || "Accès refusé.";
  token = "";
  treasury = false;
  editingKey = "";
  render(message);
}

function render(message = "") {
  if (!root) return;
  if (options.treasurerOnly) {
    if (treasuryDenied) {
      root.innerHTML = `<header class="mm-admin-head"><div><p class="mm-kicker">ESPACE TRÉSORIER</p><h1>Paiements</h1></div></header>
        <section class="mm-admin-card"><p class="mm-admin-status error" role="status">${escapeHtml(treasuryDenied)}</p></section>`;
      return;
    }
    treasury = true;
  }
  if (!token && !treasury) {
    root.innerHTML = `<header class="mm-admin-head"><div><p class="mm-kicker">ESPACE DE GESTION</p><h1>Administration</h1><p class="mm-section-intro">Ajoute, corrige ou retire les morceaux du catalogue public.</p></div></header>
      <form class="mm-admin-card mm-admin-unlock" data-admin-unlock>
        <span class="mm-admin-lock-icon" aria-hidden="true">🔒</span>
        <h2>Accès réservé</h2>
        <p>Saisis ta clé de téléversement (<code>UPLOAD_TOKEN</code>). Elle reste dans cet onglet uniquement et n’est jamais enregistrée.</p>
        <label class="mm-field">Clé de téléversement<input name="token" type="password" autocomplete="off" required /></label>
        <button class="mm-primary" type="submit">Déverrouiller</button>
        <p class="mm-admin-status ${message ? "error" : ""}" role="status">${escapeHtml(message)}</p>
      </form>
      <section class="mm-admin-card mm-admin-unlock mm-admin-treasury-entry">
        <h2>Tu es trésorier ?</h2>
        <p>Ouvre la liste des artistes à payer avec ton compte MrMusify, sans clé.</p>
        <button class="mm-secondary" type="button" data-admin-treasury>Ouvrir les paiements</button>
      </section>`;
    return;
  }
  if (treasury) {
    root.innerHTML = `<header class="mm-admin-head"><div><p class="mm-kicker">ESPACE TRÉSORIER</p><h1>Paiements</h1><p class="mm-section-intro">Les artistes à payer pour les mois terminés.</p></div>${options.treasurerOnly ? "" : '<button class="mm-secondary" type="button" data-admin-lock>Fermer</button>'}</header>
      <div data-admin-panel></div>`;
    const host = document.createElement("div");
    root.querySelector("[data-admin-panel]").replaceChildren(host);
    renderPayoutsPanel(host, { api: treasuryApi, escapeHtml, mode: "treasury" });
    return;
  }
  root.innerHTML = `<header class="mm-admin-head"><div><p class="mm-kicker">ESPACE DE GESTION</p><h1>Administration</h1><p class="mm-section-intro">Catalogue, publicités et revenus des artistes.</p></div><button class="mm-secondary" type="button" data-admin-lock>Verrouiller</button></header>
    <nav class="mm-admin-tabs" aria-label="Sections de l’administration">${TABS.map(([id, label]) => `<button type="button" data-admin-tab="${id}" class="${tab === id ? "selected" : ""}" aria-pressed="${tab === id}">${label}</button>`).join("")}</nav>
    <div data-admin-panel></div>`;
  renderPanel();
}

function renderPanel() {
  if (treasury) return;
  const panel = root.querySelector("[data-admin-panel]");
  if (!panel) return;
  if (tab === "catalogue") {
    panel.innerHTML = `    <div class="mm-admin-stats" data-admin-stats></div>
    <div class="mm-admin-layout">
      <section class="mm-admin-card">
        <h2>Ajouter un morceau</h2>
        <form class="mm-admin-upload" data-admin-upload>
          <label class="mm-admin-drop" data-admin-drop>
            <input name="file" type="file" accept="audio/*,.mp3,.m4a,.aac,.ogg,.wav,.flac,.webm" required />
            <span class="mm-admin-drop-icon" aria-hidden="true">♫</span>
            <strong data-admin-file>Choisis ou glisse un fichier audio</strong>
            <small>MP3, M4A, AAC, OGG, WAV, FLAC ou WEBM · 100 Mo maximum</small>
          </label>
          <div class="mm-admin-fields">
            <label class="mm-field">Titre<input name="title" maxlength="160" required /></label>
            <label class="mm-field">Artiste<input name="artist" maxlength="120" required /></label>
            <label class="mm-field">Genre<input name="genre" maxlength="60" placeholder="Afro, traditionnel, rap…" /></label>
            <label class="mm-field">Langue<input name="language" maxlength="40" placeholder="Hassaniya, Pulaar, Soninké, Wolof…" /></label>
            <label class="mm-field">Type de contenu<select name="category">${Object.entries(CATEGORY_TAGS).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
            <label class="mm-field">Album / EP<input name="album" maxlength="120" placeholder="Facultatif" /></label>
          </div>
          <details class="mm-admin-profile"><summary>Profil de l’artiste (facultatif)</summary>
            <div class="mm-admin-fields">
              <label class="mm-field">Ville<input name="artistCity" maxlength="80" placeholder="Nouakchott, Kaédi…" /></label>
              <label class="mm-field">Instagram<input name="artistInstagram" type="url" maxlength="300" placeholder="https://instagram.com/…" /></label>
              <label class="mm-field">YouTube<input name="artistYoutube" type="url" maxlength="300" placeholder="https://youtube.com/…" /></label>
              <label class="mm-field mm-admin-wide">Biographie courte<textarea name="artistBio" maxlength="500" rows="3"></textarea></label>
            </div>
          </details>
          <div class="mm-admin-progress" hidden><span data-admin-progress></span></div>
          <button class="mm-primary" type="submit">Publier le morceau</button>
          <p class="mm-admin-status" data-admin-upload-status role="status"></p>
        </form>
      </section>
      <section class="mm-admin-card mm-admin-library">
        <div class="mm-admin-library-head"><h2>Catalogue</h2><label class="mm-admin-filter"><span aria-hidden="true">⌕</span><input type="search" data-admin-filter placeholder="Filtrer les morceaux" value="${escapeHtml(filter)}" aria-label="Filtrer les morceaux" /></label></div>
        <p class="mm-admin-status" data-admin-list-status role="status"></p>
        <div class="mm-admin-list" data-admin-list></div>
      </section>
    </div>`;
    refresh();
    return;
  }
  // Monetisation panels draw into a fresh element so their listeners never pile up.
  const host = document.createElement("div");
  panel.replaceChildren(host);
  const ctx = { api, escapeHtml, tracks, token: () => token, lock };
  if (tab === "ads") renderAdsPanel(host, ctx);
  else if (tab === "revenue") renderRevenuePanel(host, ctx);
  else if (tab === "payouts") renderPayoutsPanel(host, ctx);
  else if (tab === "stats") renderStatsPanel(host, ctx);
  else if (tab === "settings") renderSettingsPanel(host, ctx);
  else if (tab === "distribution") renderDistributionPanel(host, ctx);
}

/** Re-renders the stats and the track list (keeps the upload form intact). */
export function refreshAdmin() {
  refresh();
}
function refresh() {
  if (!root || !token) return;
  const all = tracks();
  const stats = root.querySelector("[data-admin-stats]");
  const list = root.querySelector("[data-admin-list]");
  if (!stats || !list) return;
  const artists = new Set(all.map(track => (track.artist || "").trim()).filter(Boolean));
  const bytes = all.reduce((total, track) => total + (track.size || 0), 0);
  const studio = all.filter(track => track.source === "studio").length;
  stats.innerHTML = [
    ["Morceaux publiés", all.length],
    ["Artistes", artists.size],
    ["Depuis le Studio", studio],
    ["Stockage utilisé", formatSize(bytes)]
  ].map(([label, value]) => `<article><span>${label}</span><strong>${escapeHtml(value)}</strong></article>`).join("");
  const needle = filter.toLocaleLowerCase();
  const shown = all
    .filter(track => `${track.title} ${track.artist} ${track.genre} ${track.album || ""} ${track.language || ""}`.toLocaleLowerCase().includes(needle))
    .sort((a, b) => String(b.uploaded || "").localeCompare(String(a.uploaded || "")));
  if (!shown.length) {
    list.innerHTML = `<p class="mm-admin-empty">${all.length ? "Aucun morceau ne correspond au filtre." : "Aucun morceau publié pour le moment."}</p>`;
    return;
  }
  list.innerHTML = shown.map((track, index) => {
    const key = escapeHtml(track.key);
    const fromStudio = track.source === "studio";
    if (editingKey === track.key && !fromStudio) {
      return `<form class="mm-admin-row mm-admin-edit" data-admin-edit="${key}">
        <div class="mm-admin-fields">
          <label class="mm-field">Titre<input name="title" maxlength="160" required value="${escapeHtml(track.title)}" /></label>
          <label class="mm-field">Artiste<input name="artist" maxlength="120" required value="${escapeHtml(track.artist)}" /></label>
          <label class="mm-field">Genre<input name="genre" maxlength="60" value="${escapeHtml(track.genre === "Non classé" ? "" : track.genre)}" /></label>
          <label class="mm-field">Langue<input name="language" maxlength="40" value="${escapeHtml(track.language || "")}" /></label>
          <label class="mm-field mm-admin-wide">Album / EP<input name="album" maxlength="120" value="${escapeHtml(track.album || "")}" /></label>
        </div>
        <div class="mm-admin-actions"><button class="mm-primary" type="submit">Enregistrer</button><button class="mm-secondary" type="button" data-admin-cancel>Annuler</button></div>
      </form>`;
    }
    return `<div class="mm-admin-row">
      <button class="mm-admin-play mm-lib-tone-${index % 4}" type="button" data-admin-play="${key}" aria-label="Écouter ${escapeHtml(track.title)}">▶</button>
      <div class="mm-admin-name"><strong>${escapeHtml(track.title)}</strong><small>${escapeHtml(track.artist)}${track.album ? ` · ${escapeHtml(track.album)}` : ""}</small></div>
      <span class="mm-admin-meta">${escapeHtml(track.genre || "Non classé")}${track.language ? ` · ${escapeHtml(track.language)}` : ""}</span>
      <span class="mm-admin-badge ${fromStudio ? "studio" : ""}">${fromStudio ? "Studio" : "Admin"}</span>
      ${categorySelect(track)}
      <span class="mm-admin-meta">${formatSize(track.size)}<br>${formatDate(track.uploaded)}</span>
      <div class="mm-admin-actions">${fromStudio
        ? '<span class="mm-admin-note" title="Ce morceau se gère depuis le Studio Artiste">Géré dans le Studio</span>'
        : `<button class="mm-admin-icon" type="button" data-admin-start-edit="${key}" aria-label="Modifier ${escapeHtml(track.title)}" title="Modifier">✎</button><button class="mm-admin-icon danger" type="button" data-admin-delete="${key}" aria-label="Supprimer ${escapeHtml(track.title)}" title="Supprimer">🗑</button>`}</div>
    </div>`;
  }).join("");
}

function setStatus(selector, message, kind = "") {
  const element = root.querySelector(selector);
  if (!element) return;
  element.textContent = message;
  element.className = `mm-admin-status ${kind}`;
}

function showFile(file) {
  const label = root.querySelector("[data-admin-file]");
  if (label) label.textContent = file ? `${file.name} · ${formatSize(file.size)}` : "Choisis ou glisse un fichier audio";
  const title = root.querySelector("[data-admin-upload] [name=title]");
  if (file && title && !title.value) title.value = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
}

function upload(form) {
  const file = form.elements.file.files[0];
  if (!file) return;
  if (file.size > MAX_UPLOAD_BYTES || !(file.type.startsWith("audio/") || AUDIO_EXTENSIONS.test(file.name))) {
    setStatus("[data-admin-upload-status]", "Vérifie le format audio et la limite de 100 Mo.", "error");
    return;
  }
  const values = Object.fromEntries(new FormData(form));
  const request = new XMLHttpRequest();
  const progress = root.querySelector(".mm-admin-progress");
  const bar = root.querySelector("[data-admin-progress]");
  const submit = form.querySelector("button[type=submit]");
  uploading = true;
  submit.disabled = true;
  progress.hidden = false;
  bar.style.width = "0%";
  setStatus("[data-admin-upload-status]", "Envoi en cours…");
  request.open("POST", "/api/upload");
  request.setRequestHeader("Authorization", `Bearer ${token}`);
  request.setRequestHeader("Content-Type", file.type || "audio/mpeg");
  // Header values must be Latin-1: encode so Arabic or accented titles survive.
  request.setRequestHeader("X-Metadata-Encoding", "uri");
  const headers = { title: "X-Track-Title", artist: "X-Track-Artist", genre: "X-Track-Genre", album: "X-Track-Album", language: "X-Track-Language", category: "X-Track-Category", artistCity: "X-Artist-City", artistBio: "X-Artist-Bio", artistInstagram: "X-Artist-Instagram", artistYoutube: "X-Artist-YouTube" };
  for (const [field, header] of Object.entries(headers)) {
    const value = String(values[field] || "").trim();
    if (value) request.setRequestHeader(header, encodeURIComponent(value));
  }
  request.upload.addEventListener("progress", event => {
    if (event.lengthComputable) bar.style.width = `${Math.round((event.loaded / event.total) * 100)}%`;
  });
  const finish = () => { uploading = false; submit.disabled = false; progress.hidden = true; };
  request.addEventListener("load", () => {
    finish();
    let data = {};
    try { data = JSON.parse(request.responseText); } catch { /* keep default */ }
    if (request.status === 401) { lock("Clé refusée ou expirée. Saisis-la à nouveau."); return; }
    if (request.status !== 201) { setStatus("[data-admin-upload-status]", data.error || "L’envoi a échoué.", "error"); return; }
    form.reset();
    showFile(null);
    setStatus("[data-admin-upload-status]", `« ${values.title} » est publié dans le catalogue.`, "success");
    options.onCatalogueChange?.();
  });
  request.addEventListener("error", () => { finish(); setStatus("[data-admin-upload-status]", "Connexion perdue pendant l’envoi. Réessaie.", "error"); });
  request.send(file);
}

async function unlock(form) {
  const candidate = form.elements.token.value.trim();
  if (!candidate) return;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/api/admin/session", { headers: { Authorization: `Bearer ${candidate}` } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(response.status === 401 ? "Clé incorrecte." : data.error || "Vérification impossible.");
    token = candidate;
    render();
  } catch (error) {
    render(error.message);
  }
}

async function saveEdit(form) {
  const key = form.dataset.adminEdit;
  const body = Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, String(value)]));
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await api(`/api/admin/tracks?key=${encodeURIComponent(key)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    editingKey = "";
    setStatus("[data-admin-list-status]", "Modifications enregistrées.", "success");
    options.onCatalogueChange?.();
  } catch (error) {
    button.disabled = false;
    setStatus("[data-admin-list-status]", error.message, "error");
  }
}

// Corrects the content type: Studio tracks change their whole release.
async function changeCategory(select) {
  const track = tracks().find(item => item.key === select.dataset.adminCategory);
  if (!track) return;
  const previous = track.category || "music";
  select.disabled = true;
  try {
    const body = JSON.stringify({ category: select.value });
    const headers = { "Content-Type": "application/json" };
    if (track.source === "studio") await api(`/api/admin/releases/${encodeURIComponent(track.releaseId)}/category`, { method: "PATCH", headers, body });
    else await api(`/api/admin/tracks?key=${encodeURIComponent(track.key)}`, { method: "PATCH", headers, body });
    setStatus("[data-admin-list-status]", track.source === "studio" ? `Type changé pour toute la sortie « ${track.album || track.title} ».` : "Type de contenu enregistré.", "success");
    options.onCatalogueChange?.();
  } catch (error) {
    select.value = previous;
    select.disabled = false;
    setStatus("[data-admin-list-status]", error.message, "error");
  }
}

async function remove(key) {
  const track = tracks().find(item => item.key === key);
  if (!window.confirm(`Supprimer définitivement « ${track?.title || key} » ? Le fichier audio sera effacé.`)) return;
  try {
    await api(`/api/admin/tracks?key=${encodeURIComponent(key)}`, { method: "DELETE" });
    setStatus("[data-admin-list-status]", "Morceau supprimé.", "success");
    options.onCatalogueChange?.();
  } catch (error) {
    setStatus("[data-admin-list-status]", error.message, "error");
  }
}

export function mountAdmin(element, mountOptions = {}) {
  root = element;
  options = mountOptions;
  root.addEventListener("submit", event => {
    const form = event.target;
    if (form.matches("[data-admin-unlock]")) { event.preventDefault(); unlock(form); }
    else if (form.matches("[data-admin-upload]")) { event.preventDefault(); if (!uploading) upload(form); }
    else if (form.matches("[data-admin-edit]")) { event.preventDefault(); saveEdit(form); }
  });
  root.addEventListener("click", event => {
    const target = event.target.closest("button");
    if (!target || !root.contains(target)) return;
    if (target.matches("[data-admin-lock]")) lock();
    else if (target.matches("[data-admin-treasury]")) { treasury = true; render(); }
    else if (target.matches("[data-admin-tab]")) {
      tab = target.dataset.adminTab;
      root.querySelectorAll("[data-admin-tab]").forEach(button => {
        button.classList.toggle("selected", button === target);
        button.setAttribute("aria-pressed", String(button === target));
      });
      renderPanel();
    }
    else if (target.matches("[data-admin-play]")) options.onPlay?.(target.dataset.adminPlay);
    else if (target.matches("[data-admin-start-edit]")) { editingKey = target.dataset.adminStartEdit; refresh(); }
    else if (target.matches("[data-admin-cancel]")) { editingKey = ""; refresh(); }
    else if (target.matches("[data-admin-delete]")) remove(target.dataset.adminDelete);
  });
  root.addEventListener("input", event => {
    if (event.target.matches("[data-admin-filter]")) { filter = event.target.value; refresh(); }
  });
  root.addEventListener("change", event => {
    if (event.target.matches("[data-admin-upload] [name=file]")) showFile(event.target.files[0]);
    else if (event.target.matches("[data-admin-category]")) changeCategory(event.target);
  });
  root.addEventListener("dragover", event => {
    const drop = event.target.closest?.("[data-admin-drop]");
    if (drop) { event.preventDefault(); drop.classList.add("dragging"); }
  });
  root.addEventListener("dragleave", event => event.target.closest?.("[data-admin-drop]")?.classList.remove("dragging"));
  root.addEventListener("drop", event => {
    const drop = event.target.closest?.("[data-admin-drop]");
    if (!drop || !event.dataTransfer?.files?.length) return;
    event.preventDefault();
    drop.classList.remove("dragging");
    const input = drop.querySelector("input[type=file]");
    input.files = event.dataTransfer.files;
    showFile(input.files[0]);
  });
  render();
}
