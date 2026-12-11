// Artist workspace (/api/studio/*) and platform administration (/api/admin/*).
// Every route checks the signed-in user's membership in D1 on the server.
import {
  HttpError, json, readJson, assertSameOrigin, clientIp, sqlNow, toSqlDate, text, httpsUrl,
  INSTAGRAM_HOSTS, YOUTUBE_HOSTS, assertId, slugify
} from "./http.js";
import { requireUser, audit, normalizeEmail } from "./auth.js";
import { artistEarnings } from "./monetisation.js";
import { rateLimit } from "./ratelimit.js";
import { randomToken, hashToken, isWellFormedToken } from "./crypto.js";
import { emailConfigured, sendEmail, appOrigin } from "./email.js";
import { checkAudioUpload, extensionFor, serveAudioObject } from "./audio.js";
import { category, storedCategory } from "./categories.js";

const RELEASE_TYPES = ["single", "ep", "album", "compilation"];
const RELEASE_LIMITS = {
  single: { min: 1, max: 3, label: "Un single" },
  ep: { min: 2, max: 10, label: "Un EP" },
  album: { min: 2, max: 60, label: "Un album" },
  compilation: { min: 2, max: 100, label: "Une compilation" }
};
// Podcasts, sketches, sermons and poems come as one piece or as a series of
// episodes: an "album" of such content is a series and may hold a single one.
const SERIES_LIMITS = {
  single: { min: 1, max: 3, label: "Un contenu unique" },
  ep: { min: 1, max: 10, label: "Une mini-série" },
  album: { min: 1, max: 500, label: "Une série" },
  compilation: { min: 1, max: 500, label: "Une compilation" }
};

export function releaseLimits(release) {
  const table = storedCategory(release.category) === "music" ? RELEASE_LIMITS : SERIES_LIMITS;
  return table[release.release_type] || table.album;
}
const INVITE_MS = 7 * 86400 * 1000;
const ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
const UPC_PATTERN = /^\d{12,13}$/;

// ---------- authorization helpers ----------

async function membership(env, artistId, userId) {
  assertId(artistId);
  const row = await env.DB.prepare(
    "SELECT role FROM artist_memberships WHERE artist_id = ? AND user_id = ?"
  ).bind(artistId, userId).first();
  // Unknown artist and missing membership look identical: no information leak.
  if (!row) throw new HttpError(404, "Artiste introuvable.");
  return row.role;
}

export async function requireOwner(env, artistId, userId) {
  const role = await membership(env, artistId, userId);
  if (role !== "owner") throw new HttpError(403, "Seul un propriétaire du profil peut faire cette action.");
  return role;
}

export async function loadRelease(env, releaseId, userId) {
  assertId(releaseId);
  const release = await env.DB.prepare(
    `SELECT al.*, m.role FROM albums al
       JOIN artist_memberships m ON m.artist_id = al.artist_id AND m.user_id = ?
      WHERE al.id = ?`
  ).bind(userId, releaseId).first();
  if (!release) throw new HttpError(404, "Sortie introuvable.");
  return release;
}

async function loadTrack(env, trackId, userId) {
  assertId(trackId);
  const track = await env.DB.prepare(
    `SELECT t.*, al.status AS release_status, al.artist_id AS release_artist_id FROM tracks t
       JOIN albums al ON al.id = t.album_id
       JOIN artist_memberships m ON m.artist_id = al.artist_id AND m.user_id = ?
      WHERE t.id = ?`
  ).bind(userId, trackId).first();
  if (!track) throw new HttpError(404, "Morceau introuvable.");
  return track;
}

function assertDraft(release) {
  if (release.status !== "draft") {
    throw new HttpError(409, "Seul un brouillon peut être modifié. Repasse la sortie en brouillon d'abord.");
  }
}

// ---------- serializers ----------

function artistJson(row) {
  return {
    id: row.id,
    displayName: row.display_name,
    slug: row.slug,
    biography: row.biography,
    city: row.city,
    country: row.country,
    primaryLanguage: row.primary_language,
    ...Object.fromEntries(ARTIST_LINKS.map(link => [link.key, row[link.column] || ""])),
    verified: row.verified === 1,
    role: row.role,
    profileUpdatedAt: row.profile_updated_at
  };
}

export function releaseJson(row) {
  return {
    id: row.id,
    artistId: row.artist_id,
    title: row.title,
    releaseType: row.release_type,
    category: storedCategory(row.category),
    status: row.status,
    description: row.description,
    releaseDate: row.release_date,
    scheduledAt: row.scheduled_at,
    publishedAt: row.published_at,
    upc: row.upc,
    copyrightLine: row.copyright_line,
    updatedAt: row.updated_at,
    trackCount: row.track_count ?? undefined
  };
}

export function trackJson(row) {
  return {
    id: row.id,
    title: row.title,
    genre: row.genre,
    language: row.language,
    trackNumber: row.track_number,
    isrc: row.isrc,
    explicitContent: row.explicit_content === 1,
    audioSize: row.audio_size,
    audioContentType: row.audio_content_type,
    previewUrl: `/api/studio/tracks/${row.id}/audio`
  };
}

