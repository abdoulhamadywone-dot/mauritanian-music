// Studio Artiste: accounts, artist profiles, releases, team and verification.
// All authorization happens on the server; this module only renders what the
// API allows and never stores credentials (the session is an HttpOnly cookie).

import { CATEGORY_TAGS, preferencesFields, checkedCategories, savePreferences } from "./preferences.js";

const RELEASE_TYPES = { single: "Single", ep: "EP", album: "Album", compilation: "Compilation" };
// Podcasts, sketches, sermons and poems: an "album" is a series of episodes.
const SERIES_TYPES = { single: "Contenu unique", ep: "Mini-série", album: "Série / émission", compilation: "Compilation" };
const CATEGORY_OPTIONS = {
  music: "🎵 Musique",
  slam: "🎤 Slam & poésie",
  podcast: "🎙️ Podcast",
  humour: "😂 Humour",
  religious: "🕌 Religieux"
};
function releaseTypeLabel(release) {
  return ((release.category || "music") === "music" ? RELEASE_TYPES : SERIES_TYPES)[release.releaseType];
}
const STATUS_LABELS = { draft: "Brouillon", scheduled: "Programmée", published: "Publiée", archived: "Archivée" };
const ROLE_LABELS = { owner: "Propriétaire", editor: "Éditeur" };
const PENDING_INVITE_KEY = "mm_pending_invitation";

const studio = {
  root: null,
  onSessionChange: () => {},
  onCatalogueChange: () => {},
  loading: true,
  busy: false,
  session: { accountsEnabled: false, registrationOpen: false, user: null },
  sessionLoaded: false,
  view: "login",
  // "gate": the Studio forms are the sign-in wall shown before the app.
  mode: "studio",
  artistId: "",
  releaseId: "",
  artists: [],
  artist: null,
  releases: [],
  release: null,
  adminRequests: [],
  token: "",
  notice: null,
  uploadProgress: null
};

function escapeHtml(value = "") {
  return String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(String(value).replace(" ", "T") + (String(value).includes("Z") ? "" : "Z"));
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" });
}

