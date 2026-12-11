// Distribution to external platforms (YouTube Music, Spotify, Apple Music...).
// Artists prepare a release (cover, credits, codes) and ask for distribution;
// an admin validates it, sends it to the distribution partner and records the
// store links. Until a partner API is plugged in, delivery is done by hand
// from the package exported here.
import { HttpError, json, readJson, assertSameOrigin, sqlNow, text, httpsUrl, assertId } from "./http.js";
import { requireUser, audit } from "./auth.js";
import { rateLimit } from "./ratelimit.js";
import { emailConfigured, sendEmail, appOrigin } from "./email.js";
import { requireUploadToken } from "./admin.js";
import { loadRelease, requireOwner, normalizeIsrc, releaseJson, trackJson, ARTIST_LINKS } from "./studio.js";

export const PLATFORMS = [
  { id: "youtube", label: "YouTube Music et Content ID" },
  { id: "spotify", label: "Spotify" },
  { id: "apple", label: "Apple Music et iTunes" },
  { id: "deezer", label: "Deezer" },
  { id: "amazon", label: "Amazon Music" },
  { id: "tiktok", label: "TikTok et Instagram" },
  { id: "boomplay", label: "Boomplay" },
  { id: "audiomack", label: "Audiomack" }
];
const PLATFORM_IDS = new Set(PLATFORMS.map(platform => platform.id));
const ACTIVE = ["pending", "approved", "delivered", "live"];
const LOSSLESS = new Set(["audio/wav", "audio/flac"]);
const COVER_TYPES = { "image/jpeg": "jpg", "image/png": "png" };
const COVER_MAX_BYTES = 15 * 1024 * 1024;
const COVER_MIN = 1400;
const COVER_DISTRIBUTION = 3000;
const UPC_PATTERN = /^\d{12,13}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TRANSITIONS = {
  pending: ["approved", "rejected"],
  approved: ["delivered", "rejected"],
  delivered: ["live", "rejected"],
  live: ["live"],
  rejected: [],
  cancelled: []
};
export const STATUS_LABELS = {
  pending: "En attente de validation",
  approved: "Validée, en préparation",
  delivered: "Envoyée aux plateformes",
  live: "En ligne",
  rejected: "Refusée",
  cancelled: "Annulée"
};

// ---------- images ----------

/** Width and height of a PNG or JPEG, or null. */
export function imageSize(bytes, contentType) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (contentType === "image/png") {
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 24 || signature.some((value, index) => bytes[index] !== value)) return null;
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (contentType === "image/jpeg") {
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue; }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
      const length = view.getUint16(offset + 2);
      const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isFrame) return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      offset += 2 + length;
    }
  }
  return null;
}

async function readBody(request, maxBytes) {
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError(413, "Image trop lourde (15 Mo maximum).");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "Aucune image reçue.");
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) throw new HttpError(413, "Image trop lourde (15 Mo maximum).");
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.byteLength; }
  return bytes;
}

// ---------- shared ----------

async function activeRequest(env, releaseId) {
  return env.DB.prepare(
    `SELECT * FROM distribution_requests WHERE release_id = ? AND status IN ('pending', 'approved', 'delivered', 'live')`
  ).bind(releaseId).first();
}

async function latestRequest(env, releaseId) {
  return env.DB.prepare(
    "SELECT * FROM distribution_requests WHERE release_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1"
  ).bind(releaseId).first();
}

function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function requestJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    releaseId: row.release_id,
    status: row.status,
    statusLabel: STATUS_LABELS[row.status],
    platforms: parseJson(row.platforms, []),
    note: row.admin_note,
    partnerReference: row.partner_reference,
    links: parseJson(row.links, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function assertEditable(env, release) {
  if (await activeRequest(env, release.id)) {
    throw new HttpError(409, "Une demande de distribution est en cours : ces informations sont verrouillées.");
  }
}

async function releaseTracks(env, releaseId) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM tracks WHERE album_id = ? ORDER BY track_number IS NULL, track_number, created_at"
  ).bind(releaseId).all();
  return results;
}

