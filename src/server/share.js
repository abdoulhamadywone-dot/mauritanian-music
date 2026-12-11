// Public share pages: /t/<file> (a track) and /a/<slug> (an artist).
// They are readable without an account so that a link sent on WhatsApp,
// Facebook or TikTok shows a real preview (title, artist, cover) and a
// 30-second extract; listening in full still needs a MrMusify account.
import { json } from "./http.js";
import { parseRange } from "./audio.js";
import { serveCover } from "./distribution.js";
import { ARTIST_LINKS } from "./studio.js";
import { CATEGORIES, storedCategory } from "./categories.js";

export const PREVIEW_SECONDS = 30;
// The file name of a track in R2 ("tracks/<uuid>.<ext>").
const TRACK_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp3|m4a|aac|ogg|wav|flac|webm|audio)$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
const RELEASE_ID = /^[0-9a-f-]{36}$/;
// Bytes per second used to cut the extract when the duration is unknown:
// generous for compressed formats, exact for CD-quality WAV.
const BYTES_PER_SECOND = { wav: 176400, flac: 110000 };
const DEFAULT_BYTES_PER_SECOND = 24000; // 192 kbit/s

const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ");

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function origin(env, url) {
  return (env.APP_ORIGIN || url.origin).replace(/\/$/, "");
}

/**
 * The public details of one track, or null when it is not public: unknown
 * file, or a Studio upload whose release is not published (fail closed).
 */
export async function publicTrack(env, file, { publishedStudioTracks }) {
  if (!TRACK_FILE.test(file) || !env.MUSIC_STORE) return null;
  const key = `tracks/${file}`;
  const object = await env.MUSIC_STORE.head(key);
  if (!object) return null;
  const metadata = object.customMetadata || {};
  const base = { file, key, object, contentType: object.httpMetadata?.contentType || "audio/mpeg" };
  if (metadata.source === "studio") {
    const row = (await publishedStudioTracks(env, [key])).get(key);
    if (!row) return null;
    return {
      ...base,
      title: row.title,
      artist: row.display_name,
      artistSlug: row.artist_slug || "",
      album: row.album || "",
      genre: row.genre || "",
      language: row.language || "",
      releaseId: row.cover_key ? row.release_id : "",
      category: storedCategory(row.category),
      durationSeconds: row.duration_seconds || null
    };
  }
  return {
    ...base,
    title: metadata.title || "Morceau",
    artist: metadata.artist || "Artiste mauritanien",
    artistSlug: "",
    album: metadata.album || "",
    genre: metadata.genre || "",
    language: metadata.language || "",
    releaseId: "",
    category: storedCategory(metadata.category),
    durationSeconds: null
  };
}

/** Bytes kept for the extract: about PREVIEW_SECONDS of audio, never the whole file. */
export function previewLength(track) {
  const size = track.object.size;
  const extension = track.file.split(".").pop();
  const bytes = track.durationSeconds > 0
    ? Math.ceil(size * PREVIEW_SECONDS / track.durationSeconds)
    : PREVIEW_SECONDS * (BYTES_PER_SECOND[extension] || DEFAULT_BYTES_PER_SECOND);
  return Math.max(1, Math.min(size, bytes));
}