// ---------- input parsing ----------

function artistFields(body, { requireName }) {
  const fields = {};
  if (requireName || body.displayName !== undefined) fields.display_name = text(body.displayName, { field: "nom d'artiste", min: 2, max: 120, required: true });
  if (body.biography !== undefined) fields.biography = text(body.biography, { field: "biographie", max: 1500, multiline: true });
  if (body.city !== undefined) fields.city = text(body.city, { field: "ville", max: 80 });
  if (body.primaryLanguage !== undefined) fields.primary_language = text(body.primaryLanguage, { field: "langue principale", max: 40 });
  for (const link of ARTIST_LINKS) {
    if (body[link.key] !== undefined) fields[link.column] = httpsUrl(body[link.key], { field: link.label, hosts: link.hosts });
  }
  return fields;
}

/**
 * Public links of an artist profile. Distributors check them before approving
 * a label for YouTube Content ID, so they also go in the distribution package.
 */
export const ARTIST_LINKS = [
  { key: "websiteUrl", column: "website_url", label: "Site web", hosts: null },
  { key: "youtubeUrl", column: "youtube_url", label: "YouTube", hosts: YOUTUBE_HOSTS, social: true },
  { key: "instagramUrl", column: "instagram_url", label: "Instagram", hosts: INSTAGRAM_HOSTS, social: true },
  { key: "tiktokUrl", column: "tiktok_url", label: "TikTok", hosts: ["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com"], social: true },
  { key: "facebookUrl", column: "facebook_url", label: "Facebook", hosts: ["facebook.com", "www.facebook.com", "m.facebook.com", "fb.com"], social: true },
  { key: "spotifyUrl", column: "spotify_url", label: "Spotify", hosts: ["open.spotify.com"], store: true },
  { key: "appleMusicUrl", column: "apple_music_url", label: "Apple Music", hosts: ["music.apple.com"], store: true },
  { key: "audiomackUrl", column: "audiomack_url", label: "Audiomack", hosts: ["audiomack.com", "www.audiomack.com"], store: true },
  { key: "boomplayUrl", column: "boomplay_url", label: "Boomplay", hosts: ["boomplay.com", "www.boomplay.com"], store: true }
];

const ARTIST_BODY_FIELDS = ["displayName", "biography", "city", "primaryLanguage", ...ARTIST_LINKS.map(link => link.key)];
const RELEASE_BODY_FIELDS = ["title", "releaseType", "category", "description", "releaseDate", "upc", "copyrightLine"];
const TRACK_BODY_FIELDS = ["title", "genre", "language", "trackNumber", "isrc", "explicitContent"];

function releaseFields(body, { requireTitle }) {
  const fields = {};
  if (requireTitle || body.title !== undefined) fields.title = text(body.title, { field: "titre", min: 1, max: 160, required: true });
  if (requireTitle || body.releaseType !== undefined) {
    if (!RELEASE_TYPES.includes(body.releaseType)) throw new HttpError(400, "Type de sortie invalide (single, ep, album ou compilation).");
    fields.release_type = body.releaseType;
  }
  if (body.category !== undefined) fields.category = category(body.category);
  if (body.description !== undefined) fields.description = text(body.description, { field: "description", max: 1500, multiline: true });
  if (body.releaseDate !== undefined) {
    const value = text(body.releaseDate, { field: "date de sortie", max: 10 });
    if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) throw new HttpError(400, "Date de sortie invalide (AAAA-MM-JJ).");
    fields.release_date = value || null;
  }
  if (body.upc !== undefined) {
    const value = text(body.upc, { field: "UPC", max: 13 });
    if (value && !UPC_PATTERN.test(value)) throw new HttpError(400, "Le code UPC doit contenir 12 ou 13 chiffres.");
    fields.upc = value;
  }
  if (body.copyrightLine !== undefined) fields.copyright_line = text(body.copyrightLine, { field: "mention de copyright", max: 200 });
  return fields;
}

export function normalizeIsrc(value) {
  const isrc = text(value, { field: "ISRC", max: 15 }).replace(/-/g, "").toUpperCase();
  if (isrc && !ISRC_PATTERN.test(isrc)) throw new HttpError(400, "Code ISRC invalide (exemple : FR-AB1-24-00001).");
  return isrc;
}

function trackNumber(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 500) throw new HttpError(400, "Numéro de piste invalide.");
  return number;
}

function trackFields(body) {
  const fields = {};
  if (body.title !== undefined) fields.title = text(body.title, { field: "titre", min: 1, max: 160, required: true });
  if (body.genre !== undefined) fields.genre = text(body.genre, { field: "genre", max: 60 });
  if (body.language !== undefined) fields.language = text(body.language, { field: "langue", max: 40 });
  if (body.trackNumber !== undefined) fields.track_number = trackNumber(body.trackNumber);
  if (body.isrc !== undefined) fields.isrc = normalizeIsrc(body.isrc);
  if (body.explicitContent !== undefined) {
    if (typeof body.explicitContent !== "boolean") throw new HttpError(400, "Le champ « contenu explicite » doit être vrai ou faux.");
    fields.explicit_content = body.explicitContent ? 1 : 0;
  }
  return fields;
}