function distributionTrackJson(row) {
  return { ...trackJson(row), songwriters: row.songwriters, producers: row.producers, lossless: LOSSLESS.has(row.audio_content_type) };
}

function distributionReleaseJson(row) {
  return {
    ...releaseJson(row),
    phonographicLine: row.phonographic_line,
    cover: row.cover_key ? { url: `/api/studio/releases/${row.id}/cover`, width: row.cover_width, height: row.cover_height } : null
  };
}

/** What a release still needs before it can be sent to the platforms. */
export function checklist(release, tracks) {
  const coverOk = Boolean(release.cover_key) && release.cover_width >= COVER_DISTRIBUTION && release.cover_width === release.cover_height;
  return [
    { id: "published", ok: ["published", "scheduled"].includes(release.status), label: "Sortie publiée ou programmée sur MrMusify", hint: "Publie d'abord ta sortie : elle est alors verrouillée." },
    { id: "cover", ok: coverOk, label: "Pochette carrée d'au moins 3000 × 3000 pixels (JPG ou PNG)", hint: release.cover_key ? `Ta pochette fait ${release.cover_width} × ${release.cover_height} pixels.` : "Ajoute une pochette." },
    { id: "tracks", ok: tracks.length > 0, label: "Au moins un morceau", hint: "" },
    { id: "lossless", ok: tracks.length > 0 && tracks.every(track => LOSSLESS.has(track.audio_content_type)), label: "Morceaux en qualité studio (WAV ou FLAC)", hint: "Les plateformes refusent le MP3 : envoie tes morceaux en WAV ou FLAC." },
    { id: "credits", ok: tracks.length > 0 && tracks.every(track => track.songwriters.trim()), label: "Auteurs et compositeurs renseignés pour chaque morceau", hint: "Spotify et Apple Music exigent le nom réel des auteurs-compositeurs." },
    { id: "rights", ok: Boolean(release.copyright_line.trim() && release.phonographic_line.trim()), label: "Mentions © (pochette, textes) et ℗ (enregistrement)", hint: "Par exemple « © 2026 Noura Mint Seymali » et « ℗ 2026 Noura Mint Seymali »." },
    { id: "date", ok: Boolean(release.release_date || release.published_at), label: "Date de sortie", hint: "Indique la date de sortie originale." }
  ];
}

/** The artist's public links, as distributors ask for them for YouTube Content ID. */
async function artistPresence(env, artistId) {
  const row = await env.DB.prepare(`SELECT ${ARTIST_LINKS.map(link => link.column).join(", ")} FROM artists WHERE id = ?`).bind(artistId).first();
  const links = ARTIST_LINKS.map(link => ({ id: link.key, label: link.label, url: row?.[link.column] || "", social: Boolean(link.social), store: Boolean(link.store) }));
  const filled = links.filter(link => link.url);
  return {
    links,
    filled: filled.length,
    total: links.length,
    social: filled.filter(link => link.social).length,
    youtube: Boolean(row?.youtube_url)
  };
}

async function notifyOwners(env, row, status) {
  if (!emailConfigured(env)) return;
  const { results } = await env.DB.prepare(
    `SELECT u.email, u.display_name, al.title FROM artist_memberships m
       JOIN users u ON u.id = m.user_id JOIN albums al ON al.id = ?
      WHERE m.artist_id = ? AND m.role = 'owner' AND u.status = 'active'`
  ).bind(row.release_id, row.artist_id).all();
  const messages = {
    approved: "a été validée par MrMusify. Nous la préparons pour les plateformes.",
    delivered: "a été envoyée aux plateformes. Elle sera en ligne d'ici quelques jours.",
    live: "est en ligne sur les plateformes. Retrouve les liens dans ton Studio.",
    rejected: "n'a pas pu être acceptée pour la distribution. Le motif est indiqué dans ton Studio."
  };
  for (const owner of results) {
    try {
      await sendEmail(env, {
        to: owner.email,
        subject: `Distribution de « ${owner.title} » : ${STATUS_LABELS[status].toLowerCase()} — MrMusify`,
        intro: `Bonjour ${owner.display_name}, ta sortie « ${owner.title} » ${messages[status]}`,
        actionLabel: "Ouvrir mon Studio",
        actionUrl: `${appOrigin(env)}/`,
        outro: "Tu reçois cet e-mail parce que tu gères ce profil d'artiste sur MrMusify."
      });
    } catch {
      console.error("Distribution email delivery failed");
    }
  }
}

