import { json, errorResponse } from "./server/http.js";
import { audioUrl, checkAudioUpload, extensionFor, serveAudioObject } from "./server/audio.js";
import { handleAuth, accountsEnabled, registrationOpen, getSession } from "./server/auth.js";
import { handleStudio, publishDueReleases } from "./server/studio.js";
import { handleAdmin, requireUploadToken, metadataHeader } from "./server/admin.js";
import { handleMonetisation, runPayoutCycle } from "./server/monetisation.js";
import { handleDistribution } from "./server/distribution.js";
import { handlePayouts } from "./server/payouts.js";
import { handleShare } from "./server/share.js";
import { category, storedCategory } from "./server/categories.js";

function safeKey(key) {
  return key.startsWith("tracks/") && !key.includes("..") && !key.startsWith("/");
}

function validSocialUrl(value, allowedHosts) {
  if (!value) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username && !url.password &&
      allowedHosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Looks up the public data of studio-uploaded objects in D1.
 * Only tracks whose release is published are returned. Any D1 failure
 * returns an empty map, so unpublished audio is never exposed (fail closed).
 */
async function publishedStudioTracks(env, keys) {
  const published = new Map();
  if (!keys.length || !env.DB) return published;
  try {
    // D1 accepts at most 100 bound parameters per query.
    for (let offset = 0; offset < keys.length; offset += 90) {
      const chunk = keys.slice(offset, offset + 90);
      const { results } = await env.DB.prepare(
        `SELECT t.r2_key, t.title, t.genre, t.language, t.track_number, t.explicit_content, t.duration_seconds,
                ar.slug AS artist_slug,
                al.title AS album, al.published_at, al.id AS release_id, al.cover_key, al.category,
                ar.display_name, ar.city, ar.biography, ar.instagram_url, ar.youtube_url, ar.verified
           FROM tracks t
           JOIN albums al ON al.id = t.album_id
           JOIN artists ar ON ar.id = al.artist_id
          WHERE al.status = 'published' AND t.r2_key IN (${chunk.map(() => "?").join(", ")})`
      ).bind(...chunk).all();
      for (const row of results) published.set(row.r2_key, row);
    }
  } catch {
    console.error("Studio catalogue lookup failed");
    return new Map();
  }
  return published;
}

async function isPublishedStudioKey(env, key) {
  const published = await publishedStudioTracks(env, [key]);
  return published.has(key);
}

async function listTracks(url, env) {
  const cursor = url.searchParams.get("cursor") || undefined;
  const listed = await env.MUSIC_STORE.list({ prefix: "tracks/", limit: 1000, cursor });
  // R2 list entries do not reliably include custom metadata; read each
  // object's headers so the catalogue can display the title and artist.
  // Keep metadata lookups bounded: a full 1,000-object R2 page must not
  // fan out 1,000 simultaneous HEAD requests from a single catalogue call.
  const entries = [];
  const batchSize = 40;
  for (let offset = 0; offset < listed.objects.length; offset += batchSize) {
    const batch = listed.objects.slice(offset, offset + batchSize);
    entries.push(...await Promise.all(batch.map(async object => {
      const stored = await env.MUSIC_STORE.head(object.key);
      return { object, stored, metadata: stored?.customMetadata || object.customMetadata || {} };
    })));
  }
  const studioKeys = entries.filter(entry => entry.metadata.source === "studio").map(entry => entry.object.key);
  const studio = await publishedStudioTracks(env, studioKeys);

  const tracks = [];
  for (const { object, stored, metadata } of entries) {
    const contentType = stored?.httpMetadata?.contentType || object.httpMetadata?.contentType || "audio/mpeg";
    if (metadata.source === "studio") {
      // Studio uploads appear only once their release is published; their
      // public details always come from D1 so profile edits stay in sync.
      const row = studio.get(object.key);
      if (!row) continue;
      tracks.push({
        key: object.key,
        title: row.title,
        artist: row.display_name,
        genre: row.genre || "Non classé",
        album: row.album || "",
        coverUrl: row.cover_key ? `/api/covers/${row.release_id}` : "",
        category: storedCategory(row.category),
        releaseId: row.release_id,
        language: row.language || "",
        artistCity: row.city || "",
        artistBio: row.biography || "",
        artistInstagram: row.instagram_url || "",
        artistYoutube: row.youtube_url || "",
        source: "studio",
        artistVerified: row.verified === 1,
        trackNumber: row.track_number,
        explicit: row.explicit_content === 1,
        contentType,
        size: object.size,
        uploaded: row.published_at ? row.published_at.replace(" ", "T") + "Z" : object.uploaded,
        url: audioUrl(object.key)
      });
      continue;
    }
    tracks.push({
      key: object.key,
      title: metadata.title || object.key.split("/").pop(),
      artist: metadata.artist || "Artiste mauritanien",
      genre: metadata.genre || "Non classé",
      album: metadata.album || "",
      category: storedCategory(metadata.category),
      language: metadata.language || "",
      artistCity: metadata.artistCity || "",
      artistBio: metadata.artistBio || "",
      artistInstagram: metadata.artistInstagram || "",
      artistYoutube: metadata.artistYoutube || "",
      source: "admin",
      contentType,
      size: object.size,
      uploaded: object.uploaded,
      url: audioUrl(object.key)
    });
  }
  return json({ tracks, truncated: listed.truncated, cursor: listed.truncated ? listed.cursor : null });
}

async function adminUpload(request, env) {
  await requireUploadToken(request, env);

  const audio = checkAudioUpload(request);
  if (audio.error) return audio.error;

  const title = metadataHeader(request, "X-Track-Title", 160);
  const artist = metadataHeader(request, "X-Track-Artist", 120);
  const genre = metadataHeader(request, "X-Track-Genre", 60);
  const album = metadataHeader(request, "X-Track-Album", 120);
  const language = metadataHeader(request, "X-Track-Language", 40);
  const artistCity = metadataHeader(request, "X-Artist-City", 80);
  const artistBio = metadataHeader(request, "X-Artist-Bio", 500);
  const artistInstagram = metadataHeader(request, "X-Artist-Instagram", 300);
  const artistYoutube = metadataHeader(request, "X-Artist-YouTube", 300);
  const trackCategory = category(metadataHeader(request, "X-Track-Category", 20) || "music");
  if (!title || !artist) {
    return json({ error: "Le titre et le nom de l'artiste sont obligatoires." }, 400);
  }
  if (!validSocialUrl(artistInstagram, ["instagram.com", "www.instagram.com"]) ||
      !validSocialUrl(artistYoutube, ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"])) {
    return json({ error: "Utilise un lien HTTPS officiel Instagram pour Instagram et YouTube pour YouTube." }, 400);
  }

  const key = `tracks/${crypto.randomUUID()}.${extensionFor(audio.contentType)}`;
  await env.MUSIC_STORE.put(key, request.body, {
    httpMetadata: { contentType: audio.contentType, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: { title, artist, genre, album, language, category: trackCategory, artistCity, artistBio, artistInstagram, artistYoutube }
  });
  return json({ ok: true, key, url: audioUrl(key) }, 201);
}

async function publicAudio(request, env, url) {
  let key;
  try {
    key = url.pathname.slice("/api/audio/".length).split("/").map(decodeURIComponent).join("/");
  } catch {
    return json({ error: "Adresse du fichier invalide." }, 400);
  }
  if (!safeKey(key)) return json({ error: "Fichier introuvable." }, 404);

  const object = await env.MUSIC_STORE.head(key);
  if (!object) return json({ error: "Fichier introuvable." }, 404);
  if (object.customMetadata?.source === "studio" && !(await isPublishedStudioKey(env, key))) {
    // Drafts, scheduled and archived releases are never publicly playable.
    return json({ error: "Fichier introuvable." }, 404);
  }
  return serveAudioObject(request, env, key, object, {
    // Studio releases can be archived later: keep their public cache short.
    cacheControl: object.customMetadata?.source === "studio" ? "public, max-age=300" : "public, max-age=31536000, immutable"
  });
}

async function health(env) {
  let d1Connected = false;
  if (env.DB) {
    try {
      const result = await env.DB.prepare("SELECT 1 AS ok").first();
      d1Connected = result?.ok === 1;
    } catch {
      d1Connected = false;
    }
  }
  return json({
    ok: true,
    service: "MrMusify",
    r2Configured: Boolean(env.MUSIC_STORE),
    d1Configured: Boolean(env.DB),
    d1Connected,
    accountsEnabled: accountsEnabled(env),
    registrationOpen: registrationOpen(env)
  });
}

async function route(request, env, url) {
  if (url.pathname === "/api/health" && request.method === "GET") return health(env);

  const authResponse = await handleAuth(request, env, url);
  if (authResponse) return authResponse;

  // Share-page extract (30 s) and published covers: open to visitors.
  if (url.pathname.startsWith("/api/public/")) {
    const shared = await handleShare(request, env, url, { publishedStudioTracks });
    return shared || json({ error: "Route API introuvable." }, 404);
  }

  // Members only: once accounts are on, every other API route (catalogue,
  // audio, ads, Studio, admin) needs a signed-in, verified account.
  if (accountsEnabled(env) && !(await getSession(request, env))) {
    return json({ error: "Connecte-toi pour accéder à MrMusify.", loginRequired: true }, 401);
  }

  if (!env.MUSIC_STORE) {
    return json({ error: "Le stockage audio n'est pas configuré." }, 503);
  }

  const payoutsResponse = await handlePayouts(request, env, url);
  if (payoutsResponse) return payoutsResponse;
  const distributionResponse = await handleDistribution(request, env, url);
  if (distributionResponse) return distributionResponse;

  const studioResponse = await handleStudio(request, env, url);
  if (studioResponse) return studioResponse;

  const adminResponse = await handleAdmin(request, env, url, { safeKey });
  if (adminResponse) return adminResponse;

  const monetisationResponse = await handleMonetisation(request, env, url);
  if (monetisationResponse) return monetisationResponse;

  if (url.pathname === "/api/tracks" && request.method === "GET") return listTracks(url, env);
  if (url.pathname === "/api/upload" && request.method === "POST") return adminUpload(request, env);
  if (url.pathname.startsWith("/api/audio/") && ["GET", "HEAD"].includes(request.method)) {
    return publicAudio(request, env, url);
  }
  return json({ error: "Route API introuvable." }, 404);
}

// Applied to API responses; public/_headers sets the same ones (plus the
// page's Content-Security-Policy) on the app and its static files.
const API_SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"
};

function withSecurityHeaders(response) {
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(API_SECURITY_HEADERS)) {
    if (!secured.headers.has(name)) secured.headers.set(name, value);
  }
  return secured;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname.startsWith("www.") && (request.method === "GET" || request.method === "HEAD")) {
      url.hostname = url.hostname.slice(4);
      return Response.redirect(url.toString(), 301);
    }
    if (/^\/[ta]\//.test(url.pathname)) {
      // Public share pages (see wrangler.jsonc run_worker_first).
      try {
        const shared = await handleShare(request, env, url, { publishedStudioTracks });
        if (shared) return withSecurityHeaders(shared);
      } catch (error) {
        return withSecurityHeaders(errorResponse(error));
      }
    }
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    try {
      return withSecurityHeaders(await route(request, env, url));
    } catch (error) {
      return withSecurityHeaders(errorResponse(error));
    }
  },

  // Cron trigger (see wrangler.jsonc): publishes scheduled releases when due
  // and sends the monthly "artists to pay" list and its reminder.
  async scheduled(event, env, ctx) {
    if (!accountsEnabled(env)) return;
    ctx.waitUntil(publishDueReleases(env).catch(() => console.error("Scheduled publication failed")));
    ctx.waitUntil(runPayoutCycle(env).catch(() => console.error("Payout cycle failed")));
  }
};