function updateStatement(env, table, fields, extra, whereSql, whereValues) {
  const entries = Object.entries({ ...fields, ...extra });
  const sql = `UPDATE ${table} SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE ${whereSql}`;
  return env.DB.prepare(sql).bind(...entries.map(([, value]) => value), ...whereValues);
}

async function runConstrained(statement, conflictMessage) {
  try {
    return await statement.run();
  } catch (error) {
    if (/UNIQUE|constraint/i.test(String(error?.message))) throw new HttpError(409, conflictMessage);
    throw error;
  }
}

// ---------- artists ----------

async function listArtists(request, env) {
  const { user } = await requireUser(request, env);
  const { results } = await env.DB.prepare(
    `SELECT ar.*, m.role FROM artist_memberships m JOIN artists ar ON ar.id = m.artist_id
      WHERE m.user_id = ? ORDER BY ar.display_name COLLATE NOCASE`
  ).bind(user.id).all();
  return json({ artists: results.map(artistJson) });
}

async function createArtist(request, env) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await rateLimit(env, `artist-create:user:${user.id}`, 5, 86400);
  const fields = artistFields(await readJson(request, ARTIST_BODY_FIELDS), { requireName: true });
  const id = crypto.randomUUID();
  const slug = `${slugify(fields.display_name)}-${id.slice(0, 8)}`;
  const columns = { id, slug, ...fields, profile_updated_at: sqlNow() };
  const names = Object.keys(columns);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO artists (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).bind(...Object.values(columns)),
    env.DB.prepare("INSERT INTO artist_memberships (artist_id, user_id, role) VALUES (?, ?, 'owner')").bind(id, user.id)
  ]);
  await audit(env, user.id, "artist.create", "artist", id);
  const artist = await env.DB.prepare("SELECT *, 'owner' AS role FROM artists WHERE id = ?").bind(id).first();
  return json({ artist: artistJson(artist) }, 201);
}

async function getArtist(request, env, artistId) {
  const { user } = await requireUser(request, env);
  const role = await membership(env, artistId, user.id);
  const artist = await env.DB.prepare("SELECT *, ? AS role FROM artists WHERE id = ?").bind(role, artistId).first();
  const { results: members } = await env.DB.prepare(
    `SELECT u.id, u.display_name, u.email, m.role FROM artist_memberships m JOIN users u ON u.id = m.user_id
      WHERE m.artist_id = ? ORDER BY m.role DESC, u.display_name COLLATE NOCASE`
  ).bind(artistId).all();
  const verification = await env.DB.prepare(
    "SELECT status, submitted_at, reviewed_at, review_note FROM artist_verification_requests WHERE artist_id = ? ORDER BY submitted_at DESC LIMIT 1"
  ).bind(artistId).first();
  let invitations = [];
  if (role === "owner") {
    ({ results: invitations } = await env.DB.prepare(
      `SELECT id, email, role, created_at, expires_at FROM artist_invites
        WHERE artist_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`
    ).bind(artistId, sqlNow()).all());
  }
  return json({
    artist: artistJson(artist),
    members: members.map(member => ({
      userId: member.id,
      displayName: member.display_name,
      // Only owners see team members' email addresses.
      email: role === "owner" || member.id === user.id ? member.email : undefined,
      role: member.role,
      isYou: member.id === user.id
    })),
    invitations: invitations.map(invite => ({ id: invite.id, email: invite.email, role: invite.role, expiresAt: invite.expires_at })),
    verification: verification ? {
      status: verification.status,
      submittedAt: verification.submitted_at,
      reviewedAt: verification.reviewed_at,
      reviewNote: verification.review_note
    } : null
  });
}

async function updateArtist(request, env, artistId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await membership(env, artistId, user.id);
  const fields = artistFields(await readJson(request, ARTIST_BODY_FIELDS), { requireName: false });
  if (!Object.keys(fields).length) throw new HttpError(400, "Aucune modification envoyée.");
  if (fields.display_name) {
    const current = await env.DB.prepare("SELECT display_name, verified FROM artists WHERE id = ?").bind(artistId).first();
    // A verified name cannot be changed by the artist: it would let a verified badge be reused.
    if (current.verified === 1 && current.display_name !== fields.display_name) {
      throw new HttpError(409, "Le nom d'un profil vérifié ne peut être changé que par l'équipe MrMusify.");
    }
  }
  const now = sqlNow();
  await updateStatement(env, "artists", fields, { updated_at: now, profile_updated_at: now }, "id = ?", [artistId]).run();
  await audit(env, user.id, "artist.update", "artist", artistId);
  return getArtist(request, env, artistId);
}

// ---------- listens and ad earnings ----------

