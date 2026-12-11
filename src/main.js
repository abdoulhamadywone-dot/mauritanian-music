import "./style.css";
import { mountStudio, consumeAccountLinks, studioAccountsEnabled, studioSession } from "./studio.js";
import { mountAdmin, refreshAdmin } from "./admin.js";
import { PREFERENCES_EVENT, filterByPreferences, preferencesFields, checkedCategories, savePreferences } from "./preferences.js";
import { loadMonetisationConfig, createListenTracker, nextAudioAd, fetchBanner, reportAdImpression, reportAdClick } from "./monetisation.js";

const state = {
  // Who is signed in (from /api/auth/session at boot). Admin entry points are
  // only drawn for platform admins; the API checks access again on its side.
  viewer: null,
  query: "",
  genre: "Tous",
  language: "Toutes",
  sortBy: "recent",
  page: "accueil",
  artistName: "",
  albumName: "",
  studioArtistName: "",
  selectedPlaylistId: "",
  // The whole catalogue, and the part the member wants to see (tracks):
  // every page, search, artist list and the autoplay queue use `tracks`.
  allTracks: [],
  tracks: [],
  catalogueError: false,
  currentTrack: null,
  queue: [],
  favorites: readStore("mm_favorites", []),
  playlists: readStore("mm_playlists", []),
  recentlyPlayed: readStore("mm_recently_played", []),
  followedArtists: readStore("mm_followed_artists", []),
  shuffle: readStore("mm_shuffle", false),
  repeatCurrent: readStore("mm_repeat_current", false),
  ad: null,
  banner: null,
  bannerPage: ""
};

const app = document.querySelector("#app");
const audio = new Audio();
audio.preload = "none";
const listenTracker = createListenTracker(audio, { isPaused: () => Boolean(state.ad) });
let isPlaying = false;
const storedVolume = Number(readStore("mm_volume", 0.8));
audio.volume = Number.isFinite(storedVolume) ? Math.min(1, Math.max(0, storedVolume)) : 0.8;

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return minutes + ":" + String(remainder).padStart(2, "0");
}