async function servePreview(request, env, track) {
  const size = previewLength(track);
  const headers = new Headers({
    "Content-Type": track.contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=300",
    "X-Content-Type-Options": "nosniff"
  });
  const range = parseRange(request.headers.get("Range"), size);
  if (range?.invalid) {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const start = range ? range.start : 0;
  const length = range ? range.length : size;
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(size));
    return new Response(null, { status: 200, headers });
  }
  const body = await env.MUSIC_STORE.get(track.key, { range: { offset: start, length } });
  if (!body) return json({ error: "Fichier introuvable." }, 404);
  headers.set("Content-Length", String(length));
  if (!range) return new Response(body.body, { status: 200, headers });
  headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${size}`);
  return new Response(body.body, { status: 206, headers });
}

async function publicCover(env, releaseId) {
  if (!RELEASE_ID.test(releaseId) || !env.DB) return json({ error: "Pochette introuvable." }, 404);
  const release = await env.DB.prepare("SELECT cover_key, cover_content_type FROM albums WHERE id = ? AND status = 'published'")
    .bind(releaseId).first();
  return serveCover(env, release, "public, max-age=3600");
}

function page({ title, description, canonical, image, body, status = 200, type = "music.song" }) {
  const html = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<meta name="theme-color" content="#000000">
<meta property="og:site_name" content="MrMusify">
<meta property="og:type" content="${type}">
<meta property="og:locale" content="fr_FR">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="/share.css">
<script src="/share.js" defer></script>
</head>
<body>
<main class="share">
<a class="share-logo" href="/"><span class="share-logo-mark">M</span><span>MR<br><b>MUSIFY</b></span></a>
${body}
<p class="share-foot">La musique de Mauritanie, partout.</p>
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": status === 200 ? "public, max-age=300" : "no-store",
      "Content-Security-Policy": PAGE_CSP
    }
  });
}

function notFound(env, url) {
  const base = origin(env, url);
  return page({
    status: 404,
    title: "Introuvable — MrMusify",
    description: "Ce lien n’existe pas ou n’est plus disponible.",
    canonical: base + "/",
    image: base + "/og-default.jpg",
    body: `<section class="share-card"><h1>Lien introuvable</h1><p>Ce morceau ou cet artiste n’est pas (ou plus) disponible sur MrMusify.</p><a class="share-cta" href="/">Découvrir MrMusify</a></section>`
  });
}

function trackPage(env, url, track) {
  const base = origin(env, url);
  const cover = track.releaseId ? `${base}/api/public/cover/${track.releaseId}` : `${base}/og-default.jpg`;
  const listen = `/?track=${encodeURIComponent(track.key)}`;
  const details = [track.album, track.genre, track.language].filter(Boolean).map(escapeHtml).join(" · ");
  const artistLine = track.artistSlug
    ? `<a href="/a/${escapeHtml(track.artistSlug)}">${escapeHtml(track.artist)}</a>`
    : escapeHtml(track.artist);
  return page({
    title: `${track.title} — ${track.artist} | MrMusify`,
    description: `Écoute « ${track.title} » de ${track.artist} sur MrMusify, les voix et la musique de Mauritanie.`,
    canonical: `${base}/t/${track.file}`,
    image: cover,
    type: track.category === "music" ? "music.song" : "website",
    body: `<section class="share-card">
  ${track.releaseId ? `<img class="share-cover" src="/api/public/cover/${escapeHtml(track.releaseId)}" alt="">` : `<div class="share-cover share-cover-empty" aria-hidden="true">♫</div>`}
  <p class="share-kicker">${escapeHtml(CATEGORIES[track.category].toUpperCase())}</p>
  <h1>${escapeHtml(track.title)}</h1>
  <p class="share-artist">${artistLine}</p>
  ${details ? `<p class="share-meta">${details}</p>` : ""}
  <div class="share-player">
    <audio controls preload="none" data-preview="${PREVIEW_SECONDS}" src="/api/public/preview/${escapeHtml(track.file)}"></audio>
    <p class="share-note" data-preview-note>Extrait de ${PREVIEW_SECONDS} secondes.</p>
  </div>
  <a class="share-cta" href="${listen}">Écouter en entier sur MrMusify</a>
  <p class="share-small">Gratuit. Crée ton compte en quelques secondes, avec Google ou ton e-mail.</p>
