// Catalogue administration protected by the UPLOAD_TOKEN Worker secret.
// The token travels in the Authorization header (never a cookie), so these
// routes are not exposed to cross-site request forgery.
import { HttpError, json, readJson, text, clientIp, assertId, sqlNow } from "./http.js";
import { category, storedCategory } from "./categories.js";
import { rateLimit } from "./ratelimit.js";

const encoder = new TextEncoder();

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

/** Compares SHA-256 digests so the check does not leak the token's length or prefix. */
async function sameSecret(a, b) {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/**
 * Throws unless the request carries `Authorization: Bearer <UPLOAD_TOKEN>`.
 * When D1 is available, attempts are rate limited per IP to slow down guessing.
 */
export async function requireUploadToken(request, env) {
  if (!env.UPLOAD_TOKEN) {
    throw new HttpError(503, "La protection des téléversements n'est pas encore configurée.");
  }
  if (env.DB) await rateLimit(env, `admin-token:${clientIp(request)}`, 120, 600);
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token || !(await sameSecret(token, env.UPLOAD_TOKEN))) {
    throw new HttpError(401, "Accès refusé.");
  }
}

/** Reads an upload metadata header, URI-decoding it when the client says so (non-Latin titles). */
export function metadataHeader(request, name, max) {
  let value = request.headers.get(name) || "";
  if (request.headers.get("X-Metadata-Encoding") === "uri") {
    try {
      value = decodeURIComponent(value);
    } catch {
      throw new HttpError(400, "Métadonnées du morceau mal encodées.");
    }
  }
  return value.trim().slice(0, max);
}

function adminKey(url, safeKey) {
  const key = url.searchParams.get("key") || "";
  if (!safeKey(key)) throw new HttpError(404, "Morceau introuvable.");
  return key;
}

async function adminObject(env, key) {
  const object = await env.MUSIC_STORE.head(key);
  if (!object) throw new HttpError(404, "Morceau introuvable.");
  if (object.customMetadata?.source === "studio") {
    // Studio tracks belong to an artist's release in D1: they are managed from the Studio.
    throw new HttpError(409, "Ce morceau appartient à une sortie du Studio Artiste : gère-le depuis le Studio.");
  }
  return object;
}

const EDITABLE = {
  category: { field: "type de contenu", max: 20, category: true },
  title: { field: "titre", max: 160, required: true },
  artist: { field: "artiste", max: 120, required: true },
  genre: { field: "genre", max: 60 },
  album: { field: "album", max: 120 },
  language: { field: "langue", max: 40 }
};

async function updateTrack(request, env, url, safeKey) {
  const key = adminKey(url, safeKey);
  const body = await readJson(request, Object.keys(EDITABLE));
  const object = await adminObject(env, key);
  const metadata = { ...(object.customMetadata || {}) };
  for (const [name, options] of Object.entries(EDITABLE)) {
    if (body[name] !== undefined) metadata[name] = options.category ? category(body[name]) : text(body[name], options);
  }
  // R2 has no metadata-only update: rewrite the object with its own bytes.
  const current = await env.MUSIC_STORE.get(key);
  if (!current) throw new HttpError(404, "Morceau introuvable.");
  await env.MUSIC_STORE.put(key, current.body, {
    httpMetadata: { contentType: object.httpMetadata?.contentType || "audio/mpeg", cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: metadata
  });
  return json({ ok: true, key, title: metadata.title, artist: metadata.artist, genre: metadata.genre || "", album: metadata.album || "", language: metadata.language || "", category: storedCategory(metadata.category) });
}

async function deleteTrack(env, url, safeKey) {
  const key = adminKey(url, safeKey);
  await adminObject(env, key);
  await env.MUSIC_STORE.delete(key);
  return json({ ok: true, key });
}

// The team can correct the category of a published Studio release (for
// example music filed as religious), so the filters stay trustworthy.
async function updateReleaseCategory(request, env, releaseId) {
  assertId(releaseId);
  const body = await readJson(request, ["category"]);
  const value = category(body.category);
  const updated = await env.DB.prepare("UPDATE albums SET category = ?, updated_at = ? WHERE id = ? RETURNING id")
    .bind(value, sqlNow(), releaseId).first();
  if (!updated) throw new HttpError(404, "Sortie introuvable.");
  return json({ ok: true, releaseId, category: value });
}

/** Routes /api/admin/session, /api/admin/tracks and /api/admin/releases/:id/category. Returns null for other paths. */
export async function handleAdmin(request, env, url, { safeKey }) {
  const releaseCategory = /^\/api\/admin\/releases\/([^/]+)\/category$/.exec(url.pathname);
  if (releaseCategory) {
    if (request.method !== "PATCH") return json({ error: "Méthode non autorisée." }, 405);
    await requireUploadToken(request, env);
    return updateReleaseCategory(request, env, releaseCategory[1]);
  }
  if (url.pathname === "/api/admin/session") {
    if (request.method !== "GET") return json({ error: "Méthode non autorisée." }, 405);
    await requireUploadToken(request, env);
    return json({ ok: true });
  }
  if (url.pathname === "/api/admin/tracks") {
    if (!["PATCH", "DELETE"].includes(request.method)) return json({ error: "Méthode non autorisée." }, 405);
    await requireUploadToken(request, env);
    if (request.method === "PATCH") return updateTrack(request, env, url, safeKey);
    return deleteTrack(env, url, safeKey);
  }
  return null;
}