function readStore(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) || "null") ?? fallback; }
  catch { return fallback; }
}
function saveStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}
function trackId(track) { return track.key || track.id || track.title; }
function isFavorite(track) { return state.favorites.includes(trackId(track)); }
function visibleTracks() {
  return state.tracks.filter(track => {
    const text = `${track.title} ${track.artist} ${track.album || ""} ${track.genre} ${track.language || ""} ${track.artistCity || ""} ${track.artistBio || ""}`.toLocaleLowerCase();
    return text.includes(state.query.toLowerCase()) &&
      (state.genre === "Tous" || track.genre === state.genre) &&
      (state.language === "Toutes" || (track.language || "") === state.language);
  });
}
function coverMarkup(track, index, compact = false) {
  const colors = ["sand", "orange", "green", "blue"];
  if (track.coverUrl && track.coverUrl.startsWith("/api/covers/")) {
    return `<div class="mm-cover mm-cover-image"><img src="${escapeHtml(track.coverUrl)}" alt="" loading="lazy" decoding="async"></div>`;
  }
  return `<div class="mm-cover mm-cover-${colors[index % colors.length]}">
    <span class="mm-cover-symbol">♪</span>
    <span class="mm-cover-index">${String(index + 1).padStart(2, "0")}</span>
  </div>`;
}
function trackCard(track, index) {
  const id = escapeHtml(trackId(track));
  const isCurrent = state.currentTrack && String(trackId(state.currentTrack)) === String(trackId(track));
  const playLabel = isCurrent && isPlaying ? "En lecture" : isCurrent ? "Reprendre" : "Lire";
  return `<article class="mm-track-card ${isCurrent ? "is-current" : ""}">
    <button class="mm-artwork-button" data-play="${id}" aria-label="${playLabel} ${escapeHtml(track.title)}" aria-current="${isCurrent ? "true" : "false"}">
      ${coverMarkup(track, index)}
      <span class="mm-play-overlay">${isCurrent && isPlaying ? "Ⅱ" : "▶"}</span>
    </button>
    <div class="mm-track-details">
      <button class="mm-track-title" data-play="${id}">${escapeHtml(track.title)}</button>
      <p>${escapeHtml(track.artist || "Artiste mauritanien")}</p>
      <button class="mm-share-track" data-share-track="${id}">Partager ↗</button>
      <div class="mm-track-meta"><span>${escapeHtml(track.genre || "Non classé")}${track.language ? ` · ${escapeHtml(track.language)}` : ""}</span>
      <button class="mm-favorite ${isFavorite(track) ? "active" : ""}" data-favorite="${id}" aria-label="${isFavorite(track) ? "Retirer des favoris" : "Ajouter aux favoris"}" aria-pressed="${isFavorite(track) ? "true" : "false"}">${isFavorite(track) ? "♥" : "♡"}</button></div>
    </div>
  </article>`;
}
function greeting() {
  const hour = new Date().getHours();
  return hour < 5 || hour >= 18 ? "Bonsoir" : hour < 12 ? "Bonjour" : "Bon après-midi";
}
function canSeeAdmin() {
  const viewer = state.viewer;
  // Without member accounts (local setups), the admin page keeps its own
  // upload-token lock; with accounts, only platform admins see it.
  if (!viewer?.accountsEnabled) return true;
  return Boolean(viewer.user?.isPlatformAdmin || viewer.user?.isTreasurer);
}
// A treasurer who is not a platform admin only gets the payments page.
function treasurerOnly() {
  const user = state.viewer?.accountsEnabled ? state.viewer.user : null;
  return Boolean(user?.isTreasurer && !user.isPlatformAdmin);
}
function setPage(page) {
  if (page === "admin" && !canSeeAdmin()) page = "accueil";
  state.page = page;
  state.query = "";
  state.genre = "Tous";
  state.language = "Toutes";
  renderHome();
}
function renderNav() {
  return `<aside class="mm-sidebar">
    <div class="mm-side-panel mm-side-top">
    <a class="mm-logo" href="#" data-page="accueil"><span class="mm-logo-mark">M</span><span>MR<br><b>MUSIFY</b></span></a>
    <nav class="mm-primary-nav" aria-label="Navigation principale">
      <button class="${state.page === "accueil" ? "active" : ""}" aria-current="${state.page === "accueil" ? "page" : "false"}" data-page="accueil"><span>⌂</span> Accueil</button>
      <button class="${state.page === "explorer" ? "active" : ""}" aria-current="${state.page === "explorer" ? "page" : "false"}" data-page="explorer"><span>⌕</span> Explorer</button>
      <button class="${state.page === "bibliotheque" ? "active" : ""}" aria-current="${state.page === "bibliotheque" ? "page" : "false"}" data-page="bibliotheque"><span>▤</span> Ma bibliothèque</button>
      <button class="${state.page === "artistes" || state.page === "artiste" ? "active" : ""}" aria-current="${state.page === "artistes" || state.page === "artiste" ? "page" : "false"}" data-page="artistes"><span>♫</span> Artistes</button>
    </nav>
    </div>
    <div class="mm-side-panel mm-library">
      <div class="mm-library-head"><span class="mm-sidebar-label"><span aria-hidden="true">▥</span> Votre bibliothèque</span><button class="mm-library-add" data-create-playlist aria-label="Créer une playlist" title="Créer une playlist">＋</button></div>
      <div class="mm-library-list">
        <button class="mm-side-action mm-library-item ${state.page === "bibliotheque" ? "active" : ""}" data-page="bibliotheque"><span class="mm-lib-icon mm-lib-favorites" aria-hidden="true">♥</span><span class="mm-lib-text"><strong>Titres favoris</strong><small>Playlist · ${state.favorites.length} titre${state.favorites.length > 1 ? "s" : ""}</small></span></button>
        <button class="mm-side-action mm-library-item ${state.page === "artistes-suivis" ? "active" : ""}" data-page="artistes-suivis"><span class="mm-lib-icon mm-lib-artists" aria-hidden="true">♫</span><span class="mm-lib-text"><strong>Artistes suivis</strong><small>${state.followedArtists.length} artiste${state.followedArtists.length > 1 ? "s" : ""}</small></span></button>
        ${state.playlists.map((playlist, index) => `<button class="mm-side-action mm-library-item mm-playlist-link ${state.page === "playlist" && state.selectedPlaylistId === playlist.id ? "active" : ""}" data-playlist="${escapeHtml(playlist.id)}"><span class="mm-lib-icon mm-lib-tone-${index % 4}" aria-hidden="true">▤</span><span class="mm-lib-text"><strong>${escapeHtml(playlist.name)}</strong><small>Playlist · ${(playlist.trackIds || []).length} titre${(playlist.trackIds || []).length > 1 ? "s" : ""}</small></span></button>`).join("")}
        ${state.playlists.length ? "" : `<div class="mm-library-hint"><strong>Crée ta première playlist</strong><p>C’est simple, on va t’aider.</p><button data-create-playlist>Créer une playlist</button></div>`}
      </div>
      <div class="mm-sidebar-bottom">
        <button class="mm-studio-link" data-page="studio">Studio Artiste ↗</button>
        ${canSeeAdmin() ? `<button class="mm-studio-link mm-admin-link ${state.page === "admin" ? "active" : ""}" data-page="admin">${treasurerOnly() ? "Paiements" : "Administration"}</button>` : ""}
        <small>La musique de Mauritanie, partout.</small>
      </div>
    </div>
  </aside>`;
}
function safeSocialUrl(value = "") {
  try { const url = new URL(String(value).trim()); return url.protocol === "https:" ? url.href : ""; }
  catch { return ""; }
}
function renderArtistProfile() {
  const tracks = state.tracks.filter(track => (track.artist || "Artiste mauritanien").trim() === state.artistName);
  const profile = tracks.find(track => track.artistBio || track.artistCity || track.artistInstagram || track.artistYoutube) || {};
  const genres = [...new Set(tracks.map(track => track.genre).filter(Boolean))].slice(0, 4);
  const languages = [...new Set(tracks.map(track => track.language).filter(Boolean))].slice(0, 4);
  const instagram = safeSocialUrl(profile.artistInstagram);
  const youtube = safeSocialUrl(profile.artistYoutube);
  const albums = [...new Set(tracks.map(track => (track.album || "").trim()).filter(Boolean))];
  const albumSection = albums.length ? '<section class="mm-artist-albums"><h3>Albums & EP</h3><div class="mm-album-grid">' + albums.map(name => {
    const albumTracks = tracks.filter(track => (track.album || "").trim() === name);
    return '<button type="button" class="mm-album-card" data-album="' + escapeHtml(name) + '"><span class="mm-album-cover">♫</span><div><strong>' + escapeHtml(name) + '</strong><small>' + albumTracks.length + ' morceau(x)</small></div><span class="mm-album-open">Ouvrir →</span></button>';
  }).join("") + '</div></section>' : "";
  return '<section class="mm-artist-profile"><div class="mm-artist-profile-avatar">' + escapeHtml(state.artistName.slice(0,1).toUpperCase()) + '</div><div class="mm-artist-profile-copy"><p class="mm-kicker">PROFIL ARTISTE · MAURITANIE</p><h1>' + escapeHtml(state.artistName) + '</h1><p class="mm-artist-location">' + (profile.artistCity ? "⌖ " + escapeHtml(profile.artistCity) : "Scène musicale mauritanienne") + " · " + tracks.length + ' morceau(x)</p>' +
    (profile.artistBio ? '<p class="mm-artist-bio">' + escapeHtml(profile.artistBio) + '</p>' : '<p class="mm-artist-bio mm-profile-pending">Biographie à compléter depuis l’espace de publication.</p>') +
    '<div class="mm-artist-tags">' + genres.concat(languages).map(item => '<span>' + escapeHtml(item) + '</span>').join("") + '</div><div class="mm-artist-links">' +
    (instagram ? '<a href="' + escapeHtml(instagram) + '" target="_blank" rel="noopener noreferrer">Instagram ↗</a>' : "") +
    (youtube ? '<a href="' + escapeHtml(youtube) + '" target="_blank" rel="noopener noreferrer">YouTube ↗</a>' : "") + '</div></div></section>' + albumSection;
}
const BANNER_PAGES = new Set(["accueil", "explorer", "artistes", "bibliotheque"]);
function bannerMarkup(ad) {
  if (!ad) return "";
  const link = safeSocialUrl(ad.linkUrl);
  const image = `<img src="${escapeHtml(ad.mediaUrl)}" alt="${escapeHtml(`${ad.advertiser} — ${ad.title}`)}" loading="lazy" />`;
  return `<aside class="mm-ad-banner" aria-label="Publicité"><span class="mm-ad-label">Publicité · ${escapeHtml(ad.advertiser)}</span>${link
    ? `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer sponsored" data-ad-click="banner">${image}</a>`
    : image}</aside>`;
}
/** Loads one banner per page visit (not per re-render), then fills its slot in place. */
function ensureBanner() {
  if (!BANNER_PAGES.has(state.page) || state.bannerPage === state.page) return;
  const page = state.page;
  state.bannerPage = page;
  state.banner = null;
  fetchBanner(state.currentTrack ? trackId(state.currentTrack) : "").then(ad => {
    if (state.bannerPage !== page) return;
    state.banner = ad;
    const slot = document.querySelector("#mm-ad-banner-slot");
    if (slot) slot.innerHTML = bannerMarkup(ad);
  });
}
function renderHome() {
  // Keep #admin in the address bar only while the admin page is open.
  if (state.page === "admin" && location.hash !== "#admin") history.replaceState(null, "", "#admin");
  else if (state.page !== "admin" && location.hash === "#admin") history.replaceState(null, "", location.pathname + location.search);
  const all = state.tracks;
  let tracks = visibleTracks();
  let title = "Toute la musique";
  let intro = "Explore les sons et les voix de Mauritanie.";
  const artistNames = [...new Set(all.map(t => (t.artist || "Artiste mauritanien").trim()).filter(Boolean))].sort((a,b) => a.localeCompare(b));
  if (!state.studioArtistName || !artistNames.includes(state.studioArtistName)) state.studioArtistName = artistNames[0] || "";
  const studioTracks = all.filter(track => (track.artist || "Artiste mauritanien").trim() === state.studioArtistName);
  const studioAlbums = [...new Set(studioTracks.map(track => (track.album || "").trim()).filter(Boolean))];
  const studioLanguages = [...new Set(studioTracks.map(track => (track.language || "").trim()).filter(Boolean))];
  const studioProfile = {
    artistBio: studioTracks.find(track => track.artistBio)?.artistBio || "",
    artistCity: studioTracks.find(track => track.artistCity)?.artistCity || "",
    artistInstagram: studioTracks.find(track => track.artistInstagram)?.artistInstagram || "",
    artistYoutube: studioTracks.find(track => track.artistYoutube)?.artistYoutube || ""
  };
  const studioProfileFields = [studioProfile.artistBio, studioProfile.artistCity, studioProfile.artistInstagram, studioProfile.artistYoutube].filter(Boolean).length;
  const studioProfilePercent = Math.round(studioProfileFields / 4 * 100);
  if (state.page === "studio") {
    tracks = studioTracks;
    title = state.studioArtistName || "Studio Artiste";
    intro = "Les morceaux déjà publiés dans le catalogue de cet artiste.";
  } else if (state.page === "playlist") {
    const playlist = state.playlists.find(item => item.id === state.selectedPlaylistId);
    const visibleIds = new Set(tracks.map(trackId).map(String));
    tracks = playlist ? (playlist.trackIds || [])
      .map(id => all.find(track => String(trackId(track)) === String(id)))
      .filter(track => track && visibleIds.has(String(trackId(track)))) : [];
    title = playlist?.name || "Ma playlist";
    intro = `${tracks.length} morceau${tracks.length > 1 ? "x" : ""} dans cette playlist, enregistrée sur cet appareil.`;
  } else if (state.page === "artiste") {
    tracks = tracks.filter(track => (track.artist || "Artiste mauritanien") === state.artistName);
    title = state.artistName;
    intro = "Morceaux disponibles dans le catalogue de cet artiste.";
  } else if (state.page === "album") {
    tracks = tracks.filter(track => (track.artist || "Artiste mauritanien").trim() === state.artistName && (track.album || "").trim() === state.albumName);
    title = state.albumName;
    intro = `Sortie de ${state.artistName} · ${tracks.length} morceau${tracks.length > 1 ? "x" : ""}.`;
  } else if (state.page === "artistes-suivis") {
    tracks = tracks.filter(track => state.followedArtists.includes((track.artist || "Artiste mauritanien").trim()));
    title = "Mes artistes suivis";
    intro = "Retrouve ici les morceaux des artistes que tu suis sur cet appareil.";
  } else if (state.page === "bibliotheque") {
    tracks = tracks.filter(isFavorite);
    title = "Ma bibliothèque";
    intro = "Tes titres favoris, enregistrés sur cet appareil.";
  } else if (state.page === "explorer") {
    title = "Explorer";
    intro = "Recherche et découvre les morceaux disponibles.";
  } else if (state.query) {
    title = "Résultats de recherche";
    intro = `Résultats pour « ${escapeHtml(state.query)} ».`;
  }
  // A playlist has a user-defined order: never apply the catalogue sort to it.
  if (state.page !== "playlist") {
    tracks = [...tracks].sort((a, b) => {
      if (state.sortBy === "title") return String(a.title || "").localeCompare(String(b.title || ""), "fr", { sensitivity: "base" });
      if (state.sortBy === "artist") return String(a.artist || "").localeCompare(String(b.artist || ""), "fr", { sensitivity: "base" });
      const dateA = Date.parse(a.uploaded || a.createdAt || "") || 0;
      const dateB = Date.parse(b.uploaded || b.createdAt || "") || 0;
      return dateB - dateA;
    });
  }
  const genres = ["Tous", ...new Set(all.map(t => t.genre).filter(Boolean))];
  const languages = ["Toutes", ...new Set(all.map(t => t.language).filter(Boolean))];
  const artistGroups = artistNames.map(name => ({ name, count: all.filter(t => (t.artist || "Artiste mauritanien").trim() === name).length }));
  const studioPanel = `<section class="mm-studio-panel">
    <div class="mm-studio-heading"><div><p class="mm-kicker">ESPACE CRÉATEUR · MAURITANIE</p><h1>Studio <em>Artiste.</em></h1><p>Un aperçu de ton catalogue et de ta présence sur MrMusify.</p></div><span class="mm-studio-mark">♫</span></div>
    <div class="mm-studio-account-note"><span>◉</span><div><strong>Mode aperçu — consultation uniquement</strong><p>La connexion artiste et les outils de modification seront activés après la mise en place des comptes sécurisés.</p></div></div>
    <label class="mm-studio-select-label">Artiste du catalogue<select id="mm-studio-artist" ${artistNames.length ? "" : "disabled"}>${artistNames.map(name => `<option value="${escapeHtml(name)}" ${name === state.studioArtistName ? "selected" : ""}>${escapeHtml(name)}</option>`).join("")}</select></label>
    ${state.studioArtistName ? `<div class="mm-studio-stats">
      <article><span>Morceaux publiés</span><strong>${studioTracks.length}</strong></article>
      <article><span>Albums / EP</span><strong>${studioAlbums.length}</strong></article>
      <article><span>Langues représentées</span><strong>${studioLanguages.length}</strong></article>
    </div>
    <div class="mm-studio-columns">
      <section class="mm-studio-card"><div class="mm-studio-card-head"><h3>Profil artiste</h3><strong>${studioProfilePercent}%</strong></div><div class="mm-studio-progress"><span style="width:${studioProfilePercent}%"></span></div><p>${studioProfileFields}/4 informations de profil renseignées.</p><ul>
        <li class="${studioProfile.artistBio ? "done" : ""}">Biographie ${studioProfile.artistBio ? "✓" : "· à compléter"}</li>
        <li class="${studioProfile.artistCity ? "done" : ""}">Ville ${studioProfile.artistCity ? "✓" : "· à compléter"}</li>
        <li class="${studioProfile.artistInstagram ? "done" : ""}">Instagram ${studioProfile.artistInstagram ? "✓" : "· à compléter"}</li>
        <li class="${studioProfile.artistYoutube ? "done" : ""}">YouTube ${studioProfile.artistYoutube ? "✓" : "· à compléter"}</li>
      </ul><button data-open-studio-profile ${studioProfileFields ? "" : "disabled"}>Voir le profil public ↗</button></section>
      <section class="mm-studio-card"><div class="mm-studio-card-head"><h3>Mes sorties</h3><span>${studioAlbums.length} album(s)</span></div>${studioAlbums.length ? `<ul class="mm-studio-release-list">${studioAlbums.map(album => `<li><span class="mm-studio-release-icon">♫</span><span><strong>${escapeHtml(album)}</strong><small>${studioTracks.filter(track => (track.album || "").trim() === album).length} morceau(x) · Disponible</small></span></li>`).join("")}</ul>` : '<p>Aucun album ou EP identifié dans les publications existantes.</p>'}<p class="mm-studio-muted">Les brouillons et programmations seront disponibles après activation des comptes artistes.</p></section>
    </div>` : '<div class="mm-empty"><h3>Aucun artiste publié pour le moment.</h3><p>Les profils apparaîtront ici après la publication des premiers morceaux.</p></div>'}
  </section>`;
  const featured = all.slice(0, 4);
  const listeningSignals = [...state.favorites, ...state.recentlyPlayed]
    .map(id => all.find(track => String(trackId(track)) === String(id)))
    .filter(Boolean);
  const preferredGenres = new Set(listeningSignals.map(track => track.genre).filter(Boolean));
  const preferredLanguages = new Set(listeningSignals.map(track => track.language).filter(Boolean));
  const recommendationPool = all.filter(track => !state.recentlyPlayed.includes(trackId(track)));
  const recommendedTracks = recommendationPool.map(track => {
    const artist = (track.artist || "Artiste mauritanien").trim();
    let score = 0;
    if (state.followedArtists.includes(artist)) score += 5;
    if (isFavorite(track)) score -= 3;
    if (track.genre && preferredGenres.has(track.genre)) score += 3;
    if (track.language && preferredLanguages.has(track.language)) score += 2;
    if (listeningSignals.some(item => (item.artist || "").trim() === artist)) score += 1;
    return { track, score };
  }).sort((a, b) => b.score - a.score || String(a.track.title).localeCompare(String(b.track.title)))
    .slice(0, 4).map(item => item.track);
  const recentTracks = state.recentlyPlayed.map(id => all.find(track => String(trackId(track)) === String(id))).filter(Boolean).slice(0, 4);
  let emptyMessage = "Aucun morceau ne correspond à cette recherche pour le moment.";
  let emptyAction = "";
  if (state.page === "bibliotheque") {
    emptyMessage = "Tes titres favoris apparaîtront ici.";
    emptyAction = '<button type="button" data-page="explorer">Explorer le catalogue</button>';
  } else if (state.page === "playlist") {
    emptyMessage = "Cette playlist est vide. Ajoute des morceaux depuis le catalogue.";
    emptyAction = '<button type="button" data-page="explorer">Découvrir des morceaux</button>';
  } else if (state.page === "artistes-suivis") {
    emptyMessage = "Tu ne suis pas encore d’artiste. Découvre la scène musicale mauritanienne.";
    emptyAction = '<button type="button" data-page="artistes">Découvrir les artistes</button>';
  } else if (state.page === "studio") {
    emptyMessage = "Aucun morceau publié pour cet artiste pour le moment.";
  } else if (state.page === "artiste") {
    emptyMessage = "Aucun morceau disponible pour cet artiste pour le moment.";
  } else if (state.page === "album") {
    emptyMessage = "Aucun morceau disponible dans cet album pour le moment.";
  } else if (state.query || state.genre !== "Tous" || state.language !== "Toutes") {
    emptyMessage = "Aucun résultat. Essaie d’autres mots ou réinitialise les filtres.";
    emptyAction = '<button type="button" data-clear-filters>Effacer les filtres</button>';
  }
  const emptyCatalogueMarkup = `<div class="mm-empty mm-empty-small"><p>${emptyMessage}</p>${emptyAction}</div>`;
  const preservedStudio = document.querySelector("#mm-studio-root");
  const preservedAdmin = document.querySelector("#mm-admin-root");
  app.innerHTML = `<div class="mm-app">
    ${renderNav()}
    <main class="mm-main mm-page-${escapeHtml(state.page)}">
      <header class="mm-topbar">
        <div class="mm-history"><button aria-label="Retour" data-history="back">‹</button><button aria-label="Avancer" data-history="forward">›</button></div>
        <label class="mm-search"><span>⌕</span><input id="mm-search-input" type="search" placeholder="Que veux-tu écouter ?" value="${escapeHtml(state.query)}"></label>
        <button class="mm-admin-pill" data-page="studio">Studio Artiste ↗</button>
        ${canSeeAdmin() ? `<button class="mm-admin-mobile ${state.page === "admin" ? "active" : ""}" data-page="admin" aria-label="${treasurerOnly() ? "Paiements" : "Administration"}">${treasurerOnly() ? "Paiements" : "Admin"}</button>` : ""}
      </header>
      ${state.catalogueError ? `<div class="mm-catalogue-error" role="alert"><div><strong>Connexion au catalogue impossible.</strong><p>Vérifie ta connexion Internet puis réessaie.</p></div><button type="button" data-retry-catalogue>Réessayer</button></div>` : ""}
      ${BANNER_PAGES.has(state.page) ? `<div id="mm-ad-banner-slot">${state.bannerPage === state.page ? bannerMarkup(state.banner) : ""}</div>` : ""}
      ${state.page === "studio" ? '<section id="mm-studio-root" class="mm-studio-root"></section>' : ""}
      ${state.page === "admin" ? '<section id="mm-admin-root" class="mm-admin-root"></section>' : ""}
      ${state.page === "studio" && studioAccountsEnabled() === false ? studioPanel : ""}
      ${state.page === "accueil" && !state.query ? `<section class="mm-greeting">
        <div class="mm-chip-row"><button class="selected" data-page="accueil">Tout</button><button data-page="explorer">Musique</button><button data-page="artistes">Artistes</button><button data-page="bibliotheque">Favoris</button></div>
        <h2 class="mm-greeting-title">${greeting()}</h2>
        <div class="mm-quick-grid">
          <button class="mm-quick-item" data-page="bibliotheque"><span class="mm-lib-icon mm-lib-favorites" aria-hidden="true">♥</span><strong>Titres favoris</strong></button>
          <button class="mm-quick-item" data-page="explorer"><span class="mm-lib-icon mm-lib-tone-0" aria-hidden="true">⌕</span><strong>Tout le catalogue</strong></button>
          <button class="mm-quick-item" data-page="artistes"><span class="mm-lib-icon mm-lib-tone-1" aria-hidden="true">♫</span><strong>Les artistes</strong></button>
          <button class="mm-quick-item" data-page="artistes-suivis"><span class="mm-lib-icon mm-lib-artists" aria-hidden="true">✓</span><strong>Artistes suivis</strong></button>
          ${state.playlists.slice(0, 4).map((playlist, index) => `<button class="mm-quick-item" data-playlist="${escapeHtml(playlist.id)}"><span class="mm-lib-icon mm-lib-tone-${(index + 2) % 4}" aria-hidden="true">▤</span><strong>${escapeHtml(playlist.name)}</strong></button>`).join("")}
        </div>
      </section>` : ""}
      ${state.page === "accueil" && !state.query ? `<section class="mm-welcome">
        <div><p class="mm-kicker">BIENVENUE SUR MRMUSIFY</p>
          <h1>La bande-son<br>de <em>notre pays.</em></h1>
          <p>Les artistes, les langues et les rythmes de Mauritanie réunis au même endroit.</p>
          <button class="mm-gold-button" data-page="explorer">Découvrir la musique <span>→</span></button>
        </div>
        <div class="mm-welcome-art"><div class="mm-welcome-sun"></div><div class="mm-welcome-dune"></div><span>♪</span><small>MAURITANIE · AFRIQUE</small></div>
      </section>` : ""}
      ${state.page === "accueil" && !state.query ? `<section class="mm-section mm-featured-section">
        <div class="mm-section-head"><div><p class="mm-kicker">À ÉCOUTER</p><h2>Dans la sélection</h2></div><button data-page="explorer" class="mm-text-link">Tout explorer →</button></div>
        ${featured.length ? `<div class="mm-featured-grid">${featured.map(trackCard).join("")}</div>` : `<div class="mm-empty"><span>♫</span><h3>La scène mauritanienne arrive ici.</h3><p>Les morceaux publiés apparaîtront automatiquement dans cette sélection.</p>${canSeeAdmin() && !treasurerOnly() ? '<a href="#admin">Ajouter un premier morceau ↗</a>' : ""}</div>`}
      </section>` : ""}
      ${state.page === "accueil" && recentTracks.length ? `<section class="mm-section mm-recent-section">
        <div class="mm-section-head"><div><p class="mm-kicker">REPRENDRE L'ÉCOUTE</p><h2>Écoutés récemment</h2></div></div>
        <div class="mm-featured-grid">${recentTracks.map(trackCard).join("")}</div>
      </section>` : ""}
      ${state.page === "accueil" && recommendedTracks.length ? `<section class="mm-section mm-recommendation-section">
        <div class="mm-section-head"><div><p class="mm-kicker">SÉLECTION PERSONNELLE</p><h2>Pour toi</h2><p class="mm-section-intro">Des morceaux choisis à partir de tes favoris, de tes écoutes et des artistes que tu suis.</p></div></div>
        <div class="mm-featured-grid">${recommendedTracks.map(trackCard).join("")}</div>
      </section>` : ""}
      ${state.page === "artistes" ? `<section class="mm-section mm-artists-section">
        <div class="mm-section-head"><div><p class="mm-kicker">LA SCÈNE LOCALE</p><h2>Les artistes</h2><p class="mm-section-intro">Découvre les artistes représentés par les morceaux déjà publiés sur la plateforme.</p></div><button class="mm-follow-artist" data-page="artistes-suivis">♫ Mes artistes suivis (${state.followedArtists.length})</button></div>
        ${artistGroups.length ? `<div class="mm-artists-grid">${artistGroups.map((artist, index) => `<button class="mm-artist-card" data-artist="${escapeHtml(artist.name)}"><span class="mm-artist-avatar mm-artist-avatar-${index % 4}">${escapeHtml(artist.name.slice(0,1).toUpperCase())}</span><strong>${escapeHtml(artist.name)}</strong><small>${artist.count} morceau${artist.count > 1 ? "x" : ""}</small><span class="mm-artist-open">Voir le profil →</span></button>`).join("")}</div>` : `<div class="mm-empty"><h3>Les artistes apparaîtront ici.</h3><p>Publie les premiers morceaux pour créer automatiquement le répertoire des artistes.</p></div>`}
      </section>` : ""}
      ${state.page === "artiste" ? renderArtistProfile() : ""}
      ${state.page === "album" ? `<section class="mm-album-detail-head"><button data-page="artiste">← Retour au profil de ${escapeHtml(state.artistName)}</button><p class="mm-kicker">ALBUM / EP · ${escapeHtml(state.artistName)}</p><h1>${escapeHtml(state.albumName)}</h1></section>` : ""}
      ${state.page === "admin" || (state.page === "studio" && studioAccountsEnabled() !== false) ? "" : `<section class="mm-section mm-catalogue">${state.page === "studio" ? '<p class="mm-kicker">CATALOGUE DE L’ARTISTE</p>' : ""}
        <div class="mm-section-head"><div><p class="mm-kicker">${state.page === "bibliotheque" ? "PERSONNEL" : "LE CATALOGUE"}</p><h2>${title}</h2><p class="mm-section-intro">${intro}</p></div>${state.page === "playlist" ? `<div class="mm-playlist-actions"><button data-rename-playlist>Renommer</button><button data-delete-playlist>Supprimer</button></div>` : state.page === "artiste" ? `<button class="mm-follow-artist ${state.followedArtists.includes(state.artistName) ? "following" : ""}" data-follow-artist aria-pressed="${state.followedArtists.includes(state.artistName) ? "true" : "false"}">${state.followedArtists.includes(state.artistName) ? "✓ Suivi" : "+ Suivre l’artiste"}</button>` : ""}</div>
        <div class="mm-filter-row">
          <div class="mm-filter-groups">
            <div class="mm-genre-chips">${genres.map(g => `<button type="button" class="${state.genre === g ? "selected" : ""}" data-genre="${escapeHtml(g)}" aria-pressed="${state.genre === g ? "true" : "false"}">${escapeHtml(g)}</button>`).join("")}</div>
            <div class="mm-genre-chips mm-language-chips">${languages.map(language => `<button type="button" class="${state.language === language ? "selected" : ""}" data-language="${escapeHtml(language)}" aria-pressed="${state.language === language ? "true" : "false"}">${escapeHtml(language)}</button>`).join("")}</div>
          </div>
          <div class="mm-catalogue-tools">${state.page === "playlist" ? '<span class="mm-custom-order-label">Ordre personnalisé</span>' : '<label for="mm-sort-tracks">Trier par</label><select id="mm-sort-tracks"><option value="recent" ' + (state.sortBy === "recent" ? "selected" : "") + '>Plus récents</option><option value="title" ' + (state.sortBy === "title" ? "selected" : "") + '>Titre A–Z</option><option value="artist" ' + (state.sortBy === "artist" ? "selected" : "") + '>Artiste A–Z</option></select>'}<span class="mm-result-count">${tracks.length} morceau${tracks.length > 1 ? "x" : ""}</span>${state.query || state.genre !== "Tous" || state.language !== "Toutes" ? '<button type="button" class="mm-clear-filters" data-clear-filters>Effacer les filtres ×</button>' : ""}</div>
        </div>
        ${tracks.length ? `<div class="mm-track-list"><div class="mm-list-heading"><span>#</span><span>TITRE</span><span>GENRE / LANGUE</span><span>FAVORI</span><span>PLAYLIST</span></div>${tracks.map((track, index) => `<div class="mm-list-row">
          <button class="mm-list-play ${state.currentTrack && String(trackId(state.currentTrack)) === String(trackId(track)) ? "is-current" : ""}" data-play="${escapeHtml(trackId(track))}" aria-label="${state.currentTrack && String(trackId(state.currentTrack)) === String(trackId(track)) && isPlaying ? "En lecture" : "Lire"} ${escapeHtml(track.title)}" aria-current="${state.currentTrack && String(trackId(state.currentTrack)) === String(trackId(track)) ? "true" : "false"}">${state.currentTrack && String(trackId(state.currentTrack)) === String(trackId(track)) && isPlaying ? "Ⅱ" : "▶"}</button>
          <div class="mm-list-name"><strong>${escapeHtml(track.title)}</strong><small>${escapeHtml(track.artist || "Artiste mauritanien")}</small><button class="mm-share-track" data-share-track="${escapeHtml(trackId(track))}">Partager ↗</button></div>
          <span class="mm-list-genre">${escapeHtml(track.genre || "Non classé")}${track.language ? ` · ${escapeHtml(track.language)}` : ""}</span>
          <button class="mm-favorite ${isFavorite(track) ? "active" : ""}" data-favorite="${escapeHtml(trackId(track))}" aria-label="${isFavorite(track) ? "Retirer des favoris" : "Ajouter aux favoris"}" aria-pressed="${isFavorite(track) ? "true" : "false"}">${isFavorite(track) ? "♥" : "♡"}</button>
          ${state.page === "playlist" ? `<button class="mm-add-playlist mm-remove-playlist" data-remove-playlist="${escapeHtml(trackId(track))}" aria-label="Retirer de cette playlist">−</button>` : `<button class="mm-add-playlist" data-add-playlist="${escapeHtml(trackId(track))}" aria-label="Ajouter à une playlist">＋</button>`}
        </div>`).join("")}</div>` : emptyCatalogueMarkup}
      </section>`}
      <footer class="mm-footer"><span>MRMUSIFY</span><span>Une scène. Plusieurs langues. Une identité musicale.</span><span>© 2026</span></footer>
    </main>
    ${renderPlayer()}
  </div>`;
  const studioSlot = document.querySelector("#mm-studio-root");
  if (studioSlot && preservedStudio) studioSlot.replaceWith(preservedStudio);
  else if (studioSlot) mountStudio(studioSlot, {
    onSessionChange: () => { handleSignedOut(); if (state.page === "studio") renderHome(); },
    // A release was published or archived: refresh the public catalogue.
    onCatalogueChange: () => { loadTracks().then(renderHome); }
  });
  const adminSlot = document.querySelector("#mm-admin-root");
  if (adminSlot && preservedAdmin) adminSlot.replaceWith(preservedAdmin);
  else if (adminSlot) mountAdmin(adminSlot, {
    treasurerOnly: treasurerOnly(),
    getTracks: () => state.allTracks,
    onPlay: key => playTrack(key),
    onCatalogueChange: () => { loadTracks().then(() => { renderHome(); refreshAdmin(); }); }
  });
  ensureBanner();
  bindHomeEvents();
}
function renderPlayer() {
  const track = state.currentTrack;
  const ad = state.ad;
  return `<div class="mm-player-bar ${ad ? "is-ad" : ""}">
    <div class="mm-now-playing">${ad ? `<div class="mm-mini-cover mm-ad-cover">AD</div><div><strong>Publicité · ${escapeHtml(ad.advertiser)}</strong><small>${escapeHtml(ad.title)}${track ? ` — ensuite : ${escapeHtml(track.title)}` : ""}</small></div>${ad.linkUrl ? `<a class="mm-ad-link" href="${escapeHtml(safeSocialUrl(ad.linkUrl))}" target="_blank" rel="noopener noreferrer sponsored" data-ad-click="audio">En savoir plus ↗</a>` : ""}` : track ? `<div class="mm-mini-cover">♪</div><div><strong>${escapeHtml(track.title)}</strong><small>${escapeHtml(track.artist)}</small></div><button class="mm-favorite ${isFavorite(track) ? "active" : ""}" data-favorite="${escapeHtml(trackId(track))}" aria-label="${isFavorite(track) ? "Retirer des favoris" : "Ajouter aux favoris"}" aria-pressed="${isFavorite(track) ? "true" : "false"}">${isFavorite(track) ? "♥" : "♡"}</button>` : `<div class="mm-mini-cover">♫</div><div><strong>Prêt à écouter ?</strong><small>Choisis un morceau du catalogue</small></div>`}</div>
    <div class="mm-player-controls">
      <div class="mm-player-buttons"><button id="mm-shuffle" class="${state.shuffle ? "active" : ""}" aria-label="Lecture aléatoire" aria-pressed="${state.shuffle ? "true" : "false"}" title="Lecture aléatoire">⤨</button><button id="mm-previous" ${ad ? "disabled" : ""} aria-label="Morceau précédent" aria-keyshortcuts="P" title="Précédent (P)">|◀</button><button id="mm-play-toggle" aria-label="${isPlaying ? "Mettre en pause" : "Reprendre la lecture"}" aria-pressed="${isPlaying ? "true" : "false"}" aria-keyshortcuts="Space" title="Lecture / pause (Espace)">${isPlaying ? "Ⅱ" : "▶"}</button><button id="mm-next" ${ad ? "disabled" : ""} aria-label="Morceau suivant" aria-keyshortcuts="N" title="Suivant (N)">▶|</button><button id="mm-repeat" class="${state.repeatCurrent ? "active" : ""}" aria-label="Répéter ce morceau" aria-pressed="${state.repeatCurrent ? "true" : "false"}" title="Répéter ce morceau">↻</button></div>
      <div class="mm-player-timeline"><span id="mm-current-time">0:00</span><input id="mm-seek" type="range" min="0" max="1000" value="0" aria-label="Position de lecture" aria-keyshortcuts="ArrowLeft ArrowRight" ${track && !ad ? "" : "disabled"} /><span id="mm-duration">0:00</span></div>
    </div>
    <div class="mm-player-volume"><span>♫</span><input id="mm-volume" type="range" min="0" max="1" step="0.01" value="${audio.volume}" aria-label="Volume" /></div>
  </div>`;
}
function bindHomeEvents() {
  document.querySelectorAll("[data-page]").forEach(button => button.addEventListener("click", () => setPage(button.dataset.page)));
  document.querySelectorAll("[data-history]").forEach(button => button.addEventListener("click", () => {
    if (button.dataset.history === "back") history.back(); else history.forward();
  }));
  document.querySelectorAll("[data-playlist]").forEach(button => button.addEventListener("click", () => {
    state.selectedPlaylistId = button.dataset.playlist;
    state.page = "playlist";
    state.query = "";
    state.genre = "Tous";
    state.language = "Toutes";
    renderHome();
  }));
  document.querySelectorAll("[data-share-track]").forEach(button => button.addEventListener("click", () => shareTrack(button.dataset.shareTrack)));
  document.querySelector("[data-retry-catalogue]")?.addEventListener("click", retryCatalogue);
  document.querySelectorAll("[data-add-playlist]").forEach(button => button.addEventListener("click", () => addTrackToPlaylist(button.dataset.addPlaylist)));
  document.querySelectorAll("[data-remove-playlist]").forEach(button => button.addEventListener("click", () => removeTrackFromPlaylist(button.dataset.removePlaylist)));
  document.querySelector("#mm-studio-artist")?.addEventListener("change", event => {
    state.studioArtistName = event.target.value;
    renderHome();
  });
  document.querySelector("[data-open-studio-profile]")?.addEventListener("click", () => {
    state.artistName = state.studioArtistName;
    state.page = "artiste";
    renderHome();
  });
  document.querySelectorAll("[data-album]").forEach(button => button.addEventListener("click", () => {
    state.albumName = button.dataset.album;
    state.page = "album";
    state.query = "";
    state.genre = "Tous";
    state.language = "Toutes";
    renderHome();
  }));
  document.querySelectorAll("[data-artist]").forEach(button => button.addEventListener("click", () => {
    state.artistName = button.dataset.artist;
    state.page = "artiste";
    state.query = "";
    state.genre = "Tous";
    state.language = "Toutes";
    renderHome();
  }));
  document.querySelectorAll("[data-genre]").forEach(button => button.addEventListener("click", () => { state.genre = button.dataset.genre; renderHome(); }));
  document.querySelectorAll("[data-language]").forEach(button => button.addEventListener("click", () => { state.language = button.dataset.language; renderHome(); }));
  document.querySelector("[data-clear-filters]")?.addEventListener("click", () => { state.query = ""; state.genre = "Tous"; state.language = "Toutes"; state.page = "explorer"; renderHome(); });
  document.querySelector("#mm-sort-tracks")?.addEventListener("change", event => { state.sortBy = event.target.value; renderHome(); });
  document.querySelectorAll("[data-play]").forEach(button => button.addEventListener("click", () => playTrack(button.dataset.play)));
  document.querySelectorAll("[data-favorite]").forEach(button => button.addEventListener("click", () => toggleFavorite(button.dataset.favorite)));
  document.querySelectorAll("[data-create-playlist]").forEach(button => button.addEventListener("click", createPlaylist));
  document.querySelector("[data-follow-artist]")?.addEventListener("click", toggleArtistFollow);
  document.querySelector("[data-rename-playlist]")?.addEventListener("click", renamePlaylist);
  document.querySelector("[data-delete-playlist]")?.addEventListener("click", deletePlaylist);
  document.querySelector("#mm-shuffle")?.addEventListener("click", toggleShuffle);
  document.querySelector("#mm-repeat")?.addEventListener("click", toggleRepeatCurrent);
  document.querySelector("#mm-previous")?.addEventListener("click", playPrevious);
  document.querySelector("#mm-next")?.addEventListener("click", playNext);
  const search = document.querySelector("#mm-search-input");
  search?.addEventListener("input", event => {
    state.query = event.target.value;
    state.page = "explorer";
    const pos = event.target.selectionStart;
    renderHome();
    const next = document.querySelector("#mm-search-input");
    next?.focus();
    next?.setSelectionRange(pos, pos);
  });
  document.querySelector("#mm-play-toggle")?.addEventListener("click", togglePlayback);
  document.querySelector("#mm-seek")?.addEventListener("input", event => {
    if (state.ad) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) audio.currentTime = (Number(event.target.value) / 1000) * audio.duration;
  });
  document.querySelector("#mm-volume")?.addEventListener("input", event => {
    audio.volume = Math.min(1, Math.max(0, Number(event.target.value)));
    saveStore("mm_volume", audio.volume);
    paintRange(event.target);
  });
  paintRange(document.querySelector("#mm-volume"));
  updatePlayerTimeline();
}
function queueForCurrentPage() {
  if (state.page === "playlist") {
    const playlist = state.playlists.find(item => item.id === state.selectedPlaylistId);
    return (playlist?.trackIds || [])
      .map(id => state.tracks.find(track => String(trackId(track)) === String(id)))
      .filter(Boolean);
  }
  if (state.page === "artistes-suivis") {
    return state.tracks.filter(track => state.followedArtists.includes((track.artist || "Artiste mauritanien").trim()));
  }
  if (state.page === "artiste") return state.tracks.filter(track => (track.artist || "Artiste mauritanien") === state.artistName);
  if (state.page === "studio") return state.tracks.filter(track => (track.artist || "Artiste mauritanien").trim() === state.studioArtistName);
  if (state.page === "album") return state.tracks.filter(track => (track.artist || "Artiste mauritanien").trim() === state.artistName && (track.album || "").trim() === state.albumName);
  if (state.page === "bibliotheque") return state.tracks.filter(isFavorite);
  return visibleTracks();
}
async function playTrack(id, keepQueue = false) {
  const track = state.tracks.find(item => String(trackId(item)) === String(id));
  if (!track) return;
  if (state.currentTrack && trackId(state.currentTrack) === trackId(track)) return togglePlayback();
  if (!keepQueue) {
    const pageQueue = queueForCurrentPage();
    state.queue = state.shuffle
      ? [track, ...shuffleTracks(pageQueue.filter(item => trackId(item) !== trackId(track)))]
      : pageQueue;
  }
  if (!state.queue.some(item => trackId(item) === trackId(track))) state.queue.push(track);
  state.recentlyPlayed = [trackId(track), ...state.recentlyPlayed.filter(id => String(id) !== String(trackId(track)))].slice(0, 20);
  saveStore("mm_recently_played", state.recentlyPlayed);
  state.currentTrack = track;
  if (state.ad) {
    // An ad is playing: the chosen track starts right after it.
    renderHome();
    return;
  }
  const ad = await nextAudioAd(trackId(track));
  if (ad && state.currentTrack === track) {
    state.ad = ad;
    audio.src = ad.mediaUrl;
    listenTracker.stop();
  } else {
    startTrackAudio(track);
  }
  try { await audio.play(); isPlaying = true; }
  catch { isPlaying = false; }
  renderHome();
}
function startTrackAudio(track) {
  audio.src = track.url;
  listenTracker.trackStarted(trackId(track));
}
/** Called when an audio ad finishes: count it, then play the track that was waiting. */
function finishAd() {
  const ad = state.ad;
  state.ad = null;
  reportAdImpression(ad);
  if (!state.currentTrack) { renderHome(); return; }
  startTrackAudio(state.currentTrack);
  audio.play().then(() => { isPlaying = true; renderHome(); }).catch(() => { isPlaying = false; renderHome(); });
}
function playNext() {
  if (!state.currentTrack || state.ad) return;
  const index = state.queue.findIndex(track => trackId(track) === trackId(state.currentTrack));
  const next = state.queue[index + 1];
  if (next) playTrack(trackId(next), true);
}
function playPrevious() {
  if (!state.currentTrack || state.ad) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  const index = state.queue.findIndex(track => trackId(track) === trackId(state.currentTrack));
  const previous = state.queue[index - 1];
  if (previous) playTrack(trackId(previous), true);
  else audio.currentTime = 0;
}
function shuffleTracks(tracks) {
  const result = [...tracks];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}