function formatSize(bytes) {
  if (!bytes) return "";
  return bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} Mo` : `${Math.ceil(bytes / 1024)} Ko`;
}

async function api(path, { method = "GET", body } = {}) {
  const init = { method, credentials: "same-origin", headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Une erreur est survenue. Réessaie.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function setNotice(type, text) {
  studio.notice = text ? { type, text } : null;
}

// ---------- navigation ----------

async function go(view, params = {}) {
  studio.view = view;
  if (params.artistId !== undefined) studio.artistId = params.artistId;
  if (params.releaseId !== undefined) studio.releaseId = params.releaseId;
  if (!params.keepNotice) studio.notice = null;
  studio.loading = true;
  render();
  try {
    if (view === "dashboard") {
      studio.artists = (await api("/api/studio/artists")).artists;
    } else if (view === "artist") {
      const [detail, releases, earnings, payoutMethod] = await Promise.all([
        api(`/api/studio/artists/${studio.artistId}`),
        api(`/api/studio/artists/${studio.artistId}/releases`),
        // Earnings are informative: a failure must not hide the rest of the profile.
        api(`/api/studio/artists/${studio.artistId}/earnings`).catch(() => null),
        api(`/api/studio/artists/${studio.artistId}/payout-method`).catch(() => null)
      ]);
      studio.artist = detail;
      studio.releases = releases.releases;
      studio.earnings = earnings;
      studio.payoutMethod = payoutMethod;
    } else if (view === "release") {
      studio.release = await api(`/api/studio/releases/${studio.releaseId}`);
      if (!studio.artist || studio.artist.artist.id !== studio.release.release.artistId) {
        studio.artist = await api(`/api/studio/artists/${studio.release.release.artistId}`);
      }
    } else if (view === "distribution") {
      studio.distribution = await api(`/api/studio/releases/${studio.releaseId}/distribution`);
      if (!studio.artist || studio.artist.artist.id !== studio.distribution.release.artistId) {
        studio.artist = await api(`/api/studio/artists/${studio.distribution.release.artistId}`);
      }
    } else if (view === "admin") {
      studio.adminRequests = (await api("/api/admin/verification-requests")).requests;
    }
  } catch (error) {
    if (error.status === 401) {
      await refreshSession();
      studio.view = "login";
      setNotice("error", "Ta session a expiré. Reconnecte-toi.");
    } else {
      setNotice("error", error.message);
      if (view !== "dashboard") studio.view = "dashboard";
    }
  }
  studio.loading = false;
  render();
  studio.root?.scrollIntoView({ block: "start", behavior: "smooth" });
}

async function refreshSession() {
  try {
    studio.session = await api("/api/auth/session");
  } catch {
    studio.session = { accountsEnabled: false, registrationOpen: false, user: null };
  }
  const changed = !studio.sessionLoaded;
  studio.sessionLoaded = true;
  if (changed || !studio.session.accountsEnabled) studio.onSessionChange();
}

/** true / false once the session is known, null while it is loading. */
/** The last known session ({ accountsEnabled, registrationOpen, user }), or null while loading. */
export function studioSession() {
  return studio.sessionLoaded ? studio.session : null;
}

export function studioAccountsEnabled() {
  return studio.sessionLoaded ? studio.session.accountsEnabled : null;
}

// ---------- rendering helpers ----------

function noticeMarkup() {
  if (!studio.notice) return "";
  return `<div class="mm-form-notice ${studio.notice.type}" role="${studio.notice.type === "error" ? "alert" : "status"}">${escapeHtml(studio.notice.text)}</div>`;
}

function field(label, name, { type = "text", value = "", required = false, max, placeholder = "", autocomplete = "", hint = "", min } = {}) {
  const attributes = [
    `name="${name}"`, `type="${type}"`, `value="${escapeHtml(value)}"`,
    required ? "required" : "", max ? `maxlength="${max}"` : "", min ? `minlength="${min}"` : "",
    placeholder ? `placeholder="${escapeHtml(placeholder)}"` : "", autocomplete ? `autocomplete="${autocomplete}"` : ""
  ].filter(Boolean).join(" ");
  return `<label class="mm-field"><span>${label}</span><input ${attributes}>${hint ? `<small>${hint}</small>` : ""}</label>`;
}

function textarea(label, name, value = "", max = 1500, placeholder = "") {
  return `<label class="mm-field"><span>${label}</span><textarea name="${name}" rows="4" maxlength="${max}" placeholder="${escapeHtml(placeholder)}">${escapeHtml(value)}</textarea></label>`;
}

function select(label, name, options, selected) {
  return `<label class="mm-field"><span>${label}</span><select name="${name}">${Object.entries(options).map(([value, text]) => `<option value="${value}" ${value === selected ? "selected" : ""}>${text}</option>`).join("")}</select></label>`;
}

function header(title, subtitle, back) {
  const user = studio.session.user;
  return `<div class="mm-studio-heading"><div><p class="mm-kicker">${studio.mode === "gate" ? "MRMUSIFY · MAURITANIE" : "ESPACE CRÉATEUR · MAURITANIE"}</p><h1>${title}</h1>${subtitle ? `<p>${subtitle}</p>` : ""}</div><span class="mm-studio-mark">♫</span></div>
  ${user ? `<nav class="mm-studio-nav" aria-label="Studio">
    ${back ? `<button type="button" data-go="${back.view}" ${back.artistId ? `data-artist-id="${escapeHtml(back.artistId)}"` : ""}>← ${escapeHtml(back.label)}</button>` : ""}
    <button type="button" data-go="dashboard" class="${studio.view === "dashboard" ? "active" : ""}">Mes profils</button>
    <button type="button" data-go="account" class="${studio.view === "account" ? "active" : ""}">Mon compte</button>
    ${user.isPlatformAdmin ? `<button type="button" data-go="admin" class="${studio.view === "admin" ? "active" : ""}">Vérifications</button>` : ""}
    <span class="mm-studio-user">${escapeHtml(user.displayName)}</span>
    <button type="button" data-action="logout">Se déconnecter</button>
  </nav>` : ""}
  ${noticeMarkup()}`;
}

function statusBadge(status) {
  return `<span class="mm-status mm-status-${status}">${STATUS_LABELS[status] || status}</span>`;
}

// ---------- distribution ----------

const DISTRIBUTION_ACTIVE = ["pending", "approved", "delivered", "live"];
const DISTRIBUTION_STEPS = ["pending", "approved", "delivered", "live"];

const ARTIST_LINK_FIELDS = [
  ["Site web", "websiteUrl", "https://..."],
  ["YouTube", "youtubeUrl", "https://youtube.com/@..."],
  ["Instagram", "instagramUrl", "https://instagram.com/..."],
  ["TikTok", "tiktokUrl", "https://tiktok.com/@..."],
  ["Facebook", "facebookUrl", "https://facebook.com/..."],
  ["Spotify (profil artiste)", "spotifyUrl", "https://open.spotify.com/artist/..."],
  ["Apple Music (profil artiste)", "appleMusicUrl", "https://music.apple.com/artist/..."],
  ["Audiomack", "audiomackUrl", "https://audiomack.com/..."],
  ["Boomplay", "boomplayUrl", "https://www.boomplay.com/artists/..."]
];

function presenceCard(presence, artist) {
  if (!presence) return "";
  const ready = presence.youtube && presence.social >= 2;
  return `<section class="mm-studio-card mm-presence">
    <div class="mm-studio-card-head"><h3>Présence en ligne</h3><span>${presence.filled} / ${presence.total}</span></div>
    <p class="mm-studio-muted">Pas obligatoire pour distribuer, mais nécessaire plus tard pour protéger tes morceaux avec YouTube Content ID et obtenir ta chaîne officielle d'artiste : le distributeur vérifie ta chaîne YouTube, tes réseaux sociaux et tes profils sur les plateformes.</p>
    <ul class="mm-presence-links">${presence.links.map(link => `<li class="${link.url ? "ok" : ""}"><span aria-hidden="true">${link.url ? "✓" : "○"}</span>${link.url ? `<a href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)} ↗</a>` : escapeHtml(link.label)}</li>`).join("")}</ul>
    <p class="${ready ? "mm-presence-ok" : "mm-studio-muted"}">${ready ? "Bonne base pour une demande Content ID." : "Conseil : ajoute au moins ta chaîne YouTube et deux réseaux sociaux actifs."}</p>
    <button class="mm-secondary" type="button" data-go="artist" data-artist-id="${escapeHtml(artist.id)}">Compléter mes liens</button>
  </section>`;
}

function distributionView() {
  const { release, tracks, platforms, checklist, ready, canRequest, request, presence } = studio.distribution;
  const artist = studio.artist.artist;
  const locked = Boolean(request && DISTRIBUTION_ACTIVE.includes(request.status));
  const platformName = id => platforms.find(platform => platform.id === id)?.label || id;
  const done = checklist.filter(item => item.ok).length;
  const cover = release.cover
    ? `<img class="mm-distribution-cover" src="${escapeHtml(release.cover.url)}?v=${encodeURIComponent(release.updatedAt || "")}" alt="Pochette de ${escapeHtml(release.title)}"><p class="mm-studio-muted">${release.cover.width} × ${release.cover.height} pixels</p>`
    : '<div class="mm-distribution-cover mm-distribution-cover-empty">Pas encore de pochette</div>';
  const step = request ? DISTRIBUTION_STEPS.indexOf(request.status) : -1;
  const statusCard = request ? `<section class="mm-studio-card mm-distribution-status">
      <div class="mm-studio-card-head"><h3>Suivi de la distribution</h3><span class="mm-status mm-distribution-${request.status}">${escapeHtml(request.statusLabel)}</span></div>
      ${step >= 0 ? `<ol class="mm-distribution-steps">${["Demande envoyée", "Validée par MrMusify", "Envoyée aux plateformes", "En ligne"].map((label, index) => `<li class="${index <= step ? "done" : ""}">${label}</li>`).join("")}</ol>` : ""}
      <p>Plateformes : ${request.platforms.map(id => escapeHtml(platformName(id))).join(", ")}.</p>
      ${request.note ? `<p class="mm-distribution-note"><strong>Message de l'équipe :</strong> ${escapeHtml(request.note)}</p>` : ""}
      ${Object.keys(request.links).length ? `<div class="mm-distribution-links">${Object.entries(request.links).map(([id, url]) => `<a class="mm-secondary" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(platformName(id))} ↗</a>`).join("")}</div>` : ""}
      ${request.status === "pending" && canRequest ? '<button class="mm-link" type="button" data-action="cancel-distribution">Annuler la demande</button>' : ""}
      ${["rejected", "cancelled"].includes(request.status) ? "<p class=\"mm-studio-muted\">Corrige ta sortie si besoin, puis envoie une nouvelle demande ci-dessous.</p>" : ""}
    </section>` : "";
  return `${header("Distribuer <em>partout.</em>", `${escapeHtml(release.title)} · ${escapeHtml(artist.displayName)}`, { view: "release", artistId: artist.id, label: release.title })}
  ${statusCard}
  <section class="mm-studio-card">
    <div class="mm-studio-card-head"><h3>Avant d'envoyer</h3><span>${done} / ${checklist.length}</span></div>
    <ul class="mm-checklist">${checklist.map(item => `<li class="${item.ok ? "ok" : ""}"><span aria-hidden="true">${item.ok ? "✓" : "○"}</span><div><strong>${escapeHtml(item.label)}</strong>${!item.ok && item.hint ? `<small>${escapeHtml(item.hint)}</small>` : ""}</div></li>`).join("")}</ul>
  </section>
  ${presenceCard(presence, artist)}
  <fieldset class="mm-distribution-fields" ${locked ? "disabled" : ""}>
  ${locked ? '<p class="mm-studio-muted">Une demande est en cours : ces informations sont verrouillées.</p>' : ""}
  <div class="mm-studio-columns">
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Pochette</h3></div>
      ${cover}
      <form class="mm-form" data-form="cover">
        <label class="mm-field"><span>Nouvelle pochette</span><input type="file" name="file" accept="image/jpeg,image/png" required><small>Image carrée JPG ou PNG, 3000 × 3000 pixels recommandés, 15 Mo maximum. Pas de texte flou, de logo de plateforme ni de contenu choquant.</small></label>
        <button class="mm-primary" type="submit">Envoyer la pochette</button>
      </form>
    </section>
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Droits et codes</h3></div>
      <form class="mm-form" data-form="distribution-info">
        ${field("Mention © (pochette et textes)", "copyrightLine", { value: release.copyrightLine, max: 200, placeholder: `© ${new Date().getFullYear()} ${artist.displayName}` })}
        ${field("Mention ℗ (enregistrement)", "phonographicLine", { value: release.phonographicLine, max: 200, placeholder: `℗ ${new Date().getFullYear()} ${artist.displayName}` })}
        ${field("Date de sortie", "releaseDate", { type: "date", value: release.releaseDate || (release.publishedAt || "").slice(0, 10) })}
        ${field("Code UPC (facultatif)", "upc", { value: release.upc, max: 13, hint: "Laisse vide : MrMusify en obtiendra un auprès du distributeur." })}
        <button class="mm-primary" type="submit">Enregistrer</button>
      </form>
    </section>
  </div>
  <section class="mm-studio-card">
    <div class="mm-studio-card-head"><h3>Crédits des morceaux</h3><span>${tracks.length}</span></div>
    <div class="mm-credits-list">${tracks.map(track => `<form class="mm-form mm-credits" data-form="credits" data-track-id="${escapeHtml(track.id)}">
      <div class="mm-credits-head"><strong>${track.trackNumber ? `${track.trackNumber}. ` : ""}${escapeHtml(track.title)}</strong><span class="mm-status ${track.lossless ? "mm-status-published" : "mm-status-archived"}">${track.lossless ? "Qualité studio" : "MP3 : à renvoyer en WAV ou FLAC"}</span></div>
      ${field("Auteurs-compositeurs (noms réels)", "songwriters", { value: track.songwriters, max: 400, placeholder: "Prénom Nom, Prénom Nom" })}
      ${field("Producteurs (facultatif)", "producers", { value: track.producers, max: 400 })}
      ${field("ISRC (facultatif)", "isrc", { value: track.isrc, max: 15, placeholder: "Fourni par MrMusify si vide" })}
      <button class="mm-secondary" type="submit">Enregistrer</button>
    </form>`).join("")}</div>
  </section>
  </fieldset>
  ${locked ? "" : `<section class="mm-studio-card mm-distribution-request">
    <div class="mm-studio-card-head"><h3>Envoyer la demande</h3></div>
    ${canRequest ? `<form class="mm-form" data-form="distribute">
      <fieldset class="mm-platform-grid"><legend>Plateformes</legend>${platforms.map(platform => `<label class="mm-check"><input type="checkbox" name="platform-${platform.id}" checked> ${escapeHtml(platform.label)}</label>`).join("")}</fieldset>
      <label class="mm-check"><input type="checkbox" name="rightsConfirmed" required> Je certifie détenir tous les droits sur ces morceaux et cette pochette (aucun sample, aucune reprise non autorisée) et j'autorise MrMusify à les distribuer.</label>
      <button class="mm-primary" type="submit" ${ready ? "" : "disabled"}>Demander la distribution</button>
      ${ready ? "" : '<p class="mm-studio-muted">Complète d\'abord la liste « Avant d\'envoyer ».</p>'}
    </form>` : "<p>Seul un propriétaire du profil peut demander la distribution.</p>"}
  </section>`}
  <p class="mm-studio-muted mm-distribution-footnote">La validation par l'équipe MrMusify prend quelques jours, puis comptez 1 à 3 semaines pour la mise en ligne sur les plateformes. Une fois en ligne sur YouTube, nous pourrons demander ta chaîne officielle d'artiste.</p>`;
}

// ---------- views ----------

function oauthButtons() {
  if (!studio.session.providers?.includes("google")) return "";
  return `<a class="mm-oauth-button" href="/api/auth/oauth/google/start"><svg viewBox="0 0 48 48" aria-hidden="true" width="18" height="18"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg><span>Continuer avec Google</span></a>
  <div class="mm-oauth-divider"><span>ou avec ton e-mail</span></div>`;
}


function loginView() {
  const open = studio.session.registrationOpen;
  const gate = studio.mode === "gate";
  return `${gate ? noticeMarkup() : header("Studio <em>Artiste.</em>", "Connecte-toi pour gérer ton profil, tes sorties et ton équipe.")}
  <div class="mm-auth-grid">
    <form class="mm-studio-card mm-form" data-form="login">
      <h3>Connexion</h3>
      ${oauthButtons()}
      ${field("Adresse e-mail", "email", { type: "email", required: true, autocomplete: "email", max: 254 })}
      ${field("Mot de passe", "password", { type: "password", required: true, autocomplete: "current-password", max: 128 })}
      <button class="mm-primary" type="submit">Se connecter</button>
      <button class="mm-link" type="button" data-go="forgot">Mot de passe oublié ?</button>
    </form>
    <div class="mm-studio-card mm-form">
      <h3>Nouveau sur MrMusify ?</h3>
      <p>${gate ? "Crée ton compte gratuit pour écouter toute la musique mauritanienne, suivre tes artistes et créer tes playlists." : "Crée un compte pour publier ta musique, compléter ton profil d'artiste et demander le badge vérifié."}</p>
      ${open ? `<button class="mm-secondary" type="button" data-go="register">Créer un compte</button>` : `<p class="mm-studio-muted">Les inscriptions ne sont pas encore ouvertes.</p>`}
      ${open ? `<button class="mm-link" type="button" data-go="resend">Je n'ai pas reçu l'e-mail de confirmation</button>` : ""}
    </div>
  </div>`;
}

function registerView() {
  return `${header("Créer un <em>compte.</em>", "Un e-mail de confirmation te sera envoyé.", { view: "login", label: "Connexion" })}
  <form class="mm-studio-card mm-form mm-narrow" data-form="register">
    ${oauthButtons()}
    ${field("Nom affiché", "displayName", { required: true, max: 80, min: 2, autocomplete: "name" })}
    ${field("Adresse e-mail", "email", { type: "email", required: true, autocomplete: "email", max: 254 })}
    ${field("Mot de passe", "password", { type: "password", required: true, autocomplete: "new-password", max: 128, min: 10, hint: "Au moins 10 caractères." })}
    <button class="mm-primary" type="submit">Créer mon compte</button>
    <button class="mm-link" type="button" data-go="login">J'ai déjà un compte</button>
  </form>`;
}

function emailOnlyView(kind) {
  const forgot = kind === "forgot";
  return `${header(forgot ? "Mot de passe <em>oublié.</em>" : "Renvoyer la <em>confirmation.</em>", forgot ? "Indique ton adresse : tu recevras un lien pour choisir un nouveau mot de passe." : "Indique ton adresse : un nouveau lien de confirmation te sera envoyé.", { view: "login", label: "Connexion" })}
  <form class="mm-studio-card mm-form mm-narrow" data-form="${kind}">
    ${field("Adresse e-mail", "email", { type: "email", required: true, autocomplete: "email", max: 254 })}
    <button class="mm-primary" type="submit">Envoyer le lien</button>
  </form>`;
}

function resetView() {
  return `${header("Nouveau <em>mot de passe.</em>", "Choisis un nouveau mot de passe pour ton compte.")}
  <form class="mm-studio-card mm-form mm-narrow" data-form="reset">
    ${field("Nouveau mot de passe", "password", { type: "password", required: true, autocomplete: "new-password", max: 128, min: 10, hint: "Au moins 10 caractères." })}
    ${field("Confirme le mot de passe", "confirm", { type: "password", required: true, autocomplete: "new-password", max: 128, min: 10 })}
    <button class="mm-primary" type="submit">Enregistrer</button>
  </form>`;
}

function dashboardView() {
  const cards = studio.artists.map(artist => `<button type="button" class="mm-studio-card mm-artist-tile" data-go="artist" data-artist-id="${escapeHtml(artist.id)}">
      <span class="mm-artist-avatar mm-artist-avatar-0">${escapeHtml(artist.displayName.slice(0, 1).toUpperCase())}</span>
      <span><strong>${escapeHtml(artist.displayName)} ${artist.verified ? '<span class="mm-verified" title="Profil vérifié">✓</span>' : ""}</strong>
      <small>${ROLE_LABELS[artist.role]}${artist.city ? " · " + escapeHtml(artist.city) : ""}</small></span>
      <span class="mm-artist-open">Gérer →</span>
    </button>`).join("");
  return `${header("Mes <em>profils.</em>", "Les profils d'artiste que tu gères.")}
  ${studio.artists.length ? `<div class="mm-studio-tiles">${cards}</div>` : `<div class="mm-studio-card"><p>Tu ne gères encore aucun profil. Crée le tien ci-dessous, ou demande à l'équipe d'un artiste de t'inviter.</p></div>`}
  <form class="mm-studio-card mm-form mm-narrow" data-form="create-artist">
    <h3>Créer un profil d'artiste</h3>
    ${field("Nom d'artiste", "displayName", { required: true, max: 120, min: 2 })}
    ${field("Ville", "city", { max: 80, placeholder: "Nouakchott, Nouadhibou, Kaédi..." })}
    ${field("Langue principale", "primaryLanguage", { max: 40, placeholder: "Hassaniya, Pulaar, Soninké, Wolof..." })}
    <button class="mm-primary" type="submit">Créer le profil</button>
  </form>`;
}

const formatMoney = value => `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(value || 0)} MRU`;
const formatCount = value => new Intl.NumberFormat("fr-FR").format(value || 0);
const MONTH_NAMES = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const monthLabel = month => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

function earningsBlock(earnings) {
  if (!earnings) return "";
  const { listens, months } = earnings;
  const current = months[0];
  const max = Math.max(1, ...listens.days.map(day => day.listens));
  const totalEarned = months.reduce((sum, month) => sum + month.earnedMru, 0);
  const totalPaid = months.reduce((sum, month) => sum + month.paidMru, 0);
  return `<section class="mm-studio-card mm-earnings">
    <div class="mm-studio-card-head"><h3>Écoutes et revenus</h3><span>${earnings.artistSharePercent} % des pubs pour toi</span></div>
    <div class="mm-studio-stats">
      <article><span>Écoutes (30 jours)</span><strong>${formatCount(listens.last30Days)}</strong></article>
      <article><span>Gagné en ${monthLabel(current.month)}</span><strong>${formatMoney(current.earnedMru)}</strong></article>
      <article><span>Solde à recevoir</span><strong>${formatMoney(earnings.balanceMru ?? Math.max(0, totalEarned - totalPaid))}</strong></article>
    </div>
    <div class="mm-chart" role="img" aria-label="Écoutes par jour sur 30 jours">${listens.days.map(day => `<span style="height:${Math.max(2, Math.round((day.listens / max) * 100))}%" title="${escapeHtml(day.day)} : ${formatCount(day.listens)}"></span>`).join("")}</div>
    <div class="mm-earnings-columns">
      <div><h4>Par mois</h4><table class="mm-earnings-table"><thead><tr><th>Mois</th><th>Écoutes</th><th>Pubs</th><th>Gagné</th><th>Reçu</th></tr></thead><tbody>
        ${months.map(month => `<tr><td>${monthLabel(month.month)}</td><td>${formatCount(month.listens)}</td><td>${formatCount(month.impressions)}</td><td>${formatMoney(month.earnedMru)}</td><td>${formatMoney(month.paidMru)}</td></tr>`).join("")}
      </tbody></table></div>
      <div><h4>Tes titres les plus écoutés</h4>${listens.topTracks.length ? `<ol class="mm-top-tracks">${listens.topTracks.map(track => `<li><span><strong>${escapeHtml(track.title || "Titre")}</strong></span><b>${formatCount(track.listens)}</b></li>`).join("")}</ol>` : "<p>Pas encore d'écoute comptée. Partage tes titres !</p>"}</div>
    </div>
    <p class="mm-studio-muted">Une écoute compte après 30 secondes. Chaque pub diffusée pendant l'écoute de tes titres te rapporte ${earnings.artistSharePercent} % de sa valeur. Les paiements se font par mobile money à partir de ${formatMoney(earnings.payoutMinimumMru)}.</p>
  </section>`;
}

function payoutCard() {
  const data = studio.payoutMethod;
  if (!data) return "";
  const { method, canEdit, providers } = data;
  const earnings = studio.earnings;
  const history = earnings?.payouts || [];
  const current = method
    ? `<p class="mm-payout-current"><strong>${escapeHtml(method.providerLabel)}</strong> · ${escapeHtml(method.phone)}${method.holderName ? ` · ${escapeHtml(method.holderName)}` : ""}</p>`
    : '<p class="mm-studio-muted">Aucun moyen de paiement : indique ton compte pour recevoir tes revenus.</p>';
  const form = canEdit ? `<form class="mm-form" data-form="payout-method">
      ${select("Opérateur", "provider", providers, method?.provider || "bankily")}
      ${field("Numéro du compte", "phone", { type: "tel", value: method?.phone || "", required: true, max: 20, placeholder: "22 12 34 56", hint: "8 chiffres, le numéro lié à ton compte mobile money." })}
      ${field("Nom du titulaire", "holderName", { value: method?.holderName || "", required: true, min: 2, max: 120, hint: "Tel qu'il apparaît sur le compte : nous le vérifions avant chaque paiement." })}
      <button class="mm-primary" type="submit">${method ? "Mettre à jour" : "Enregistrer"}</button>
      ${method ? '<button class="mm-link" type="button" data-action="delete-payout-method">Supprimer ce moyen de paiement</button>' : ""}
    </form>` : '<p class="mm-studio-muted">Seul un propriétaire du profil peut changer le moyen de paiement.</p>';
  return `<section class="mm-studio-card mm-payout-card">
    <div class="mm-studio-card-head"><h3>Paiements</h3>${earnings ? `<span>${formatMoney(earnings.balanceMru)} à recevoir</span>` : ""}</div>
    ${current}
    ${form}
    <p class="mm-studio-muted">Les revenus d'un mois sont payés au début du mois suivant, dès que ton solde atteint ${formatMoney(earnings?.payoutMinimumMru)}. En dessous, il est reporté. Chaque changement de compte est signalé par e-mail à tous les propriétaires du profil.</p>
    <h4>Historique</h4>
    ${history.length ? `<ul class="mm-payout-history">${history.map(payout => `<li><span><strong>${formatMoney(payout.amountMru)}</strong><small>${escapeHtml(payout.method)}${payout.reference ? ` · réf. ${escapeHtml(payout.reference)}` : ""}</small></span><time>${formatDate(payout.paidAt)}</time></li>`).join("")}</ul>` : "<p class=\"mm-studio-muted\">Aucun paiement pour l'instant.</p>"}
  </section>`;
}

function publicArtistUrl(artist) {
  return `${location.origin}/a/${encodeURIComponent(artist.slug)}`;
}
function shareCard(artist) {
  if (!artist.slug) return "";
  const url = publicArtistUrl(artist);
  return `<section class="mm-studio-card mm-share-card">
    <div class="mm-studio-card-head"><h3>Ton lien public</h3></div>
    <p class="mm-studio-muted">Mets ce lien dans ta bio Instagram, TikTok ou WhatsApp. Tout le monde peut l’ouvrir, même sans compte : ton profil, tes morceaux publiés et un extrait de 30 secondes.</p>
    <p class="mm-share-url"><a href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(url.replace(/^https?:\/\//, ""))}</a></p>
    <button class="mm-secondary" type="button" data-action="copy-artist-link">Copier le lien</button>
  </section>`;
}
function artistView() {
  const { artist, members, invitations, verification } = studio.artist;
  const isOwner = artist.role === "owner";
  const releases = studio.releases.map(release => `<li><button type="button" data-go="release" data-release-id="${escapeHtml(release.id)}">
      <span class="mm-studio-release-icon">♫</span>
      <span><strong>${escapeHtml(release.title)}</strong><small>${CATEGORY_TAGS[release.category || "music"]} · ${releaseTypeLabel(release)} · ${release.trackCount} morceau${release.trackCount > 1 ? "x" : ""}${release.status === "scheduled" ? " · le " + formatDate(release.scheduledAt) : ""}</small></span>
      ${statusBadge(release.status)}
    </button></li>`).join("");
  const verificationBlock = artist.verified
    ? `<p class="mm-verified-line"><span class="mm-verified">✓</span> Ce profil est vérifié par l'équipe MrMusify.</p>`
    : verification?.status === "pending"
      ? `<p>Demande envoyée le ${formatDate(verification.submittedAt)}. Elle est en cours d'examen.</p>`
      : `${verification?.status === "rejected" ? `<p class="mm-form-notice error">Demande refusée${verification.reviewNote ? " : " + escapeHtml(verification.reviewNote) : "."}</p>` : ""}
        <form class="mm-form" data-form="verification">
          <p>Le badge vérifié confirme aux auditeurs que ce profil appartient bien à l'artiste. Ajoute un lien qui le prouve : page officielle, article de presse, chaîne YouTube officielle...</p>
          ${field("Lien de preuve (https://)", "evidenceUrl", { type: "url", required: true, max: 300 })}
          <button class="mm-secondary" type="submit">Demander la vérification</button>
        </form>`;
  return `${header(`${escapeHtml(artist.displayName)}${artist.verified ? ' <span class="mm-verified" title="Profil vérifié">✓</span>' : ""}`, `${ROLE_LABELS[artist.role]} de ce profil.`)}
  ${shareCard(artist)}
  ${earningsBlock(studio.earnings)}
  ${payoutCard()}
  <div class="mm-studio-columns">
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Sorties</h3><span>${studio.releases.length}</span></div>
      ${studio.releases.length ? `<ul class="mm-studio-release-list mm-release-buttons">${releases}</ul>` : "<p>Aucune sortie pour l'instant.</p>"}
      <form class="mm-form" data-form="create-release">
        <h4>Nouvelle sortie</h4>
        ${field("Titre", "title", { required: true, max: 160 })}
        ${select("Type de contenu", "category", CATEGORY_OPTIONS, "music")}
        ${select("Format", "releaseType", { single: "Single · contenu unique", ep: "EP · mini-série", album: "Album · série / émission", compilation: "Compilation" }, "single")}
        <p class="mm-studio-muted">Choisis bien le type : les auditeurs peuvent masquer la musique, les podcasts, l’humour ou le contenu religieux. Pour un podcast, une « série » regroupe tes épisodes.</p>
        <button class="mm-primary" type="submit">Créer le brouillon</button>
      </form>
    </section>
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Profil public</h3></div>
      <form class="mm-form" data-form="artist-profile">
        ${field("Nom d'artiste", "displayName", { value: artist.displayName, required: true, max: 120, min: 2, hint: artist.verified ? "Le nom d'un profil vérifié ne peut être changé que par l'équipe." : "" })}
        ${field("Ville", "city", { value: artist.city, max: 80 })}
        ${field("Langue principale", "primaryLanguage", { value: artist.primaryLanguage, max: 40 })}
        ${textarea("Biographie", "biography", artist.biography, 1500, "Présente l'artiste en quelques phrases.")}
        <fieldset class="mm-link-fields"><legend>Liens publics</legend>
          <p class="mm-studio-muted">Les distributeurs les vérifient avant d'ouvrir YouTube Content ID : chaîne YouTube avec des vidéos officielles, réseaux sociaux actifs, profils sur les plateformes.</p>
          ${ARTIST_LINK_FIELDS.map(([label, name, placeholder]) => field(label, name, { type: "url", value: artist[name] || "", max: 300, placeholder })).join("")}
        </fieldset>
        <button class="mm-primary" type="submit">Enregistrer le profil</button>
      </form>
    </section>
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Équipe</h3><span>${members.length}</span></div>
      <ul class="mm-member-list">${members.map(member => `<li><span><strong>${escapeHtml(member.displayName)}${member.isYou ? " (toi)" : ""}</strong><small>${ROLE_LABELS[member.role]}${member.email ? " · " + escapeHtml(member.email) : ""}</small></span>
        ${(isOwner && !member.isYou) || (member.isYou && member.role === "editor") ? `<button type="button" class="mm-link" data-action="remove-member" data-user-id="${escapeHtml(member.userId)}" data-name="${escapeHtml(member.displayName)}">${member.isYou ? "Quitter" : "Retirer"}</button>` : ""}</li>`).join("")}</ul>
      ${isOwner ? `${invitations.length ? `<h4>Invitations en attente</h4><ul class="mm-member-list">${invitations.map(invite => `<li><span><strong>${escapeHtml(invite.email)}</strong><small>Expire le ${formatDate(invite.expiresAt)}</small></span><button type="button" class="mm-link" data-action="revoke-invite" data-invite-id="${escapeHtml(invite.id)}">Annuler</button></li>`).join("")}</ul>` : ""}
      <form class="mm-form" data-form="invite">
        <h4>Inviter un éditeur</h4>
        <p>Un éditeur peut modifier le profil et gérer les sorties, mais pas l'équipe.</p>
        ${field("Adresse e-mail", "email", { type: "email", required: true, max: 254 })}
        <button class="mm-secondary" type="submit">Envoyer l'invitation</button>
      </form>` : ""}
    </section>
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Vérification</h3>${artist.verified ? '<span>Vérifié</span>' : ""}</div>
      ${verificationBlock}
    </section>
  </div>`;
}

function trackRow(track, editable) {
  return `<li class="mm-track-edit">
    <div class="mm-track-edit-head"><strong>${track.trackNumber ?? "–"}. ${escapeHtml(track.title)}</strong><small>${escapeHtml([track.genre, track.language, track.isrc, track.explicitContent ? "Explicite" : "", formatSize(track.audioSize)].filter(Boolean).join(" · "))}</small></div>
    <audio controls preload="none" src="${escapeHtml(track.previewUrl)}"></audio>
    ${editable ? `<details><summary>Modifier ce morceau</summary>
      <form class="mm-form mm-form-inline" data-form="track" data-track-id="${escapeHtml(track.id)}">
        ${field("Titre", "title", { value: track.title, required: true, max: 160 })}
        ${field("N° de piste", "trackNumber", { type: "number", value: track.trackNumber ?? "", required: true })}
        ${field("Genre", "genre", { value: track.genre, max: 60 })}
        ${field("Langue", "language", { value: track.language, max: 40 })}
        ${field("ISRC", "isrc", { value: track.isrc, max: 15, placeholder: "FR-AB1-24-00001" })}
        <label class="mm-check"><input type="checkbox" name="explicitContent" ${track.explicitContent ? "checked" : ""}> Contenu explicite</label>
        <div class="mm-form-actions"><button class="mm-primary" type="submit">Enregistrer</button><button class="mm-danger" type="button" data-action="delete-track" data-track-id="${escapeHtml(track.id)}" data-name="${escapeHtml(track.title)}">Supprimer</button></div>
      </form></details>` : ""}
  </li>`;
}

function releaseView() {
  const { release, tracks } = studio.release;
  const artist = studio.artist.artist;
  const draft = release.status === "draft";
  const minDate = new Date(Date.now() + 5 * 60 * 1000);
  const localMin = new Date(minDate.getTime() - minDate.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  let actions = "";
  if (draft) {
    actions = `<div class="mm-publish-box">
      <button class="mm-primary" type="button" data-action="publish">Publier maintenant</button>
      <form class="mm-form-inline" data-form="schedule"><label class="mm-field"><span>Ou programmer la sortie</span><input type="datetime-local" name="publishAt" min="${localMin}" required></label><button class="mm-secondary" type="submit">Programmer</button></form>
      <button class="mm-danger" type="button" data-action="delete-release">Supprimer le brouillon</button>
    </div>`;
  } else if (release.status === "scheduled") {
    actions = `<p>Publication prévue le <strong>${formatDate(release.scheduledAt)}</strong>.</p><button class="mm-secondary" type="button" data-action="unschedule">Annuler la programmation</button>`;
  } else if (release.status === "published") {
    actions = `<p>En ligne depuis le ${formatDate(release.publishedAt)}. Elle apparaît dans le catalogue public.</p><button class="mm-secondary" type="button" data-action="archive">Archiver (retirer du catalogue)</button>`;
  } else {
    actions = `<p>Cette sortie est archivée et n'est plus visible dans le catalogue.</p><button class="mm-secondary" type="button" data-action="restore">Remettre en brouillon</button>`;
  }
  const progress = studio.uploadProgress;
  return `${header(escapeHtml(release.title), `${CATEGORY_TAGS[release.category || "music"]} · ${releaseTypeLabel(release)} de ${escapeHtml(artist.displayName)} · ${STATUS_LABELS[release.status]}`, { view: "artist", artistId: artist.id, label: artist.displayName })}
  <section class="mm-studio-card mm-release-status">
    <div class="mm-studio-card-head"><h3>Publication</h3>${statusBadge(release.status)}</div>
    ${actions}
    <div class="mm-distribute-cta">
      <div><strong>Distribuer sur YouTube, Spotify, Apple Music…</strong><p class="mm-studio-muted">MrMusify envoie ta sortie sur les grandes plateformes mondiales et africaines.</p></div>
      <button class="mm-secondary" type="button" data-go="distribution" data-release-id="${escapeHtml(release.id)}">Préparer la distribution</button>
    </div>
    ${draft ? "" : '<p class="mm-studio-muted">Pour modifier les informations ou les morceaux, repasse d\'abord la sortie en brouillon.</p>'}
  </section>
  <div class="mm-studio-columns">
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Morceaux</h3><span>${tracks.length}</span></div>
      ${tracks.length ? `<ol class="mm-track-edit-list">${tracks.map(track => trackRow(track, draft)).join("")}</ol>` : "<p>Ajoute au moins un morceau avant de publier.</p>"}
      ${draft ? `<form class="mm-form" data-form="upload">
        <h4>Ajouter un morceau</h4>
        <label class="mm-field"><span>Fichier audio</span><input type="file" name="file" accept="audio/*,.mp3,.m4a,.aac,.ogg,.wav,.flac,.webm" required><small>MP3, M4A, AAC, OGG, WAV, FLAC ou WEBM. 100 Mo maximum.</small></label>
        ${field("Titre", "title", { required: true, max: 160 })}
        ${field("Genre", "genre", { max: 60, placeholder: "Afro, traditionnel, rap..." })}
        ${field("Langue", "language", { max: 40, value: artist.primaryLanguage })}
        ${field("ISRC (facultatif)", "isrc", { max: 15, placeholder: "FR-AB1-24-00001" })}
        <label class="mm-check"><input type="checkbox" name="explicit"> Contenu explicite</label>
        ${progress !== null ? `<div class="mm-studio-progress" role="progressbar" aria-valuenow="${progress}" aria-valuemin="0" aria-valuemax="100"><span style="width:${progress}%"></span></div><p class="mm-studio-muted">Envoi en cours : ${progress}%</p>` : ""}
        <button class="mm-primary" type="submit" ${progress !== null ? "disabled" : ""}>Envoyer le morceau</button>
      </form>` : ""}
    </section>
    <section class="mm-studio-card">
      <div class="mm-studio-card-head"><h3>Informations</h3></div>
      <form class="mm-form" data-form="release">
        <fieldset ${draft ? "" : "disabled"}>
        ${field("Titre", "title", { value: release.title, required: true, max: 160 })}
        ${select("Type de contenu", "category", CATEGORY_OPTIONS, release.category || "music")}
        ${select("Format", "releaseType", { single: "Single · contenu unique", ep: "EP · mini-série", album: "Album · série / émission", compilation: "Compilation" }, release.releaseType)}
        ${textarea("Description", "description", release.description)}
        ${field("Date de sortie affichée", "releaseDate", { type: "date", value: release.releaseDate || "" })}
        ${field("Code UPC (facultatif)", "upc", { value: release.upc, max: 13, placeholder: "12 ou 13 chiffres" })}
        ${field("Mention de copyright", "copyrightLine", { value: release.copyrightLine, max: 200, placeholder: "© 2026 Nom de l'artiste" })}
        ${draft ? '<button class="mm-primary" type="submit">Enregistrer</button>' : ""}
        </fieldset>
      </form>
    </section>
  </div>`;
}

function accountView() {
  const user = studio.session.user;
  return `${header("Mon <em>compte.</em>", escapeHtml(user.email))}
  <form class="mm-studio-card mm-form mm-narrow" data-form="preferences">
    <h3>Mes préférences de contenu</h3>
    <p>Coche ce que tu ne veux pas voir sur MrMusify : accueil, recherche, artistes et lecture automatique.</p>
    ${preferencesFields(user.hiddenCategories || [])}
    <button class="mm-primary" type="submit">Enregistrer mes préférences</button>
  </form>
  <form class="mm-studio-card mm-form mm-narrow" data-form="change-password">
    <h3>Changer de mot de passe</h3>
    <p>Tes autres appareils seront déconnectés.</p>
    ${field("Mot de passe actuel", "currentPassword", { type: "password", required: true, autocomplete: "current-password", max: 128 })}
    ${field("Nouveau mot de passe", "newPassword", { type: "password", required: true, autocomplete: "new-password", max: 128, min: 10, hint: "Au moins 10 caractères." })}
    <button class="mm-primary" type="submit">Modifier le mot de passe</button>
  </form>`;
}

function adminView() {
  return `${header("Demandes de <em>vérification.</em>", "Vérifie chaque preuve avant d'accorder le badge.")}
  ${studio.adminRequests.length ? studio.adminRequests.map(request => `<form class="mm-studio-card mm-form" data-form="review" data-request-id="${escapeHtml(request.id)}">
      <h3>${escapeHtml(request.artistName)}${request.city ? ` <small>· ${escapeHtml(request.city)}</small>` : ""}</h3>
      <p>Demandée par ${escapeHtml(request.submittedBy)} le ${formatDate(request.submittedAt)}.</p>
      <p>Preuve : <a href="${escapeHtml(request.evidenceUrl)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(request.evidenceUrl)}</a></p>
      ${request.links.length ? `<p>Liens du profil : ${request.links.map(link => `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(link)}</a>`).join(" · ")}</p>` : ""}
      ${textarea("Note (visible par l'artiste en cas de refus)", "note", "", 500)}
      <div class="mm-form-actions"><button class="mm-primary" type="submit" name="decision" value="approve">Approuver</button><button class="mm-danger" type="submit" name="decision" value="reject">Refuser</button></div>
    </form>`).join("") : '<div class="mm-studio-card"><p>Aucune demande en attente.</p></div>'}`;
}

function render() {
  const root = studio.root;
  if (!root) return;
  let markup;
  if (studio.loading && !studio.session.user && studio.view === "login") markup = (studio.mode === "gate" ? "" : header("Studio <em>Artiste.</em>")) + '<p class="mm-studio-muted">Chargement…</p>';
  else if (!studio.session.accountsEnabled) {
    root.innerHTML = "";
    return;
  }
  else if (studio.view === "reset") markup = resetView();
  else if (studio.view === "verify") markup = header("Confirmation de <em>l'adresse.</em>") + '<p class="mm-studio-muted">Vérification du lien…</p>';
  else if (!studio.session.user) {
    markup = { register: registerView, forgot: () => emailOnlyView("forgot"), resend: () => emailOnlyView("resend") }[studio.view]?.() || loginView();
  } else if (studio.loading) markup = (studio.mode === "gate" ? "" : header("Studio <em>Artiste.</em>")) + '<p class="mm-studio-muted">Chargement…</p>';
  else {
    markup = {
      artist: () => studio.artist ? artistView() : dashboardView(),
      release: () => studio.release && studio.artist ? releaseView() : dashboardView(),
      distribution: () => studio.distribution && studio.artist ? distributionView() : dashboardView(),
      account: accountView,
      admin: adminView
    }[studio.view]?.() || dashboardView();
  }
  root.innerHTML = `<div class="mm-studio-panel" aria-busy="${studio.busy || studio.loading ? "true" : "false"}">${markup}</div>`;
}

// ---------- actions ----------

function formValues(form) {
  const values = {};
  for (const element of form.elements) {
    if (!element.name || element.type === "submit" || element.type === "file") continue;
    values[element.name] = element.type === "checkbox" ? element.checked : element.value;
  }
  return values;
}

async function withBusy(form, task) {
  if (studio.busy) return;
  studio.busy = true;
  const buttons = form ? [...form.querySelectorAll("button")] : [];
  buttons.forEach(button => { button.disabled = true; });
  try {
    await task();
  } catch (error) {
    if (error.status === 401) {
      await refreshSession();
      studio.view = "login";
    }
    setNotice("error", error.message);
    render();
  } finally {
    studio.busy = false;
    buttons.forEach(button => { button.disabled = false; });
  }
}

async function acceptPendingInvitation() {
  let token = "";
  try { token = sessionStorage.getItem(PENDING_INVITE_KEY) || ""; } catch { /* storage unavailable */ }
  if (!token || !studio.session.user) return false;
  try { sessionStorage.removeItem(PENDING_INVITE_KEY); } catch { /* ignore */ }
  try {
    const result = await api("/api/studio/invitations/accept", { method: "POST", body: { token } });
    setNotice("success", "Invitation acceptée : tu fais maintenant partie de l'équipe.");
    await go("artist", { artistId: result.artistId, keepNotice: true });
  } catch (error) {
    setNotice("error", error.message);
    await go("dashboard", { keepNotice: true });
  }
  return true;
}

async function uploadCover(file) {
  const response = await fetch(`/api/studio/releases/${studio.releaseId}/cover`, {
    method: "PUT", credentials: "same-origin", headers: { "Content-Type": file.type }, body: file
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Envoi de la pochette impossible.");
    error.status = response.status;
    throw error;
  }
  return data;
}

const FORM_HANDLERS = {
  async cover(form) {
    const file = form.elements.file.files[0];
    if (!file) throw new Error("Choisis une image.");
    studio.distribution = await uploadCover(file);
    setNotice("success", "Pochette enregistrée.");
    render();
  },
  async "distribution-info"(form, values) {
    studio.distribution = await api(`/api/studio/releases/${studio.releaseId}/distribution-info`, { method: "PATCH", body: values });
    setNotice("success", "Informations enregistrées.");
    render();
  },
  async credits(form, values) {
    studio.distribution = await api(`/api/studio/tracks/${form.dataset.trackId}/credits`, { method: "PATCH", body: values });
    setNotice("success", "Crédits enregistrés.");
    render();
  },
  async distribute(form, values) {
    const platforms = studio.distribution.platforms.map(platform => platform.id).filter(id => values[`platform-${id}`]);
    studio.distribution = await api(`/api/studio/releases/${studio.releaseId}/distribution`, { method: "POST", body: { platforms, rightsConfirmed: values.rightsConfirmed === true } });
    setNotice("success", "Demande envoyée ! L'équipe MrMusify va vérifier ta sortie et te tiendra informé par e-mail.");
    render();
  },
  async login(form, values) {
    const result = await api("/api/auth/login", { method: "POST", body: { email: values.email, password: values.password } });
    studio.session.user = result.user;
    studio.onSessionChange();
    if (!(await acceptPendingInvitation())) await go("dashboard");
  },
  async register(form, values) {
    const result = await api("/api/auth/register", { method: "POST", body: values });
    studio.view = "login";
    setNotice("success", result.message + " Clique sur le lien reçu pour activer ton compte.");
    render();
  },
  async forgot(form, values) {
    const result = await api("/api/auth/forgot-password", { method: "POST", body: values });
    studio.view = "login";
    setNotice("success", result.message);
    render();
  },
  async resend(form, values) {
    const result = await api("/api/auth/resend-verification", { method: "POST", body: values });
    studio.view = "login";
    setNotice("success", result.message);
    render();
  },
  async reset(form, values) {
    if (values.password !== values.confirm) throw new Error("Les deux mots de passe ne correspondent pas.");
    const result = await api("/api/auth/reset-password", { method: "POST", body: { token: studio.token, password: values.password } });
    studio.token = "";
    studio.view = "login";
    setNotice("success", result.message);
    render();
  },
  async preferences(form) {
    const hidden = await savePreferences(checkedCategories(form));
    studio.session.user = { ...studio.session.user, hiddenCategories: hidden, preferencesSet: true };
    setNotice("success", hidden.length ? "Préférences enregistrées. Le contenu masqué n’apparaîtra plus." : "Préférences enregistrées : tu vois tout le contenu.");
    render();
  },
  async "change-password"(form, values) {
    const result = await api("/api/auth/change-password", { method: "POST", body: values });
    setNotice("success", result.message);
    render();
  },
  async "create-artist"(form, values) {
    const result = await api("/api/studio/artists", { method: "POST", body: values });
    setNotice("success", "Profil créé. Complète-le puis crée ta première sortie.");
    await go("artist", { artistId: result.artist.id, keepNotice: true });
  },
  async "payout-method"(form, values) {
    studio.payoutMethod = await api(`/api/studio/artists/${studio.artistId}/payout-method`, { method: "PUT", body: values });
    setNotice("success", "Moyen de paiement enregistré. Les propriétaires du profil ont été prévenus par e-mail.");
    render();
  },
  async "artist-profile"(form, values) {
    const body = { ...values };
    if (studio.artist.artist.verified && body.displayName === studio.artist.artist.displayName) delete body.displayName;
    studio.artist = await api(`/api/studio/artists/${studio.artistId}`, { method: "PATCH", body });
    setNotice("success", "Profil enregistré.");
    render();
  },
  async "create-release"(form, values) {
    const result = await api(`/api/studio/artists/${studio.artistId}/releases`, { method: "POST", body: values });
    setNotice("success", "Brouillon créé. Ajoute maintenant tes morceaux.");
    await go("release", { releaseId: result.release.id, keepNotice: true });
  },
  async invite(form, values) {
    await api(`/api/studio/artists/${studio.artistId}/invitations`, { method: "POST", body: values });
    setNotice("success", `Invitation envoyée à ${values.email}.`);
    await go("artist", { keepNotice: true });
  },
  async verification(form, values) {
    await api(`/api/studio/artists/${studio.artistId}/verification-requests`, { method: "POST", body: values });
    setNotice("success", "Demande envoyée. L'équipe MrMusify va l'examiner.");
    await go("artist", { keepNotice: true });
  },
  async release(form, values) {
    const body = { ...values };
    studio.release = await api(`/api/studio/releases/${studio.releaseId}`, { method: "PATCH", body });
    setNotice("success", "Informations enregistrées.");
    render();
  },
  async track(form, values) {
    const body = { ...values, trackNumber: Number(values.trackNumber) };
    await api(`/api/studio/tracks/${form.dataset.trackId}`, { method: "PATCH", body });
    setNotice("success", "Morceau enregistré.");
    await go("release", { keepNotice: true });
  },
  async schedule(form, values) {
    const date = new Date(values.publishAt);
    if (Number.isNaN(date.getTime())) throw new Error("Choisis une date et une heure valides.");
    studio.release = await api(`/api/studio/releases/${studio.releaseId}/submit`, { method: "POST", body: { publishAt: date.toISOString() } });
    setNotice("success", `Sortie programmée pour le ${date.toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" })}.`);
    render();
  },
  async upload(form, values) {
    const file = form.elements.file.files[0];
    if (!file) throw new Error("Choisis un fichier audio.");
    if (file.size > 100 * 1024 * 1024) throw new Error("Le fichier dépasse 100 Mo.");
    await new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("POST", `/api/studio/releases/${studio.releaseId}/tracks`);
      request.setRequestHeader("Content-Type", file.type || "audio/mpeg");
      // Metadata travels URI-encoded so titles in Arabic script or with accents
      // fit in HTTP headers; the server decodes and re-validates everything.
      request.setRequestHeader("X-Metadata-Encoding", "uri");
      request.setRequestHeader("X-Track-Title", encodeURIComponent(values.title.trim()));
      if (values.genre) request.setRequestHeader("X-Track-Genre", encodeURIComponent(values.genre.trim()));
      if (values.language) request.setRequestHeader("X-Track-Language", encodeURIComponent(values.language.trim()));
      if (values.isrc) request.setRequestHeader("X-Track-Isrc", encodeURIComponent(values.isrc.trim()));
      request.setRequestHeader("X-Track-Explicit", values.explicit ? "true" : "false");
      request.upload.addEventListener("progress", event => {
        if (!event.lengthComputable) return;
        studio.uploadProgress = Math.round(event.loaded / event.total * 100);
        const bar = studio.root?.querySelector('[data-form="upload"] [role="progressbar"] span');
        if (bar) bar.style.width = `${studio.uploadProgress}%`;
        else render();
      });
      request.addEventListener("load", () => {
        let data = {};
        try { data = JSON.parse(request.responseText); } catch { /* ignore */ }
        if (request.status >= 200 && request.status < 300) resolve(data);
        else { const error = new Error(data.error || "L'envoi a échoué."); error.status = request.status; reject(error); }
      });
      request.addEventListener("error", () => reject(new Error("Connexion interrompue pendant l'envoi.")));
      studio.uploadProgress = 0;
      render();
      request.send(file);
    }).finally(() => { studio.uploadProgress = null; });
    setNotice("success", "Morceau ajouté.");
    await go("release", { keepNotice: true });
  },
  async review(form, values, submitter) {
    const decision = submitter?.value;
    await api(`/api/admin/verification-requests/${form.dataset.requestId}/review`, { method: "POST", body: { decision, note: values.note } });
    setNotice("success", decision === "approve" ? "Profil vérifié." : "Demande refusée.");
    await go("admin", { keepNotice: true });
  }
};

