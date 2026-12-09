import "./style.css";

const demoTracks = [
  { title: "Son du désert", artist: "Artiste mauritanien", genre: "Traditionnel", tag: "Exemple", color: "sand", duration: "—" },
  { title: "Nouakchott la nuit", artist: "Nouvelle scène", genre: "Afro", tag: "Exemple", color: "orange", duration: "—" },
  { title: "Voix du Sahel", artist: "Collection Mauritanie", genre: "Pulaar", tag: "Exemple", color: "green", duration: "—" },
  { title: "Rythmes du fleuve", artist: "Artiste indépendant", genre: "Soninké", tag: "Exemple", color: "blue", duration: "—" }
];

const state = { query: "", genre: "Tous", uploadedTracks: [] };
const app = document.querySelector("#app");

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function trackCard(track, index) {
  const isUploaded = Boolean(track.url);
  const colors = ["sand", "orange", "green", "blue"];
  const cover = `
    <div class="cover cover-${isUploaded ? colors[index % colors.length] : track.color}">
      <span class="cover-number">0${index + 1}</span>
      <span class="cover-mark">♪</span>
    </div>`;
  return `
    <article class="track-card">
      ${isUploaded ? `<button class="cover-play-button" type="button" data-play-track="${index}" aria-label="Lire ${escapeHtml(track.title)}">${cover}<span class="cover-play-hint">▶ Écouter</span></button>` : cover}
      <div class="track-info">
        <span class="tag">${escapeHtml(track.tag || (isUploaded ? "Disponible" : "Exemple"))}</span>
        <h3>${escapeHtml(track.title)}</h3>
        <p>${escapeHtml(track.artist)}</p>
        <span class="genre-label">${escapeHtml(track.genre || "Non classé")}</span>
        ${isUploaded ? `<audio class="track-player" controls controlsList="nodownload" preload="none" src="${escapeHtml(track.url)}">Ton navigateur ne prend pas en charge la lecture audio.</audio>` : ""}
      </div>
    </article>
  `;
}

async function loadTracks() {
  try {
    const response = await fetch("/api/tracks");
    if (!response.ok) throw new Error("Impossible de charger les morceaux.");
    const data = await response.json();
    state.uploadedTracks = Array.isArray(data.tracks) ? data.tracks : [];
  } catch (error) {
    console.warn(error);
  }
}

