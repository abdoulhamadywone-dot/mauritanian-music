import "./style.css";

const tracks = [
  { title: "Son du désert", artist: "Artiste mauritanien", genre: "Traditionnel", tag: "À découvrir", color: "sand", duration: "—" },
  { title: "Nouakchott la nuit", artist: "Nouvelle scène", genre: "Afro", tag: "Nouveauté", color: "orange", duration: "—" },
  { title: "Voix du Sahel", artist: "Collection Mauritanie", genre: "Pulaar", tag: "Sélection", color: "green", duration: "—" },
  { title: "Rythmes du fleuve", artist: "Artiste indépendant", genre: "Soninké", tag: "À découvrir", color: "blue", duration: "—" }
];

const state = { query: "", genre: "Tous" };

function trackCard(track, index) {
  return `
    <article class="track-card">
      <div class="cover cover-${track.color}">
        <span class="cover-number">0${index + 1}</span>
        <span class="cover-mark">♪</span>
      </div>
      <div class="track-info">
        <span class="tag">${track.tag}</span>
        <h3>${track.title}</h3>
        <p>${track.artist}</p>
        <span class="genre-label">${track.genre}</span>
      </div>
    </article>
  `;
}

function render() {
  const filtered = tracks.filter((track) => {
    const matchesQuery = `${track.title} ${track.artist} ${track.genre}`.toLowerCase().includes(state.query.toLowerCase());
    return matchesQuery && (state.genre === "Tous" || track.genre === state.genre);
  });

  document.querySelector("#app").innerHTML = `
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
        <button class="login-button" type="button" disabled title="Disponible dans une prochaine version">Connexion bientôt</button>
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
            <label class="search-box"><span>⌕</span><input id="search" type="search" placeholder="Rechercher un titre, un artiste..." value="${state.query}" /></label>
            <div class="genre-filters" id="genres">
              ${["Tous", "Traditionnel", "Afro", "Pulaar", "Soninké"].map((genre) => `<button class="filter ${state.genre === genre ? "selected" : ""}" data-genre="${genre}">${genre}</button>`).join("")}
            </div>
          </div>
          <div class="track-grid">${filtered.length ? filtered.map(trackCard).join("") : '<p class="empty-state">Aucun résultat. Essaie un autre mot ou un autre genre.</p>'}</div>
          <p class="demo-note">Catalogue de démonstration — les titres affichés sont des exemples, aucun fichier audio n'est encore diffusé.</p>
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
    render();
    const input = document.querySelector("#search");
    input.focus();
    input.setSelectionRange(position, position);
  });

  document.querySelectorAll("[data-genre]").forEach((button) => {
    button.addEventListener("click", () => {
      state.genre = button.dataset.genre;
      render();
    });
  });
}

render();