async function getArtistEarnings(request, env, artistId) {
  const { user } = await requireUser(request, env);
  await membership(env, artistId, user.id);
  return json(await artistEarnings(env, artistId));
}

// ---------- releases ----------

async function listReleases(request, env, artistId) {
  const { user } = await requireUser(request, env);
  await membership(env, artistId, user.id);
  const { results } = await env.DB.prepare(
    `SELECT al.*, (SELECT COUNT(*) FROM tracks t WHERE t.album_id = al.id) AS track_count
       FROM albums al WHERE al.artist_id = ? ORDER BY al.updated_at DESC`
  ).bind(artistId).all();
  return json({ releases: results.map(releaseJson) });
}

async function createRelease(request, env, artistId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await membership(env, artistId, user.id);
  await rateLimit(env, `release-create:user:${user.id}`, 30, 86400);
  const fields = releaseFields(await readJson(request, RELEASE_BODY_FIELDS), { requireTitle: true });
  const id = crypto.randomUUID();
  const columns = { id, artist_id: artistId, slug: `${slugify(fields.title)}-${id.slice(0, 8)}`, ...fields, status: "draft", updated_at: sqlNow() };
  const names = Object.keys(columns);
  await env.DB.prepare(`INSERT INTO albums (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).bind(...Object.values(columns)).run();
  await audit(env, user.id, "release.create", "album", id);
  return getRelease(request, env, id, 201);
}

async function getRelease(request, env, releaseId, status = 200) {
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  const { results } = await env.DB.prepare(
    "SELECT * FROM tracks WHERE album_id = ? ORDER BY track_number IS NULL, track_number, created_at"
  ).bind(releaseId).all();
  return json({ release: releaseJson({ ...release, track_count: results.length }), tracks: results.map(trackJson) }, status);
}

async function updateRelease(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  assertDraft(release);
  const fields = releaseFields(await readJson(request, RELEASE_BODY_FIELDS), { requireTitle: false });
  if (!Object.keys(fields).length) throw new HttpError(400, "Aucune modification envoyée.");
  const result = await updateStatement(env, "albums", fields, { updated_at: sqlNow() }, "id = ? AND status = 'draft'", [releaseId]).run();
  if (!result.meta?.changes) throw new HttpError(409, "La sortie a changé d'état entre-temps. Recharge la page.");
  await audit(env, user.id, "release.update", "album", releaseId);
  return getRelease(request, env, releaseId);
}

async function deleteRelease(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  assertDraft(release);
  const { results: tracks } = await env.DB.prepare("SELECT id, r2_key FROM tracks WHERE album_id = ?").bind(releaseId).all();
  const deleted = await env.DB.prepare("DELETE FROM albums WHERE id = ? AND status = 'draft' RETURNING id").bind(releaseId).first();
  if (!deleted) throw new HttpError(409, "La sortie a changé d'état entre-temps. Recharge la page.");
  // Tracks are detached (ON DELETE SET NULL); remove the unpublished rows and audio.
  if (tracks.length) {
    await env.DB.batch(tracks.map(track => env.DB.prepare("DELETE FROM tracks WHERE id = ?").bind(track.id)));
    await Promise.all(tracks.map(track => env.MUSIC_STORE.delete(track.r2_key)));
  }
  await audit(env, user.id, "release.delete_draft", "album", releaseId);
  return json({ ok: true });
}

async function validateForPublication(env, release) {
  const { results: tracks } = await env.DB.prepare(
    "SELECT id, title, track_number, audio_size, r2_key FROM tracks WHERE album_id = ? ORDER BY track_number"
  ).bind(release.id).all();
  const limits = releaseLimits(release);
  if (tracks.length < limits.min) throw new HttpError(400, `${limits.label} doit contenir au moins ${limits.min} morceau${limits.min > 1 ? "x" : ""}.`);
  if (tracks.length > limits.max) throw new HttpError(400, `${limits.label} ne peut pas dépasser ${limits.max} morceaux.`);
  const numbers = tracks.map(track => track.track_number);
  const expected = tracks.map((_, index) => index + 1);
  if (numbers.some((number, index) => number !== expected[index])) {
    throw new HttpError(400, "Les numéros de piste doivent se suivre sans trou ni doublon : 1, 2, 3…");
  }
  for (const track of tracks) {
    if (!track.title) throw new HttpError(400, "Chaque morceau doit avoir un titre.");
    if (!track.audio_size) throw new HttpError(400, `Le fichier audio du morceau « ${track.title} » est manquant.`);
  }
  if (!release.title) throw new HttpError(400, "La sortie doit avoir un titre.");
  // Every audio object must exist in R2 before going public.
  const heads = await Promise.all(tracks.map(track => env.MUSIC_STORE.head(track.r2_key)));
  if (heads.some(head => !head)) throw new HttpError(400, "Un fichier audio est introuvable dans le stockage. Renvoie-le avant de publier.");
}

async function submitRelease(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const body = await readJson(request, ["publishAt"]);
  const release = await loadRelease(env, releaseId, user.id);
  assertDraft(release);
  let publishAt = null;
  if (body.publishAt !== undefined && body.publishAt !== null && body.publishAt !== "") {
    const date = new Date(typeof body.publishAt === "string" ? body.publishAt : NaN);
    if (Number.isNaN(date.getTime())) throw new HttpError(400, "Date de publication invalide.");
    if (date.getTime() <= Date.now() + 60 * 1000) throw new HttpError(400, "La date de publication programmée doit être dans le futur.");
    if (date.getTime() > Date.now() + 366 * 86400 * 1000) throw new HttpError(400, "Une sortie ne peut pas être programmée à plus d'un an.");
    publishAt = toSqlDate(date);
  }
  await validateForPublication(env, release);
  const now = sqlNow();
  const updated = publishAt
    ? await env.DB.prepare("UPDATE albums SET status = 'scheduled', scheduled_at = ?, updated_at = ? WHERE id = ? AND status = 'draft' RETURNING id")
      .bind(publishAt, now, releaseId).first()
    : await env.DB.prepare("UPDATE albums SET status = 'published', published_at = ?, scheduled_at = NULL, release_date = COALESCE(release_date, ?), updated_at = ? WHERE id = ? AND status = 'draft' RETURNING id")
      .bind(now, now.slice(0, 10), now, releaseId).first();
  if (!updated) throw new HttpError(409, "La sortie a changé d'état entre-temps. Recharge la page.");
  await audit(env, user.id, publishAt ? "release.schedule" : "release.publish", "album", releaseId);
  return getRelease(request, env, releaseId);
}

async function transition(request, env, releaseId, from, to, action, extraSql = "") {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  if (release.status !== from) throw new HttpError(409, "Cette action n'est pas possible dans l'état actuel de la sortie.");
  const updated = await env.DB.prepare(
    `UPDATE albums SET status = ?, updated_at = ?${extraSql} WHERE id = ? AND status = ? RETURNING id`
  ).bind(to, sqlNow(), releaseId, from).first();
  if (!updated) throw new HttpError(409, "La sortie a changé d'état entre-temps. Recharge la page.");
  await audit(env, user.id, action, "album", releaseId);
  return getRelease(request, env, releaseId);
}

/** Publishes scheduled releases that are due. Safe to run concurrently. */
export async function publishDueReleases(env) {
  if (!env.DB) return 0;
  const now = sqlNow();
  const { results } = await env.DB.prepare(
    `UPDATE albums SET status = 'published', published_at = scheduled_at, release_date = COALESCE(release_date, substr(scheduled_at, 1, 10)), updated_at = ?
      WHERE status = 'scheduled' AND scheduled_at <= ? RETURNING id`
  ).bind(now, now).all();
  for (const row of results) await audit(env, null, "release.publish_scheduled", "album", row.id);
  return results.length;
}

// ---------- tracks ----------

function rawHeader(request, name) {
  const value = request.headers.get(name) || "";
  if (request.headers.get("X-Metadata-Encoding") !== "uri") return value;
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "Métadonnées du morceau mal encodées.");
  }
}

function headerText(request, name, options) {
  return text(rawHeader(request, name), options);
}

async function uploadTrack(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  assertDraft(release);
  await rateLimit(env, `upload:user:${user.id}`, 40, 3600);
  const audio = checkAudioUpload(request);
  if (audio.error) return audio.error;
  const title = headerText(request, "X-Track-Title", { field: "titre", min: 1, max: 160, required: true });
  const genre = headerText(request, "X-Track-Genre", { field: "genre", max: 60 });
  const language = headerText(request, "X-Track-Language", { field: "langue", max: 40 });
  const isrc = normalizeIsrc(rawHeader(request, "X-Track-Isrc"));
  const explicit = request.headers.get("X-Track-Explicit") === "true" ? 1 : 0;
  const next = await env.DB.prepare("SELECT COALESCE(MAX(track_number), 0) + 1 AS next FROM tracks WHERE album_id = ?").bind(releaseId).first();
  const number = request.headers.get("X-Track-Number") ? trackNumber(request.headers.get("X-Track-Number")) : next.next;
  if (isrc) {
    const taken = await env.DB.prepare("SELECT 1 AS taken FROM tracks WHERE isrc = ?").bind(isrc).first();
    if (taken) throw new HttpError(409, "Ce code ISRC est déjà utilisé par un autre morceau.");
  }
  const id = crypto.randomUUID();
  const key = `tracks/${id}.${extensionFor(audio.contentType)}`;
  // `source: studio` tells the public catalogue to show this object only once
  // its release is published in D1 (see src/worker.js).
  await env.MUSIC_STORE.put(key, request.body, {
    httpMetadata: { contentType: audio.contentType, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: { source: "studio", trackId: id }
  });
  try {
    await env.DB.prepare(
      `INSERT INTO tracks (id, artist_id, album_id, r2_key, title, genre, language, track_number, isrc, explicit_content, is_published, audio_size, audio_content_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(id, release.artist_id, releaseId, key, title, genre, language, number, isrc, explicit, audio.size, audio.contentType).run();
  } catch (error) {
    await env.MUSIC_STORE.delete(key);
    if (/UNIQUE|constraint/i.test(String(error?.message))) throw new HttpError(409, "Ce code ISRC est déjà utilisé par un autre morceau.");
    throw error;
  }
  await audit(env, user.id, "track.upload", "track", id);
  const row = await env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(id).first();
  return json({ track: trackJson(row) }, 201);
}

async function updateTrack(request, env, trackId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const track = await loadTrack(env, trackId, user.id);
  if (track.release_status !== "draft") throw new HttpError(409, "Seuls les morceaux d'un brouillon peuvent être modifiés.");
  const fields = trackFields(await readJson(request, TRACK_BODY_FIELDS));
  if (!Object.keys(fields).length) throw new HttpError(400, "Aucune modification envoyée.");
  await runConstrained(updateStatement(env, "tracks", fields, {}, "id = ?", [trackId]), "Ce code ISRC est déjà utilisé par un autre morceau.");
  await env.DB.prepare("UPDATE albums SET updated_at = ? WHERE id = ?").bind(sqlNow(), track.album_id).run();
  await audit(env, user.id, "track.update", "track", trackId);
  const row = await env.DB.prepare("SELECT * FROM tracks WHERE id = ?").bind(trackId).first();
  return json({ track: trackJson(row) });
}

async function deleteTrack(request, env, trackId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const track = await loadTrack(env, trackId, user.id);
  if (track.release_status !== "draft") throw new HttpError(409, "Seuls les morceaux d'un brouillon peuvent être supprimés.");
  await env.DB.prepare("DELETE FROM tracks WHERE id = ?").bind(trackId).run();
  await env.MUSIC_STORE.delete(track.r2_key);
  // Keep track numbers contiguous after a removal.
  await env.DB.prepare(
    "UPDATE tracks SET track_number = track_number - 1 WHERE album_id = ? AND track_number > ?"
  ).bind(track.album_id, track.track_number ?? 1e9).run();
  await audit(env, user.id, "track.delete", "track", trackId);
  return json({ ok: true });
}

async function trackAudio(request, env, trackId) {
  const { user } = await requireUser(request, env);
  const track = await loadTrack(env, trackId, user.id);
  const object = await env.MUSIC_STORE.head(track.r2_key);
  if (!object) return json({ error: "Fichier introuvable." }, 404);
  return serveAudioObject(request, env, track.r2_key, object, { cacheControl: "private, no-store" });
}

// ---------- team ----------

async function inviteEditor(request, env, artistId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await requireOwner(env, artistId, user.id);
  if (!emailConfigured(env)) throw new HttpError(503, "L'envoi d'e-mails n'est pas encore configuré.");
  await rateLimit(env, `invite:user:${user.id}`, 20, 86400);
  const body = await readJson(request, ["email"]);
  const email = normalizeEmail(body.email);
  const alreadyMember = await env.DB.prepare(
    "SELECT 1 AS member FROM artist_memberships m JOIN users u ON u.id = m.user_id WHERE m.artist_id = ? AND u.email = ?"
  ).bind(artistId, email).first();
  if (alreadyMember) throw new HttpError(409, "Cette personne fait déjà partie de l'équipe.");
  const token = randomToken();
  const id = crypto.randomUUID();
  await env.DB.batch([
    // A new invitation replaces any pending one for the same address.
    env.DB.prepare("UPDATE artist_invites SET revoked_at = ? WHERE artist_id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL").bind(sqlNow(), artistId, email),
    env.DB.prepare(
      "INSERT INTO artist_invites (id, artist_id, invited_by_user_id, email, role, token_hash, expires_at) VALUES (?, ?, ?, ?, 'editor', ?, ?)"
    ).bind(id, artistId, user.id, email, await hashToken(token), sqlNow(INVITE_MS))
  ]);
  const artist = await env.DB.prepare("SELECT display_name FROM artists WHERE id = ?").bind(artistId).first();
  await audit(env, user.id, "artist.invite", "artist", artistId);
  try {
    await sendEmail(env, {
      to: email,
      subject: `Invitation à gérer ${artist.display_name} — MrMusify`,
      intro: `${user.display_name} t'invite à rejoindre l'équipe de « ${artist.display_name} » sur MrMusify en tant qu'éditeur.`,
      actionLabel: "Accepter l'invitation",
      actionUrl: `${appOrigin(env)}/?invitation=${encodeURIComponent(token)}`,
      outro: "Connecte-toi (ou crée ton compte) avec cette adresse e-mail pour accepter. L'invitation expire dans 7 jours."
    });
  } catch {
    throw new HttpError(502, "L'invitation a été créée mais l'e-mail n'a pas pu être envoyé. Réessaie.");
  }
  return json({ ok: true, invitation: { id, email, role: "editor" } }, 201);
}

async function revokeInvitation(request, env, artistId, inviteId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await requireOwner(env, artistId, user.id);
  assertId(inviteId);
  const updated = await env.DB.prepare(
    "UPDATE artist_invites SET revoked_at = ? WHERE id = ? AND artist_id = ? AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id"
  ).bind(sqlNow(), inviteId, artistId).first();
  if (!updated) throw new HttpError(404, "Invitation introuvable.");
  await audit(env, user.id, "artist.invite_revoke", "artist", artistId);
  return json({ ok: true });
}

async function acceptInvitation(request, env) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await rateLimit(env, `invite-accept:ip:${clientIp(request)}`, 20, 900);
  const body = await readJson(request, ["token"]);
  if (!isWellFormedToken(body.token)) throw new HttpError(400, "Cette invitation est invalide, expirée ou déjà utilisée.");
  const now = sqlNow();
  // Atomic one-time use, bound to the signed-in user's verified address.
  const invite = await env.DB.prepare(
    `UPDATE artist_invites SET accepted_at = ?
      WHERE token_hash = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      RETURNING id, artist_id, role`
  ).bind(now, await hashToken(body.token), user.email, now).first();
  if (!invite) throw new HttpError(400, "Cette invitation est invalide, expirée, déjà utilisée ou destinée à une autre adresse e-mail.");
  await env.DB.prepare(
    "INSERT INTO artist_memberships (artist_id, user_id, role) VALUES (?, ?, ?) ON CONFLICT (artist_id, user_id) DO NOTHING"
  ).bind(invite.artist_id, user.id, invite.role).run();
  await audit(env, user.id, "artist.invite_accept", "artist", invite.artist_id);
  return json({ ok: true, artistId: invite.artist_id });
}