function toggleShuffle() {
  state.shuffle = !state.shuffle;
  saveStore("mm_shuffle", state.shuffle);
  if (state.currentTrack) {
    const currentIndex = state.queue.findIndex(track => trackId(track) === trackId(state.currentTrack));
    const remaining = currentIndex >= 0 ? state.queue.slice(currentIndex + 1) : state.queue.filter(track => trackId(track) !== trackId(state.currentTrack));
    state.queue = [state.currentTrack, ...(state.shuffle ? shuffleTracks(remaining) : remaining)];
  }
  renderHome();
}
function toggleRepeatCurrent() {
  state.repeatCurrent = !state.repeatCurrent;
  saveStore("mm_repeat_current", state.repeatCurrent);
  renderHome();
}
function togglePlayback() {
  if (!state.currentTrack) return;
  if (audio.paused) audio.play().then(() => { isPlaying = true; renderHome(); }).catch(() => {});
  else { audio.pause(); isPlaying = false; renderHome(); }
}
function toggleFavorite(id) {
  const exists = state.favorites.includes(id);
  state.favorites = exists ? state.favorites.filter(item => item !== id) : [...state.favorites, id];
  saveStore("mm_favorites", state.favorites);
  renderHome();
}
function createPlaylist() {
  const name = prompt("Quel nom veux-tu donner à ta playlist ?");
  if (!name?.trim()) return;
  const playlist = { id: crypto.randomUUID(), name: name.trim(), trackIds: [], createdAt: new Date().toISOString() };
  state.playlists.push(playlist);
  state.selectedPlaylistId = playlist.id;
  state.page = "playlist";
  saveStore("mm_playlists", state.playlists);
  renderHome();
}
function toggleArtistFollow() {
  const name = state.artistName;
  if (!name) return;
  state.followedArtists = state.followedArtists.includes(name) ? state.followedArtists.filter(item => item !== name) : [...state.followedArtists, name];
  saveStore("mm_followed_artists", state.followedArtists);
  renderHome();
}
function renamePlaylist() {
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylistId);
  if (!playlist) return;
  const name = prompt("Nouveau nom de la playlist :", playlist.name);
  if (!name?.trim()) return;
  playlist.name = name.trim().slice(0, 60);
  saveStore("mm_playlists", state.playlists);
  renderHome();
}
function deletePlaylist() {
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylistId);
  if (!playlist || !confirm(`Supprimer la playlist « ${playlist.name} » ?`)) return;
  state.playlists = state.playlists.filter(item => item.id !== playlist.id);
  state.selectedPlaylistId = "";
  state.page = "bibliotheque";
  saveStore("mm_playlists", state.playlists);
  renderHome();
}
async function shareTrack(id) {
  const track = state.tracks.find(item => String(trackId(item)) === String(id));
  if (!track) return;
  // Public page with a WhatsApp preview and a 30-second extract
  // (src/server/share.js); older keys fall back to the in-app link.
  const key = String(trackId(track));
  const url = new URL(location.origin);
  if (/^tracks\/[0-9a-f-]{36}\.[a-z0-9]+$/.test(key)) url.pathname = `/t/${key.slice("tracks/".length)}`;
  else url.searchParams.set("track", key);
  const shareData = { title: `${track.title} — ${track.artist || "MrMusify"}`, text: `Écoute ${track.title} sur MrMusify.`, url: url.toString() };
  try {
    if (navigator.share) {
      await navigator.share(shareData);
      return;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(shareData.url);
      alert("Lien du morceau copié. Tu peux maintenant le partager.");
      return;
    }
    prompt("Copie ce lien pour partager le morceau :", shareData.url);
  } catch (error) {
    if (error?.name !== "AbortError") prompt("Copie ce lien pour partager le morceau :", shareData.url);
  }
}
function removeTrackFromPlaylist(id) {
  const playlist = state.playlists.find(item => item.id === state.selectedPlaylistId);
  if (!playlist) return;
  playlist.trackIds = (playlist.trackIds || []).filter(trackIdValue => String(trackIdValue) !== String(id));
  saveStore("mm_playlists", state.playlists);
  renderHome();
}
function addTrackToPlaylist(id) {
  if (!state.playlists.length) {
    alert("Crée d'abord une playlist avec le bouton « Créer une playlist ».");
    return;
  }
  const choices = state.playlists.map((playlist, index) => `${index + 1}. ${playlist.name}`).join("\n");
  const answer = prompt(`Dans quelle playlist ajouter ce morceau ?\n${choices}\n\nEntre le numéro :`);
  const index = Number(answer) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= state.playlists.length) return;
  const playlist = state.playlists[index];
  playlist.trackIds ||= [];
  if (!playlist.trackIds.includes(id)) playlist.trackIds.push(id);
  saveStore("mm_playlists", state.playlists);
  state.selectedPlaylistId = playlist.id;
  state.page = "playlist";
  renderHome();
}
// Expose a range input's fill ratio to CSS so the played part is highlighted.
function paintRange(input) {
  if (!input) return;
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 1;
  const ratio = max > min ? (Number(input.value) - min) / (max - min) : 0;
  input.style.setProperty("--mm-fill", `${Math.min(100, Math.max(0, ratio * 100))}%`);
}
function updatePlayerTimeline() {
  const seek = document.querySelector("#mm-seek");
  const current = document.querySelector("#mm-current-time");
  const duration = document.querySelector("#mm-duration");
  if (!seek || !current || !duration) return;
  const total = Number.isFinite(audio.duration) ? audio.duration : 0;
  current.textContent = formatTime(audio.currentTime);
  duration.textContent = formatTime(total);
  seek.value = total > 0 ? String(Math.round((audio.currentTime / total) * 1000)) : "0";
  paintRange(seek);
  seek.disabled = !state.currentTrack || total <= 0 || Boolean(state.ad);
}
// Clicks on an ad link are reported (the link itself opens normally in a new tab).
document.addEventListener("click", event => {
  const link = event.target.closest?.("[data-ad-click]");
  if (!link) return;
  reportAdClick(link.dataset.adClick === "audio" ? state.ad : state.banner);
});
document.addEventListener("keydown", event => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target;
  if (target?.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(target?.tagName)) return;
  if (event.code === "Space" && state.currentTrack) {
    event.preventDefault();
    togglePlayback();
  } else if ((event.code === "ArrowLeft" || event.code === "ArrowRight") && state.currentTrack && !state.ad && Number.isFinite(audio.duration)) {
    event.preventDefault();
    const direction = event.code === "ArrowRight" ? 1 : -1;
    audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + direction * 5));
    updatePlayerTimeline();
  } else if (event.code === "KeyN") {
    playNext();
  } else if (event.code === "KeyP") {
    playPrevious();
  }
});