</section>`
  });
}

async function artistPage(env, url, slug, { publishedStudioTracks }) {
  if (!SLUG.test(slug) || !env.DB) return notFound(env, url);
  const artist = await env.DB.prepare(`SELECT id, slug, display_name, biography, city, ${ARTIST_LINKS.map(link => link.column).join(", ")}, verified FROM artists WHERE slug = ?`)
    .bind(slug).first();
  if (!artist) return notFound(env, url);
  const { results } = await env.DB.prepare(
    `SELECT t.r2_key, t.title, al.title AS album, al.id AS release_id, al.cover_key
       FROM tracks t JOIN albums al ON al.id = t.album_id
      WHERE al.artist_id = ? AND al.status = 'published'
      ORDER BY al.published_at DESC, t.track_number ASC LIMIT 50`
  ).bind(artist.id).all();
  // Same rule as the catalogue: only files whose release is published.
  const published = await publishedStudioTracks(env, results.map(row => row.r2_key));
  const tracks = results.filter(row => published.has(row.r2_key));
  const base = origin(env, url);
  const coverRow = tracks.find(row => row.cover_key);
  const image = coverRow ? `${base}/api/public/cover/${coverRow.release_id}` : `${base}/og-default.jpg`;
  const links = ARTIST_LINKS.map(link => ({ label: link.label, href: artist[link.column] })).filter(link => /^https:\/\//.test(link.href || ""));
  const where = [artist.city, "Mauritanie"].filter(Boolean).join(", ");
  return page({
    title: `${artist.display_name} | MrMusify`,
    description: artist.biography ? artist.biography.slice(0, 180) : `Écoute ${artist.display_name} sur MrMusify, la musique de Mauritanie.`,
    canonical: `${base}/a/${artist.slug}`,
    image,
    body: `<section class="share-card">
  <div class="share-avatar" aria-hidden="true">${escapeHtml(artist.display_name.slice(0, 1).toUpperCase())}</div>
  <p class="share-kicker">ARTISTE${artist.verified === 1 ? " · VÉRIFIÉ ✓" : ""}</p>
  <h1>${escapeHtml(artist.display_name)}</h1>
  <p class="share-meta">${escapeHtml(where)}</p>
  ${artist.biography ? `<p class="share-bio">${escapeHtml(artist.biography)}</p>` : ""}
  ${tracks.length ? `<ol class="share-tracks">${tracks.map(row => `<li><a href="/t/${escapeHtml(row.r2_key.slice("tracks/".length))}"><strong>${escapeHtml(row.title)}</strong><small>${escapeHtml(row.album || "")}</small></a></li>`).join("")}</ol>` : `<p class="share-note">Les premiers morceaux arrivent bientôt.</p>`}
  ${links.length ? `<p class="share-links">${links.map(link => `<a href="${escapeHtml(link.href)}" rel="noopener nofollow" target="_blank">${escapeHtml(link.label)}</a>`).join("")}</p>` : ""}
  <a class="share-cta" href="/">Écouter sur MrMusify</a>
  <p class="share-small">Gratuit. Crée ton compte en quelques secondes, avec Google ou ton e-mail.</p>
</section>`
  });
}

/** Public routes, served before the sign-in wall. Returns null when not ours. */
export async function handleShare(request, env, url, helpers) {
  if (!["GET", "HEAD"].includes(request.method)) return null;
  const path = url.pathname;
  let match;
  if ((match = /^\/t\/([^/]+)$/.exec(path))) {
    const track = await publicTrack(env, match[1], helpers);
    return track ? trackPage(env, url, track) : notFound(env, url);
  }
  if ((match = /^\/a\/([^/]+)$/.exec(path))) return artistPage(env, url, match[1], helpers);
  if ((match = /^\/api\/public\/preview\/([^/]+)$/.exec(path))) {
    const track = await publicTrack(env, match[1], helpers);
    return track ? servePreview(request, env, track) : json({ error: "Fichier introuvable." }, 404);
  }
  if ((match = /^\/api\/public\/cover\/([^/]+)$/.exec(path))) return publicCover(env, match[1]);
  return null;
}