function renderHome() {
  const tracks = state.uploadedTracks.length ? state.uploadedTracks : demoTracks;
  const filtered = tracks.filter((track) => {
    const matchesQuery = `${track.title} ${track.artist} ${track.genre}`.toLowerCase().includes(state.query.toLowerCase());
    return matchesQuery && (state.genre === "Tous" || track.genre === state.genre);
  });
  const genres = ["Tous", ...new Set([...state.uploadedTracks.map((track) => track.genre), ...demoTracks.map((track) => track.genre)].filter(Boolean))];

  app.innerHTML = `
    <div class="site-shell">
      <header class="topbar">
        <a class="brand" href="#" aria-label="Accueil Mauritanian Music">
          <span class="brand-icon">M</span>
          <span>MAURITANIAN<span class="brand-light">MUSIC</span></span>
        </a>
        <nav class="nav-links" aria-label="Navigation principale">
          <a class="active" href="#decouvrir">Découvrir</a>
          <a href="#genres">Genres</a>
          <a href="#apropos">À propos</a>
        </nav>
        <a class="login-button admin-link" href="#admin">Administration ↗</a>
      </header>

      <main>
        <section class="hero">
          <div class="hero-copy">
            <p class="eyebrow"><span></span> LE SON DE NOTRE PAYS</p>
            <h1>La musique<br />mauritanienne <em>à portée de main.</em></h1>
            <p class="hero-description">Une plateforme pour découvrir, écouter et faire rayonner les artistes de Mauritanie.</p>
            <a class="primary-button" href="#decouvrir">Explorer la musique <span>↗</span></a>
          </div>
          <div class="hero-art" aria-label="Illustration abstraite inspirée du désert mauritanien">
            <div class="sun"></div><div class="dune dune-back"></div><div class="dune dune-front"></div>
            <div class="hero-note">♪</div>
            <div class="art-caption">MAURITANIE · AFRIQUE</div>
          </div>
          <div class="hero-index">01 <span>/ 04</span></div>
        </section>

        <section class="discovery section" id="decouvrir">
          <div class="section-heading">
            <div><p class="eyebrow">LE CATALOGUE</p><h2>À découvrir</h2></div>
            <p class="section-note">Les sons et les voix qui racontent<br />la richesse de la Mauritanie.</p>
          </div>
          <div class="filters">
            <label class="search-box"><span>⌕</span><input id="search" type="search" placeholder="Rechercher un titre, un artiste..." value="${escapeHtml(state.query)}" /></label>
            <div class="genre-filters" id="genres">
              ${genres.map((genre) => `<button class="filter ${state.genre === genre ? "selected" : ""}" data-genre="${escapeHtml(genre)}">${escapeHtml(genre)}</button>`).join("")}
            </div>
          </div>
          <div class="track-grid">${filtered.length ? filtered.map(trackCard).join("") : '<p class="empty-state">Aucun résultat. Essaie un autre mot ou un autre genre.</p>'}</div>
          <p class="demo-note">${state.uploadedTracks.length ? "Écoute les morceaux publiés sur Mauritanian Music." : "Catalogue de démonstration — les titres affichés sont des exemples. Ajoute tes premiers morceaux depuis l'espace Administration."}</p>
        </section>

        <section class="mission" id="apropos">
          <p class="eyebrow">NOTRE AMBITION</p>
          <h2>Une scène. Plusieurs langues.<br /><em>Une identité musicale.</em></h2>
          <p>Mettre les artistes mauritaniens au centre, valoriser toutes nos langues et rendre notre musique accessible partout.</p>
        </section>
      </main>

      <footer><a class="brand footer-brand" href="#"><span class="brand-icon">M</span><span>MAURITANIAN<span class="brand-light">MUSIC</span></span></a><span>Un projet dédié à la musique mauritanienne.</span><span>© 2026</span></footer>
    </div>
  `;

  document.querySelector("#search").addEventListener("input", (event) => {
    state.query = event.target.value;
    const position = event.target.selectionStart;
    renderHome();
    const input = document.querySelector("#search");
    input.focus();
    input.setSelectionRange(position, position);
  });

  document.querySelectorAll("[data-genre]").forEach((button) => {
    button.addEventListener("click", () => {
      state.genre = button.dataset.genre;
      renderHome();
    });
  });

  document.querySelectorAll("[data-play-track]").forEach((button) => {
    button.addEventListener("click", async () => {
      const player = button.closest(".track-card")?.querySelector("audio.track-player");
      if (!player) return;
      document.querySelectorAll("audio.track-player").forEach((other) => {
        if (other !== player) other.pause();
      });
      try {
        await player.play();
      } catch (error) {
        console.warn("La lecture n'a pas pu démarrer.", error);
      }
    });
  });
}