async function removeMember(request, env, artistId, memberUserId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const role = await membership(env, artistId, user.id);
  assertId(memberUserId);
  const leavingSelf = memberUserId === user.id;
  if (!leavingSelf && role !== "owner") throw new HttpError(403, "Seul un propriétaire peut retirer un membre de l'équipe.");
  const target = await env.DB.prepare("SELECT role FROM artist_memberships WHERE artist_id = ? AND user_id = ?").bind(artistId, memberUserId).first();
  if (!target) throw new HttpError(404, "Membre introuvable.");
  if (target.role === "owner") {
    // Never leave a profile without an owner (atomic check in the DELETE).
    const removed = await env.DB.prepare(
      `DELETE FROM artist_memberships WHERE artist_id = ? AND user_id = ? AND role = 'owner'
         AND (SELECT COUNT(*) FROM artist_memberships WHERE artist_id = ? AND role = 'owner') > 1 RETURNING user_id`
    ).bind(artistId, memberUserId, artistId).first();
    if (!removed) throw new HttpError(409, "Impossible de retirer le dernier propriétaire du profil.");
  } else {
    await env.DB.prepare("DELETE FROM artist_memberships WHERE artist_id = ? AND user_id = ?").bind(artistId, memberUserId).run();
  }
  await audit(env, user.id, leavingSelf ? "artist.member_leave" : "artist.member_remove", "artist", artistId);
  return json({ ok: true });
}