audio.addEventListener("timeupdate", updatePlayerTimeline);
audio.addEventListener("loadedmetadata", updatePlayerTimeline);
audio.addEventListener("durationchange", updatePlayerTimeline);
audio.addEventListener("ended", () => {
  if (state.ad) { finishAd(); return; }
  if (state.repeatCurrent && state.currentTrack) {
    audio.currentTime = 0;
    listenTracker.trackStarted(trackId(state.currentTrack));
    audio.play().then(() => { isPlaying = true; }).catch(() => { isPlaying = false; });
    return;
  }
  isPlaying = false;
  playNext();
  if (!isPlaying) renderHome();
});
audio.addEventListener("error", () => {
  if (state.ad) { state.ad = null; if (state.currentTrack) { startTrackAudio(state.currentTrack); audio.play().catch(() => {}); } renderHome(); }
});
audio.addEventListener("pause", () => { isPlaying = false; });
audio.addEventListener("play", () => { isPlaying = true; });

async function fetchAllTracks() {
  const tracks = [];
  let cursor = "";
  const seenCursors = new Set();
  for (let page = 0; page < 1000; page += 1) {
    const endpoint = cursor ? "/api/tracks?cursor=" + encodeURIComponent(cursor) : "/api/tracks";
    const response = await fetch(endpoint);
    // The session ended (logout elsewhere, expiry): show the sign-in wall again.
    if (response.status === 401) { location.reload(); return new Promise(() => {}); }
    if (!response.ok) throw new Error("Catalogue indisponible");
    const data = await response.json();
    if (Array.isArray(data.tracks)) tracks.push(...data.tracks);
    if (!data.truncated) return tracks;
    if (!data.cursor || seenCursors.has(data.cursor)) throw new Error("Pagination du catalogue invalide.");
    seenCursors.add(data.cursor);
    cursor = data.cursor;
  }
  throw new Error("Le catalogue dépasse la limite de pages autorisée.");
}
function hiddenCategories() {
  return state.viewer?.user?.hiddenCategories || [];
}
function applyPreferences() {
  state.tracks = filterByPreferences(state.allTracks, hiddenCategories());
  state.queue = filterByPreferences(state.queue || [], hiddenCategories());
}
window.addEventListener(PREFERENCES_EVENT, event => {
  if (!state.viewer?.user) return;
  state.viewer.user = { ...state.viewer.user, hiddenCategories: event.detail || [], preferencesSet: true };
  applyPreferences();
  renderHome();
});
// First visit after sign-up: ask once what the member does not want to see.
function askPreferences() {
  if (!state.viewer?.accountsEnabled || !state.viewer.user || state.viewer.user.preferencesSet) return;
  const dialog = document.createElement("div");
  dialog.className = "mm-pref-dialog";
  dialog.innerHTML = `<form class="mm-pref-card" role="dialog" aria-modal="true" aria-labelledby="mm-pref-title">
    <p class="mm-kicker">BIENVENUE SUR MRMUSIFY</p>
    <h2 id="mm-pref-title">Que veux-tu écouter ?</h2>
    <p>MrMusify réunit la musique, le slam, les podcasts, l’humour et le contenu religieux de Mauritanie. Masque ce que tu ne veux pas voir.</p>
    ${preferencesFields([])}
    <p class="mm-pref-error" role="alert" hidden></p>
    <div class="mm-pref-actions">
      <button class="mm-pref-save" type="submit">Enregistrer</button>
      <button class="mm-pref-all" type="button" data-pref-all>Tout voir</button>
    </div>
  </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector("form");
  const finish = async hidden => {
    form.querySelectorAll("button").forEach(button => { button.disabled = true; });
    try {
      await savePreferences(hidden);
      dialog.remove();
    } catch (error) {
      const message = form.querySelector(".mm-pref-error");
      message.textContent = error.message;
      message.hidden = false;
      form.querySelectorAll("button").forEach(button => { button.disabled = false; });
    }
  };
  form.addEventListener("submit", event => { event.preventDefault(); finish(checkedCategories(form)); });
  form.querySelector("[data-pref-all]").addEventListener("click", () => finish([]));
  form.querySelector("input")?.focus();
}
async function loadTracks() {
  try {
    state.allTracks = await fetchAllTracks();
    applyPreferences();
    state.catalogueError = false;
  } catch (error) {
    state.catalogueError = true;
    console.warn(error);
  }
}
async function retryCatalogue() {
  const button = document.querySelector("[data-retry-catalogue]");
  if (button) { button.disabled = true; button.textContent = "Chargement…"; }
  await loadTracks();
  renderHome();
}

function render() {
  if (location.hash === "#admin" && canSeeAdmin()) state.page = "admin";
  else if (state.page === "admin" || location.hash === "#admin") {
    state.page = "accueil";
    if (location.hash === "#admin") history.replaceState(null, "", location.pathname + location.search);
  }
  renderHome();
}
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/service-worker.js").catch(error => {
      console.warn("Installation hors ligne indisponible :", error);
    });
  }, { once: true });
}
// Members only: when accounts are on, visitors without a session see the
// sign-in wall (the admin page too, which also needs its upload token).
function renderGate() {
  app.innerHTML = `<div class="mm-gate">
    <div class="mm-gate-brand">
      <span class="mm-logo"><span class="mm-logo-mark">M</span><span>MR<br><b>MUSIFY</b></span></span>
      <h1>La bande-son <em>de notre pays.</em></h1>
      <p>Connecte-toi ou crée ton compte gratuit pour écouter les artistes, les langues et les rythmes de Mauritanie.</p>
    </div>
    <div class="mm-gate-panel"><div id="mm-gate-studio" class="mm-studio-root"></div></div>
  </div>`;
  mountStudio(document.querySelector("#mm-gate-studio"), {
    mode: "gate",
    onSessionChange: () => { if (studioSession()?.user) location.reload(); }
  });
}
function handleSignedOut() {
  const session = studioSession();
  if (session?.accountsEnabled && !session.user) location.reload();
}
let gated = false;
window.addEventListener("hashchange", () => { if (!gated) render(); });
async function boot() {
  const linkPending = consumeAccountLinks();
  let session = null;
  try {
    const response = await fetch("/api/auth/session", { credentials: "same-origin" });
    if (response.ok) session = await response.json();
  } catch { /* offline: fall back to the open catalogue */ }
  if (session?.accountsEnabled && !session.user) {
    gated = true;
    renderGate();
    return;
  }
  state.viewer = session;
  if (location.hash === "#admin") {
    if (canSeeAdmin()) state.page = "admin";
    else history.replaceState(null, "", location.pathname + location.search);
  }
  if (linkPending) state.page = "studio";
  askPreferences();
  loadMonetisationConfig();
  await loadTracks();
  if (state.page === "studio" || state.page === "admin") { renderHome(); refreshAdmin(); return; }
  const sharedTrackId = new URLSearchParams(location.search).get("track");
  const sharedTrack = sharedTrackId ? state.tracks.find(track => String(trackId(track)) === String(sharedTrackId)) : null;
  if (sharedTrack) {
    state.currentTrack = sharedTrack;
    state.queue = state.tracks;
    state.page = "explorer";
    startTrackAudio(sharedTrack);
  }
  renderHome();
}
boot();