const ACTION_HANDLERS = {
  async "cancel-distribution"() {
    if (!confirm("Annuler la demande de distribution ?")) return;
    studio.distribution = await api(`/api/studio/releases/${studio.releaseId}/distribution/cancel`, { method: "POST", body: {} });
    setNotice("success", "Demande annulée.");
    render();
  },
  async logout() {
    await api("/api/auth/logout", { method: "POST", body: {} });
    studio.session.user = null;
    studio.view = "login";
    setNotice("success", "Tu es déconnecté.");
    studio.onSessionChange();
    render();
  },
  async publish() {
    if (!confirm("Publier cette sortie maintenant ? Elle apparaîtra dans le catalogue public.")) return;
    studio.release = await api(`/api/studio/releases/${studio.releaseId}/submit`, { method: "POST", body: {} });
    setNotice("success", "Sortie publiée ! Elle est maintenant dans le catalogue.");
    studio.onCatalogueChange();
    render();
  },
  async unschedule() {
    studio.release = await api(`/api/studio/releases/${studio.releaseId}/unschedule`, { method: "POST", body: {} });
    setNotice("success", "Programmation annulée : la sortie est de nouveau un brouillon.");
    render();
  },
  async archive() {
    if (!confirm("Archiver cette sortie ? Elle sera retirée du catalogue public.")) return;
    studio.release = await api(`/api/studio/releases/${studio.releaseId}/archive`, { method: "POST", body: {} });
    setNotice("success", "Sortie archivée.");
    studio.onCatalogueChange();
    render();
  },
  async restore() {
    studio.release = await api(`/api/studio/releases/${studio.releaseId}/restore`, { method: "POST", body: {} });
    setNotice("success", "La sortie est de nouveau un brouillon modifiable.");
    render();
  },
  async "delete-release"() {
    if (!confirm("Supprimer définitivement ce brouillon et ses morceaux ?")) return;
    await api(`/api/studio/releases/${studio.releaseId}`, { method: "DELETE" });
    setNotice("success", "Brouillon supprimé.");
    await go("artist", { artistId: studio.artist.artist.id, keepNotice: true });
  },
  async "delete-track"(button) {
    if (!confirm(`Supprimer le morceau « ${button.dataset.name} » ?`)) return;
    await api(`/api/studio/tracks/${button.dataset.trackId}`, { method: "DELETE" });
    setNotice("success", "Morceau supprimé.");
    await go("release", { keepNotice: true });
  },
  async "remove-member"(button) {
    const self = button.dataset.userId === studio.session.user.id;
    if (!confirm(self ? "Quitter l'équipe de ce profil ?" : `Retirer ${button.dataset.name} de l'équipe ?`)) return;
    await api(`/api/studio/artists/${studio.artistId}/members/${button.dataset.userId}`, { method: "DELETE" });
    setNotice("success", self ? "Tu as quitté l'équipe." : "Membre retiré.");
    await (self ? go("dashboard", { keepNotice: true }) : go("artist", { keepNotice: true }));
  },
  async "copy-artist-link"() {
    const url = publicArtistUrl(studio.artist.artist);
    if (navigator.share) {
      try { await navigator.share({ title: studio.artist.artist.displayName, url }); return; } catch (error) { if (error?.name === "AbortError") return; }
    }
    try {
      await navigator.clipboard.writeText(url);
      setNotice("success", "Lien copié. Colle-le où tu veux.");
    } catch {
      prompt("Copie ce lien :", url);
      return;
    }
    render();
  },
  async "delete-payout-method"() {
    if (!confirm("Supprimer ce moyen de paiement ? Tes revenus restent sur ton solde.")) return;
    studio.payoutMethod = await api(`/api/studio/artists/${studio.artistId}/payout-method`, { method: "DELETE" });
    setNotice("success", "Moyen de paiement supprimé.");
    render();
  },
  async "revoke-invite"(button) {
    await api(`/api/studio/artists/${studio.artistId}/invitations/${button.dataset.inviteId}`, { method: "DELETE" });
    setNotice("success", "Invitation annulée.");
    await go("artist", { keepNotice: true });
  }
};