// ---------- verification ----------

async function requestVerification(request, env, artistId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await membership(env, artistId, user.id);
  await rateLimit(env, `verification:user:${user.id}`, 5, 86400);
  const body = await readJson(request, ["evidenceUrl"]);
  const evidenceUrl = httpsUrl(body.evidenceUrl, { field: "preuve" });
  if (!evidenceUrl) throw new HttpError(400, "Ajoute un lien HTTPS qui prouve ton identité d'artiste (page officielle, presse...).");
  const artist = await env.DB.prepare("SELECT verified FROM artists WHERE id = ?").bind(artistId).first();
  if (artist.verified === 1) throw new HttpError(409, "Ce profil est déjà vérifié.");
  const pending = await env.DB.prepare(
    "SELECT 1 AS pending FROM artist_verification_requests WHERE artist_id = ? AND status = 'pending'"
  ).bind(artistId).first();
  if (pending) throw new HttpError(409, "Une demande de vérification est déjà en cours d'examen.");
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO artist_verification_requests (id, artist_id, submitted_by_user_id, evidence_url) VALUES (?, ?, ?, ?)"
  ).bind(id, artistId, user.id, evidenceUrl).run();
  await audit(env, user.id, "artist.verification_request", "artist", artistId);
  return json({ ok: true, request: { id, status: "pending" } }, 201);
}