// ---------- artist routes ----------

async function getDistribution(request, env, releaseId) {
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  const tracks = await releaseTracks(env, releaseId);
  const items = checklist(release, tracks);
  return json({
    release: distributionReleaseJson(release),
    tracks: tracks.map(distributionTrackJson),
    platforms: PLATFORMS,
    checklist: items,
    ready: items.every(item => item.ok),
    canRequest: release.role === "owner",
    presence: await artistPresence(env, release.artist_id),
    request: requestJson(await latestRequest(env, releaseId))
  });
}

async function uploadCover(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  await assertEditable(env, release);
  await rateLimit(env, `cover:user:${user.id}`, 30, 3600);
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!COVER_TYPES[contentType]) throw new HttpError(415, "La pochette doit être une image JPG ou PNG.");
  const bytes = await readBody(request, COVER_MAX_BYTES);
  const size = imageSize(bytes, contentType);
  if (!size) throw new HttpError(400, "Image illisible : envoie un fichier JPG ou PNG valide.");
  if (size.width !== size.height) throw new HttpError(400, `La pochette doit être carrée (la tienne fait ${size.width} × ${size.height}).`);
  if (size.width < COVER_MIN) throw new HttpError(400, `La pochette doit faire au moins ${COVER_MIN} × ${COVER_MIN} pixels (3000 × 3000 pour la distribution).`);
  const key = `covers/${releaseId}-${crypto.randomUUID()}.${COVER_TYPES[contentType]}`;
  await env.MUSIC_STORE.put(key, bytes, {
    httpMetadata: { contentType, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: { source: "cover", releaseId }
  });
  await env.DB.prepare(
    "UPDATE albums SET cover_key = ?, cover_content_type = ?, cover_width = ?, cover_height = ?, updated_at = ? WHERE id = ?"
  ).bind(key, contentType, size.width, size.height, sqlNow(), releaseId).run();
  if (release.cover_key && release.cover_key !== key) await env.MUSIC_STORE.delete(release.cover_key);
  await audit(env, user.id, "release.cover", "release", releaseId);
  return getDistribution(request, env, releaseId);
}

export async function serveCover(env, release, cacheControl) {
  if (!release?.cover_key) return json({ error: "Pochette introuvable." }, 404);
  const object = await env.MUSIC_STORE.get(release.cover_key);
  if (!object) return json({ error: "Pochette introuvable." }, 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": release.cover_content_type || "image/jpeg",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox"
    }
  });
}

async function memberCover(request, env, releaseId) {
  const { user } = await requireUser(request, env);
  return serveCover(env, await loadRelease(env, releaseId, user.id), "private, no-store");
}

/** Cover of a published release, for the catalogue (members only, like all of the API). */
async function catalogueCover(request, env, releaseId) {
  assertId(releaseId);
  const release = await env.DB.prepare("SELECT cover_key, cover_content_type FROM albums WHERE id = ? AND status = 'published'").bind(releaseId).first();
  return serveCover(env, release, "private, max-age=3600");
}