function bindRoot(root) {
  if (root.dataset.bound) return;
  root.dataset.bound = "true";
  root.addEventListener("submit", event => {
    const form = event.target.closest("form[data-form]");
    if (!form) return;
    event.preventDefault();
    const handler = FORM_HANDLERS[form.dataset.form];
    if (handler) withBusy(form, () => handler(form, formValues(form), event.submitter));
  });
  root.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button || !root.contains(button)) return;
    if (button.dataset.go) {
      event.preventDefault();
      go(button.dataset.go, { artistId: button.dataset.artistId, releaseId: button.dataset.releaseId });
    } else if (button.dataset.action && ACTION_HANDLERS[button.dataset.action]) {
      event.preventDefault();
      withBusy(null, () => ACTION_HANDLERS[button.dataset.action](button));
    }
  });
}

const OAUTH_MESSAGES = {
  annulee: "Connexion Google annulée.",
  "non-verifiee": "Ton adresse Google n'est pas vérifiée : utilise une autre méthode de connexion.",
  fermee: "Les inscriptions ne sont pas encore ouvertes.",
  suspendu: "Ce compte est suspendu.",
  erreur: "La connexion avec Google a échoué. Réessaie dans un instant."
};

/**
 * Reads one-time links from emails (?verifier=, ?reinitialiser=, ?invitation=),
 * removes them from the address bar and returns true if the Studio should open.
 */