async function requireAdmin(request, env) {
  const session = await requireUser(request, env);
  if (session.user.is_platform_admin !== 1) throw new HttpError(403, "Réservé à l'équipe MrMusify.");
  return session;
}

async function listVerificationRequests(request, env) {
  await requireAdmin(request, env);
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.artist_id, r.evidence_url, r.submitted_at, ar.display_name, ar.city, ar.instagram_url, ar.youtube_url, ar.website_url,
            u.display_name AS submitted_by
       FROM artist_verification_requests r
       JOIN artists ar ON ar.id = r.artist_id
       JOIN users u ON u.id = r.submitted_by_user_id
      WHERE r.status = 'pending' ORDER BY r.submitted_at LIMIT 200`
  ).all();
  return json({
    requests: results.map(row => ({
      id: row.id,
      artistId: row.artist_id,
      artistName: row.display_name,
      city: row.city,
      evidenceUrl: row.evidence_url,
      links: [row.website_url, row.instagram_url, row.youtube_url].filter(Boolean),
      submittedBy: row.submitted_by,
      submittedAt: row.submitted_at
    }))
  });
}

async function reviewVerificationRequest(request, env, requestId) {
  assertSameOrigin(request, env);
  const { user } = await requireAdmin(request, env);
  assertId(requestId);
  const body = await readJson(request, ["decision", "note"]);
  if (!["approve", "reject"].includes(body.decision)) throw new HttpError(400, "Décision invalide (approve ou reject).");
  const note = text(body.note, { field: "note", max: 500, multiline: true });
  const status = body.decision === "approve" ? "approved" : "rejected";
  const reviewed = await env.DB.prepare(
    `UPDATE artist_verification_requests SET status = ?, reviewed_by_user_id = ?, reviewed_at = ?, review_note = ?
      WHERE id = ? AND status = 'pending' RETURNING artist_id`
  ).bind(status, user.id, sqlNow(), note, requestId).first();
  if (!reviewed) throw new HttpError(404, "Demande introuvable ou déjà traitée.");
  if (status === "approved") {
    await env.DB.prepare("UPDATE artists SET verified = 1, updated_at = ? WHERE id = ?").bind(sqlNow(), reviewed.artist_id).run();
  }
  await audit(env, user.id, `admin.verification_${status}`, "artist", reviewed.artist_id);
  return json({ ok: true, status });
}

// ---------- router ----------

const ROUTES = [
  ["GET", /^\/api\/studio\/artists$/, listArtists],
  ["POST", /^\/api\/studio\/artists$/, createArtist],
  ["GET", /^\/api\/studio\/artists\/([^/]+)$/, getArtist],
  ["PATCH", /^\/api\/studio\/artists\/([^/]+)$/, updateArtist],
  ["GET", /^\/api\/studio\/artists\/([^/]+)\/releases$/, listReleases],
  ["POST", /^\/api\/studio\/artists\/([^/]+)\/releases$/, createRelease],
  ["POST", /^\/api\/studio\/artists\/([^/]+)\/invitations$/, inviteEditor],
  ["DELETE", /^\/api\/studio\/artists\/([^/]+)\/invitations\/([^/]+)$/, revokeInvitation],
  ["DELETE", /^\/api\/studio\/artists\/([^/]+)\/members\/([^/]+)$/, removeMember],
  ["POST", /^\/api\/studio\/artists\/([^/]+)\/verification-requests$/, requestVerification],
  ["POST", /^\/api\/studio\/invitations\/accept$/, acceptInvitation],
  ["GET", /^\/api\/studio\/releases\/([^/]+)$/, (request, env, id) => getRelease(request, env, id)],
  ["PATCH", /^\/api\/studio\/releases\/([^/]+)$/, updateRelease],
  ["DELETE", /^\/api\/studio\/releases\/([^/]+)$/, deleteRelease],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/tracks$/, uploadTrack],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/submit$/, submitRelease],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/unschedule$/, (request, env, id) => transition(request, env, id, "scheduled", "draft", "release.unschedule", ", scheduled_at = NULL")],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/archive$/, (request, env, id) => transition(request, env, id, "published", "archived", "release.archive")],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/restore$/, (request, env, id) => transition(request, env, id, "archived", "draft", "release.restore", ", published_at = NULL")],
  ["PATCH", /^\/api\/studio\/tracks\/([^/]+)$/, updateTrack],
  ["DELETE", /^\/api\/studio\/tracks\/([^/]+)$/, deleteTrack],
  ["GET", /^\/api\/studio\/tracks\/([^/]+)\/audio$/, trackAudio],
  ["HEAD", /^\/api\/studio\/tracks\/([^/]+)\/audio$/, trackAudio],
  ["GET", /^\/api\/studio\/artists\/([^/]+)\/earnings$/, getArtistEarnings],
  ["GET", /^\/api\/admin\/verification-requests$/, listVerificationRequests],
  ["POST", /^\/api\/admin\/verification-requests\/([^/]+)\/review$/, reviewVerificationRequest]
];

export async function handleStudio(request, env, url) {
  if (!url.pathname.startsWith("/api/studio/") && !url.pathname.startsWith("/api/admin/")) return null;
  let pathMatched = false;
  for (const [method, pattern, handler] of ROUTES) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    pathMatched = true;
    if (method !== request.method) continue;
    return handler(request, env, ...match.slice(1).map(part => { try { return decodeURIComponent(part); } catch { return ""; } }));
  }
  if (pathMatched) return json({ error: "Méthode non autorisée." }, 405);
  return null;
}