async function renderAdmin() {
  app.innerHTML = `
    <div class="site-shell admin-shell">
      <header class="topbar">
        <a class="brand" href="#"><span class="brand-icon">M</span><span>MAURITANIAN<span class="brand-light">MUSIC</span></span></a>
        <a class="login-button" href="#">← Retour au site</a>
      </header>
      <main class="admin-main">
        <p class="eyebrow">ESPACE DE GESTION</p>
        <h1>Ajouter un <em>morceau.</em></h1>
        <p class="hero-description">Envoie un fichier audio vers le stockage sécurisé de Mauritanian Music.</p>
        <form id="upload-form" class="upload-form">
          <label>Clé secrète de téléversement
            <input id="upload-token" type="password" autocomplete="off" placeholder="Saisis ton UPLOAD_TOKEN" required />
            <small>Cette clé n'est pas enregistrée sur le site. Ne la partage avec personne.</small>
          </label>
          <label>Titre du morceau
            <input id="track-title" type="text" maxlength="160" placeholder="Ex. : Voix du désert" required />
          </label>
          <label>Nom de l'artiste
            <input id="track-artist" type="text" maxlength="120" placeholder="Ex. : Nom de l'artiste" required />
          </label>
          <label>Genre musical
            <input id="track-genre" type="text" maxlength="60" placeholder="Ex. : Pulaar, Soninké, Afro..." />
          </label>
          <label>Fichier audio
            <input id="track-file" type="file" accept="audio/*,.mp3,.m4a,.aac,.ogg,.wav,.flac,.webm" required />
            <small>Formats acceptés : MP3, M4A, AAC, OGG, WAV, FLAC et WEBM. Taille maximale : 100 Mo.</small>
          </label>
          <button class="primary-button upload-submit" type="submit">Envoyer le morceau <span>↗</span></button>
          <p id="upload-status" class="upload-status" role="status" aria-live="polite"></p>
        </form>
        <section class="admin-library">
          <div class="section-heading"><div><p class="eyebrow">STOCKAGE R2</p><h2>Morceaux publiés</h2></div></div>
          <div id="admin-track-list" class="admin-track-list">Chargement du catalogue…</div>
        </section>
      </main>
      <footer><a class="brand footer-brand" href="#"><span class="brand-icon">M</span><span>MAURITANIAN<span class="brand-light">MUSIC</span></span></a><span>Administration du catalogue.</span><span>© 2026</span></footer>
    </div>
  `;

  const form = document.querySelector("#upload-form");
  const status = document.querySelector("#upload-status");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const token = document.querySelector("#upload-token").value.trim();
    const title = document.querySelector("#track-title").value.trim();
    const artist = document.querySelector("#track-artist").value.trim();
    const genre = document.querySelector("#track-genre").value.trim();
    const file = document.querySelector("#track-file").files[0];

    if (!file) return;
    if (file.size > 100 * 1024 * 1024) {
      status.textContent = "Le fichier dépasse la limite de 100 Mo.";
      status.className = "upload-status error";
      return;
    }
    if (!file.type.startsWith("audio/")) {
      status.textContent = "Choisis un fichier audio accepté.";
      status.className = "upload-status error";
      return;
    }

    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    submit.textContent = "Envoi en cours…";
    status.textContent = "Téléversement du fichier…";
    status.className = "upload-status";

    try {
      const response = await fetch("/api/upload", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": file.type,
          "X-Track-Title": title,
          "X-Track-Artist": artist,
          "X-Track-Genre": genre
        },
        body: file
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "L'envoi a échoué.");
      status.textContent = "Morceau envoyé avec succès ! Il est maintenant disponible dans le catalogue.";
      status.className = "upload-status success";
      document.querySelector("#track-title").value = "";
      document.querySelector("#track-artist").value = "";
      document.querySelector("#track-genre").value = "";
      document.querySelector("#track-file").value = "";
      await refreshAdminTracks();
    } catch (error) {
      status.textContent = error.message;
      status.className = "upload-status error";
    } finally {
      submit.disabled = false;
      submit.innerHTML = 'Envoyer le morceau <span>↗</span>';
    }
  });

  await refreshAdminTracks();
}

async function refreshAdminTracks() {
  const list = document.querySelector("#admin-track-list");
  if (!list) return;
  try {
    const response = await fetch("/api/tracks");
    const data = await response.json();
    const tracks = data.tracks || [];
    list.innerHTML = tracks.length
      ? tracks.map((track) => `<div class="admin-track"><div><strong>${escapeHtml(track.title)}</strong><span>${escapeHtml(track.artist)} · ${escapeHtml(track.genre)}</span></div><a href="${escapeHtml(track.url)}" target="_blank" rel="noopener">Écouter ↗</a></div>`).join("")
      : '<p class="empty-state">Aucun morceau publié pour le moment.</p>';
  } catch {
    list.textContent = "Impossible de charger les morceaux.";
  }
}

function render() {
  if (location.hash === "#admin") renderAdmin();
  else renderHome();
}

window.addEventListener("hashchange", render);
loadTracks().then(() => {
  if (location.hash !== "#admin") renderHome();
});
render();