export function consumeAccountLinks() {
  const params = new URLSearchParams(location.search);
  const oauth = params.get("connexion");
  if (oauth) {
    params.delete("connexion");
    const query = params.toString();
    history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);
    studio.notice = { type: "error", text: OAUTH_MESSAGES[oauth] || OAUTH_MESSAGES.erreur };
  }
  const links = { verifier: "verify", reinitialiser: "reset", invitation: "invitation" };
  for (const [parameter, view] of Object.entries(links)) {
    const token = params.get(parameter);
    if (!token) continue;
    params.delete(parameter);
    const query = params.toString();
    history.replaceState(null, "", location.pathname + (query ? "?" + query : "") + location.hash);
    if (view === "invitation") {
      try { sessionStorage.setItem(PENDING_INVITE_KEY, token); } catch { /* ignore */ }
      studio.view = "login";
    } else {
      studio.view = view;
      studio.token = token;
    }
    return true;
  }
  return false;
}

/** Mounts the Studio in `root` (once); later calls only re-attach the same node. */
export async function mountStudio(root, { onSessionChange, onCatalogueChange, mode } = {}) {
  studio.root = root;
  if (mode) studio.mode = mode;
  if (onSessionChange) studio.onSessionChange = onSessionChange;
  if (onCatalogueChange) studio.onCatalogueChange = onCatalogueChange;
  bindRoot(root);
  render();
  await refreshSession();
  studio.loading = false;
  if (studio.view === "verify" && studio.token) {
    try {
      const result = await api("/api/auth/verify-email", { method: "POST", body: { token: studio.token } });
      setNotice("success", result.message);
    } catch (error) {
      setNotice("error", error.message);
    }
    studio.token = "";
    studio.view = "login";
  }
  if (studio.session.user) {
    if (await acceptPendingInvitation()) return;
    if (studio.view === "login" || studio.view === "verify") {
      await go("dashboard", { keepNotice: true });
      return;
    }
  } else {
    let pendingInvite = false;
    try { pendingInvite = Boolean(sessionStorage.getItem(PENDING_INVITE_KEY)); } catch { /* ignore */ }
    if (pendingInvite && studio.view === "login" && !studio.notice) {
      setNotice("success", "Connecte-toi (ou crée ton compte) avec l'adresse invitée pour rejoindre l'équipe de l'artiste.");
    }
  }
  render();
}