async function updateReleaseInfo(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  await assertEditable(env, release);
  const body = await readJson(request, ["copyrightLine", "phonographicLine", "upc", "releaseDate"]);
  const fields = {};
  if (body.copyrightLine !== undefined) fields.copyright_line = text(body.copyrightLine, { field: "mention ©", max: 200 });
  if (body.phonographicLine !== undefined) fields.phonographic_line = text(body.phonographicLine, { field: "mention ℗", max: 200 });
  if (body.upc !== undefined) {
    const upc = text(body.upc, { field: "UPC", max: 13 });
    if (upc && !UPC_PATTERN.test(upc)) throw new HttpError(400, "Code UPC invalide (12 ou 13 chiffres).");
    fields.upc = upc;
  }
  if (body.releaseDate !== undefined) {
    const date = text(body.releaseDate, { field: "date de sortie", max: 10 });
    if (date && !DATE_PATTERN.test(date)) throw new HttpError(400, "Date de sortie invalide.");
    fields.release_date = date || null;
  }
  const names = Object.keys(fields);
  if (names.length) {
    await env.DB.prepare(`UPDATE albums SET ${names.map(name => `${name} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...names.map(name => fields[name]), sqlNow(), releaseId).run();
    await audit(env, user.id, "release.distribution_info", "release", releaseId);
  }
  return getDistribution(request, env, releaseId);
}

async function updateTrackCredits(request, env, trackId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  assertId(trackId);
  const track = await env.DB.prepare("SELECT id, album_id, isrc FROM tracks WHERE id = ?").bind(trackId).first();
  if (!track?.album_id) throw new HttpError(404, "Morceau introuvable.");
  const release = await loadRelease(env, track.album_id, user.id);
  await assertEditable(env, release);
  const body = await readJson(request, ["songwriters", "producers", "isrc"]);
  const fields = {};
  if (body.songwriters !== undefined) fields.songwriters = text(body.songwriters, { field: "auteurs-compositeurs", max: 400 });
  if (body.producers !== undefined) fields.producers = text(body.producers, { field: "producteurs", max: 400 });
  if (body.isrc !== undefined) {
    fields.isrc = normalizeIsrc(body.isrc);
    if (fields.isrc && fields.isrc !== track.isrc) {
      const taken = await env.DB.prepare("SELECT 1 AS taken FROM tracks WHERE isrc = ? AND id <> ?").bind(fields.isrc, trackId).first();
      if (taken) throw new HttpError(409, "Ce code ISRC est déjà utilisé par un autre morceau.");
    }
  }
  const names = Object.keys(fields);
  if (names.length) {
    await env.DB.prepare(`UPDATE tracks SET ${names.map(name => `${name} = ?`).join(", ")} WHERE id = ?`)
      .bind(...names.map(name => fields[name]), trackId).run();
    await audit(env, user.id, "track.credits", "track", trackId);
  }
  return getDistribution(request, env, track.album_id);
}

async function requestDistribution(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  await requireOwner(env, release.artist_id, user.id);
  await rateLimit(env, `distribution:user:${user.id}`, 10, 3600);
  const body = await readJson(request, ["platforms", "rightsConfirmed"]);
  if (body.rightsConfirmed !== true) {
    throw new HttpError(400, "Confirme que tu détiens tous les droits sur cette sortie.");
  }
  const platforms = Array.isArray(body.platforms) ? [...new Set(body.platforms)] : [];
  if (!platforms.length || !platforms.every(platform => PLATFORM_IDS.has(platform))) {
    throw new HttpError(400, "Choisis au moins une plateforme.");
  }
  if (await activeRequest(env, releaseId)) throw new HttpError(409, "Une demande de distribution est déjà en cours pour cette sortie.");
  const tracks = await releaseTracks(env, releaseId);
  const missing = checklist(release, tracks).filter(item => !item.ok);
  if (missing.length) throw new HttpError(409, `Sortie incomplète : ${missing.map(item => item.label.toLowerCase()).join(" ; ")}.`);
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      `INSERT INTO distribution_requests (id, release_id, artist_id, requested_by_user_id, platforms, rights_confirmed_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(id, releaseId, release.artist_id, user.id, JSON.stringify(platforms), sqlNow()).run();
  } catch (error) {
    if (/UNIQUE|constraint/i.test(String(error?.message))) throw new HttpError(409, "Une demande de distribution est déjà en cours pour cette sortie.");
    throw error;
  }
  await audit(env, user.id, "distribution.request", "release", releaseId);
  const response = await getDistribution(request, env, releaseId);
  return new Response(response.body, { status: 201, headers: response.headers });
}

async function cancelDistribution(request, env, releaseId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  const release = await loadRelease(env, releaseId, user.id);
  await requireOwner(env, release.artist_id, user.id);
  const result = await env.DB.prepare(
    "UPDATE distribution_requests SET status = 'cancelled', updated_at = ? WHERE release_id = ? AND status = 'pending'"
  ).bind(sqlNow(), releaseId).run();
  if (!result.meta?.changes) throw new HttpError(409, "Seule une demande encore en attente peut être annulée.");
  await audit(env, user.id, "distribution.cancel", "release", releaseId);
  return getDistribution(request, env, releaseId);
}

// ---------- admin routes ----------

async function adminList(request, env, url) {
  await requireUploadToken(request, env);
  const status = url.searchParams.get("status") || "";
  if (status && !STATUS_LABELS[status]) throw new HttpError(400, "Statut inconnu.");
  const { results } = await env.DB.prepare(
    `SELECT d.*, al.title AS release_title, al.release_type, al.cover_key, ar.display_name AS artist_name,
            (SELECT COUNT(*) FROM tracks t WHERE t.album_id = al.id) AS track_count
       FROM distribution_requests d
       JOIN albums al ON al.id = d.release_id JOIN artists ar ON ar.id = d.artist_id
      WHERE (? = '' OR d.status = ?)
      ORDER BY CASE d.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 WHEN 'delivered' THEN 2 ELSE 3 END, d.created_at DESC
      LIMIT 200`
  ).bind(status, status).all();
  return json({
    platforms: PLATFORMS,
    statuses: STATUS_LABELS,
    requests: results.map(row => ({
      ...requestJson(row),
      releaseTitle: row.release_title,
      releaseType: row.release_type,
      artistName: row.artist_name,
      trackCount: row.track_count,
      hasCover: Boolean(row.cover_key)
    }))
  });
}

async function adminRequest(env, id) {
  assertId(id);
  const row = await env.DB.prepare("SELECT * FROM distribution_requests WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "Demande introuvable.");
  return row;
}

async function adminUpdate(request, env, id) {
  await requireUploadToken(request, env);
  const row = await adminRequest(env, id);
  const body = await readJson(request, ["status", "note", "partnerReference", "links"]);
  const fields = {};
  if (body.status !== undefined && body.status !== row.status) {
    if (!TRANSITIONS[row.status]?.includes(body.status)) {
      throw new HttpError(409, `Passage impossible de « ${STATUS_LABELS[row.status]} » à « ${STATUS_LABELS[body.status] || body.status} ».`);
    }
    fields.status = body.status;
  }
  if (body.note !== undefined) fields.admin_note = text(body.note, { field: "note", max: 1000, multiline: true });
  if ((fields.status || row.status) === "rejected" && !(fields.admin_note ?? row.admin_note).trim()) {
    throw new HttpError(400, "Indique à l'artiste le motif du refus.");
  }
  if (body.partnerReference !== undefined) fields.partner_reference = text(body.partnerReference, { field: "référence partenaire", max: 120 });
  if (body.links !== undefined) {
    if (!body.links || typeof body.links !== "object" || Array.isArray(body.links)) throw new HttpError(400, "Liens invalides.");
    const links = {};
    for (const [platform, value] of Object.entries(body.links)) {
      if (!PLATFORM_IDS.has(platform)) throw new HttpError(400, `Plateforme inconnue : ${platform}.`);
      const link = httpsUrl(value, { field: `lien ${platform}` });
      if (link) links[platform] = link;
    }
    fields.links = JSON.stringify(links);
  }
  const names = Object.keys(fields);
  if (names.length) {
    await env.DB.prepare(`UPDATE distribution_requests SET ${names.map(name => `${name} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...names.map(name => fields[name]), sqlNow(), id).run();
  }
  if (fields.status && fields.status !== row.status) await notifyOwners(env, row, fields.status);
  return json({ request: requestJson(await adminRequest(env, id)) });
}

/** Everything the partner needs, as one JSON document (DDEX-like). */
async function adminPackage(request, env, id) {
  await requireUploadToken(request, env);
  const row = await adminRequest(env, id);
  const release = await env.DB.prepare(
    "SELECT al.*, ar.display_name AS artist_name FROM albums al JOIN artists ar ON ar.id = al.artist_id WHERE al.id = ?"
  ).bind(row.release_id).first();
  const tracks = await releaseTracks(env, row.release_id);
  const presence = await artistPresence(env, row.artist_id);
  return json({
    request: requestJson(row),
    artistLinks: Object.fromEntries(presence.links.filter(link => link.url).map(link => [link.label, link.url])),
    release: {
      title: release.title,
      artist: release.artist_name,
      type: release.release_type,
      upc: release.upc,
      releaseDate: release.release_date || String(release.published_at || "").slice(0, 10),
      copyright: release.copyright_line,
      phonographic: release.phonographic_line,
      description: release.description,
      cover: release.cover_key ? { file: `/api/admin/distribution/${id}/file?part=cover`, width: release.cover_width, height: release.cover_height, contentType: release.cover_content_type } : null
    },
    tracks: tracks.map(track => ({
      number: track.track_number,
      title: track.title,
      isrc: track.isrc,
      genre: track.genre,
      language: track.language,
      explicit: track.explicit_content === 1,
      songwriters: track.songwriters,
      producers: track.producers,
      contentType: track.audio_content_type,
      size: track.audio_size,
      file: `/api/admin/distribution/${id}/file?part=track&id=${track.id}`
    }))
  }, 200, { "Content-Disposition": `attachment; filename="distribution-${id}.json"` });
}

async function adminFile(request, env, id, url) {
  await requireUploadToken(request, env);
  const row = await adminRequest(env, id);
  let key;
  if (url.searchParams.get("part") === "cover") {
    key = (await env.DB.prepare("SELECT cover_key FROM albums WHERE id = ?").bind(row.release_id).first())?.cover_key;
  } else {
    const trackId = assertId(url.searchParams.get("id") || "");
    key = (await env.DB.prepare("SELECT r2_key FROM tracks WHERE id = ? AND album_id = ?").bind(trackId, row.release_id).first())?.r2_key;
  }
  const object = key ? await env.MUSIC_STORE.get(key) : null;
  if (!object) return json({ error: "Fichier introuvable." }, 404);
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${key.split("/").pop()}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

// ---------- routing ----------

const ROUTES = [
  ["GET", /^\/api\/studio\/releases\/([^/]+)\/distribution$/, getDistribution],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/distribution$/, requestDistribution],
  ["POST", /^\/api\/studio\/releases\/([^/]+)\/distribution\/cancel$/, cancelDistribution],
  ["PATCH", /^\/api\/studio\/releases\/([^/]+)\/distribution-info$/, updateReleaseInfo],
  ["PUT", /^\/api\/studio\/releases\/([^/]+)\/cover$/, uploadCover],
  ["GET", /^\/api\/studio\/releases\/([^/]+)\/cover$/, memberCover],
  ["PATCH", /^\/api\/studio\/tracks\/([^/]+)\/credits$/, updateTrackCredits],
  ["GET", /^\/api\/covers\/([^/]+)$/, catalogueCover],
  ["GET", /^\/api\/admin\/distribution$/, (request, env, _id, url) => adminList(request, env, url)],
  ["PATCH", /^\/api\/admin\/distribution\/([^/]+)$/, adminUpdate],
  ["GET", /^\/api\/admin\/distribution\/([^/]+)\/package$/, adminPackage],
  ["GET", /^\/api\/admin\/distribution\/([^/]+)\/file$/, (request, env, id, url) => adminFile(request, env, id, url)]
];

export async function handleDistribution(request, env, url) {
  for (const [method, pattern, handler] of ROUTES) {
    const match = url.pathname.match(pattern);
    if (match && request.method === method) {
      if (!env.DB) throw new HttpError(503, "La base de données n'est pas configurée.");
      return handler(request, env, match[1], url);
    }
  }
  return null;
}
