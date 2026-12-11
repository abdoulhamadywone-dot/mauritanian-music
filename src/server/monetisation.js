// Monetisation: qualified listens, advertising and ad revenue sharing with artists.
//
// Public flow (no account needed):
//   POST /api/listens/start    {key}     -> ticket for the track being played
//   POST /api/listens/complete {ticket}  -> counts the listen after >= 30 s
//   GET  /api/ads/next?kind=audio|banner&context=<track key> -> ad + ticket
//   POST /api/ads/impression   {ticket}  -> counts the ad, attributed to the track's artist
//   POST /api/ads/click        {ticket}
//   GET  /api/ads/media/ads/<file>       -> ad audio or image
// Admin flow (UPLOAD_TOKEN): campaigns, settings, statistics, revenue report, payouts.
//
// Anti-fraud: every count is checked on the server (elapsed time, single-use
// tickets bound to a pseudonymous device hash, per-device daily caps, rate limits).
import { HttpError, json, readJson, text, httpsUrl, clientIp, assertSameOrigin, assertId } from "./http.js";
import { rateLimit } from "./ratelimit.js";
import { AUDIO_TYPES, extensionFor, serveAudioObject } from "./audio.js";
import { requireUploadToken, metadataHeader } from "./admin.js";
import { notifyPayout, payoutMethodJson } from "./payouts.js";
import { requireUser, audit, normalizeEmail } from "./auth.js";
import { emailConfigured, sendEmail, appOrigin } from "./email.js";

export const LISTEN_MIN_SECONDS = 30;
const AD_AUDIO_MIN_SECONDS = 3;
const TICKET_MAX_AGE_SECONDS = 12 * 3600;
const LISTENS_PER_TRACK_PER_DAY = 3;
const LISTENS_PER_DEVICE_PER_DAY = 500;
const IMPRESSIONS_PER_CAMPAIGN_PER_DAY = 20;
const MAX_AD_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_AD_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const AD_MEDIA_PATTERN = /^ads\/[a-f0-9-]{36}\.[a-z0-9]{2,5}$/;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const DEFAULT_SETTINGS = {
  adsEnabled: true,
  bannersEnabled: true,
  adEveryTracks: 4,
  artistSharePercent: 60,
  payoutMinimumMru: 500
};
const SETTING_RULES = {
  adsEnabled: { type: "boolean" },
  bannersEnabled: { type: "boolean" },
  adEveryTracks: { type: "integer", min: 1, max: 20 },
  artistSharePercent: { type: "integer", min: 0, max: 100 },
  payoutMinimumMru: { type: "integer", min: 0, max: 10_000_000 }
};

// ---------- helpers ----------

const nowSeconds = () => Math.floor(Date.now() / 1000);
const today = () => new Date().toISOString().slice(0, 10);
const round2 = value => Math.round((value + Number.EPSILON) * 100) / 100;

function isTrackKey(key) {
  return typeof key === "string" && key.startsWith("tracks/") && !key.includes("..") && key.length <= 300;
}

export function normaliseArtistName(name) {
  return String(name || "").normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase("fr");
}

async function deviceHash(request, env) {
  const material = `${clientIp(request)}|${request.headers.get("User-Agent") || ""}|${today()}|${env.LISTEN_SALT || "mauritanian-music"}`;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material)));
  return [...bytes.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Increments a per-device daily counter and tells whether it is still within `limit`. */
async function withinDailyCap(env, device, counter, limit) {
  const row = await env.DB.prepare(
    `INSERT INTO device_daily_counters (day, device_hash, counter, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (day, device_hash, counter) DO UPDATE SET count = count + 1
     RETURNING count`
  ).bind(today(), device, counter).first();
  return (row?.count ?? 0) <= limit;
}

async function cleanup(env) {
  if (Math.random() > 0.02) return;
  const old = nowSeconds() - 2 * 86400;
  const oldDay = new Date(Date.now() - 3 * 86400 * 1000).toISOString().slice(0, 10);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM listen_tickets WHERE started_at < ?").bind(old),
    env.DB.prepare("DELETE FROM ad_tickets WHERE served_at < ?").bind(old),
    env.DB.prepare("DELETE FROM device_daily_counters WHERE day < ?").bind(oldDay)
  ]);
}

/**
 * Returns the artist a publicly playable track belongs to, or null when the
 * track does not exist or is not public (unpublished Studio release).
 */
export async function resolveTrack(env, key) {
  if (!isTrackKey(key)) return null;
  const object = await env.MUSIC_STORE.head(key);
  if (!object) return null;
  if (object.customMetadata?.source === "studio") {
    const row = await env.DB.prepare(
      `SELECT ar.id, ar.display_name FROM tracks t
         JOIN albums al ON al.id = t.album_id
         JOIN artists ar ON ar.id = al.artist_id
        WHERE t.r2_key = ? AND al.status = 'published'`
    ).bind(key).first();
    if (!row) return null;
    return { r2Key: key, artistKey: `artist:${row.id}`, artistName: row.display_name };
  }
  const name = (object.customMetadata?.artist || "").trim() || "Artiste mauritanien";
  return { r2Key: key, artistKey: `name:${normaliseArtistName(name)}`, artistName: name };
}

export async function getSettings(env) {
  const settings = { ...DEFAULT_SETTINGS };
  if (!env.DB) return settings;
  const { results } = await env.DB.prepare("SELECT key, value FROM monetisation_settings").all();
  for (const { key, value } of results) {
    const rule = SETTING_RULES[key];
    if (!rule) continue;
    settings[key] = rule.type === "boolean" ? value === "true" : Number(value);
  }
  return settings;
}

function ticketId(body) {
  const value = body.ticket;
  if (typeof value !== "string") throw new HttpError(400, "Ticket manquant.");
  return assertId(value);
}

// ---------- public: configuration and listens ----------

async function publicConfig(env) {
  if (!env.DB) return json({ listensEnabled: false, adsEnabled: false, bannersEnabled: false, adEveryTracks: DEFAULT_SETTINGS.adEveryTracks, listenMinSeconds: LISTEN_MIN_SECONDS });
  const settings = await getSettings(env);
  return json({
    listensEnabled: true,
    adsEnabled: settings.adsEnabled,
    bannersEnabled: settings.bannersEnabled,
    adEveryTracks: settings.adEveryTracks,
    listenMinSeconds: LISTEN_MIN_SECONDS
  });
}

async function startListen(request, env) {
  assertSameOrigin(request, env);
  await rateLimit(env, `listen:${clientIp(request)}`, 300, 3600);
  const body = await readJson(request, ["key"]);
  const track = await resolveTrack(env, body.key);
  if (!track) throw new HttpError(404, "Morceau introuvable.");
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO listen_tickets (id, r2_key, artist_key, artist_name, device_hash, started_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(id, track.r2Key, track.artistKey, track.artistName, await deviceHash(request, env), nowSeconds()).run();
  await cleanup(env);
  return json({ ticket: id, minSeconds: LISTEN_MIN_SECONDS }, 201);
}

async function completeListen(request, env) {
  assertSameOrigin(request, env);
  await rateLimit(env, `listen-done:${clientIp(request)}`, 300, 3600);
  const id = ticketId(await readJson(request, ["ticket"]));
  const device = await deviceHash(request, env);
  const ticket = await env.DB.prepare("SELECT * FROM listen_tickets WHERE id = ?").bind(id).first();
  if (!ticket || ticket.device_hash !== device) throw new HttpError(404, "Écoute introuvable.");
  const elapsed = nowSeconds() - ticket.started_at;
  if (elapsed < LISTEN_MIN_SECONDS) throw new HttpError(409, "Écoute trop courte pour être comptée.");
  if (elapsed > TICKET_MAX_AGE_SECONDS) return json({ counted: false, reason: "expired" });
  // Single use: only the first completion of a ticket can count.
  const claimed = await env.DB.prepare(
    "UPDATE listen_tickets SET completed_at = ? WHERE id = ? AND completed_at IS NULL RETURNING id"
  ).bind(nowSeconds(), id).first();
  if (!claimed) return json({ counted: false, reason: "already-counted" });
  const trackOk = await withinDailyCap(env, device, `listen:${ticket.r2_key}`, LISTENS_PER_TRACK_PER_DAY);
  const deviceOk = await withinDailyCap(env, device, "listens", LISTENS_PER_DEVICE_PER_DAY);
  if (!trackOk || !deviceOk) return json({ counted: false, reason: "daily-cap" });
  await env.DB.prepare(
    `INSERT INTO track_listens_daily (day, r2_key, artist_key, artist_name, listens) VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (day, r2_key) DO UPDATE SET listens = listens + 1, artist_key = excluded.artist_key, artist_name = excluded.artist_name`
  ).bind(today(), ticket.r2_key, ticket.artist_key, ticket.artist_name).run();
  return json({ counted: true });
}

// ---------- public: ads ----------

function adMediaUrl(key) {
  return "/api/ads/media/" + key.split("/").map(encodeURIComponent).join("/");
}

async function nextAd(request, env, url) {
  const kind = url.searchParams.get("kind");
  if (!["audio", "banner"].includes(kind)) throw new HttpError(400, "Type de publicité inconnu.");
  await rateLimit(env, `ads:${clientIp(request)}`, 600, 3600);
  const settings = await getSettings(env);
  if (!settings.adsEnabled || (kind === "banner" && !settings.bannersEnabled)) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  const day = today();
  const campaign = await env.DB.prepare(
    `SELECT * FROM ad_campaigns
      WHERE kind = ? AND status = 'active' AND impressions < target_impressions
        AND (starts_on IS NULL OR starts_on <= ?) AND (ends_on IS NULL OR ends_on >= ?)
      ORDER BY random() LIMIT 1`
  ).bind(kind, day, day).first();
  if (!campaign) return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  const context = url.searchParams.get("context");
  const track = context ? await resolveTrack(env, context) : null;
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO ad_tickets (id, campaign_id, r2_key, artist_key, artist_name, device_hash, served_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, campaign.id, track?.r2Key || "", track?.artistKey || "", track?.artistName || "", await deviceHash(request, env), nowSeconds()).run();
  await cleanup(env);
  return json({
    ticket: id,
    kind: campaign.kind,
    title: campaign.title,
    advertiser: campaign.advertiser,
    mediaUrl: adMediaUrl(campaign.media_key),
    linkUrl: campaign.link_url || ""
  });
}

async function adImpression(request, env) {
  assertSameOrigin(request, env);
  const id = ticketId(await readJson(request, ["ticket"]));
  const device = await deviceHash(request, env);
  const ticket = await env.DB.prepare(
    "SELECT t.*, c.kind FROM ad_tickets t JOIN ad_campaigns c ON c.id = t.campaign_id WHERE t.id = ?"
  ).bind(id).first();
  if (!ticket || ticket.device_hash !== device) throw new HttpError(404, "Publicité introuvable.");
  const elapsed = nowSeconds() - ticket.served_at;
  if (ticket.kind === "audio" && elapsed < AD_AUDIO_MIN_SECONDS) throw new HttpError(409, "Publicité interrompue trop tôt.");
  if (elapsed > TICKET_MAX_AGE_SECONDS) return json({ counted: false, reason: "expired" });
  const claimed = await env.DB.prepare(
    "UPDATE ad_tickets SET counted_at = ? WHERE id = ? AND counted_at IS NULL RETURNING id"
  ).bind(nowSeconds(), id).first();
  if (!claimed) return json({ counted: false, reason: "already-counted" });
  if (!(await withinDailyCap(env, device, `ad:${ticket.campaign_id}`, IMPRESSIONS_PER_CAMPAIGN_PER_DAY))) {
    return json({ counted: false, reason: "daily-cap" });
  }
  // Never bill more impressions than the advertiser bought.
  const campaign = await env.DB.prepare(
    `UPDATE ad_campaigns
        SET impressions = impressions + 1,
            status = CASE WHEN impressions + 1 >= target_impressions THEN 'ended' ELSE status END,
            updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'active' AND impressions < target_impressions
      RETURNING impressions`
  ).bind(ticket.campaign_id).first();
  if (!campaign) return json({ counted: false, reason: "campaign-closed" });
  await env.DB.prepare(
    `INSERT INTO ad_impressions_daily (day, campaign_id, r2_key, artist_key, artist_name, impressions)
     VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT (day, campaign_id, r2_key) DO UPDATE SET impressions = impressions + 1`
  ).bind(today(), ticket.campaign_id, ticket.r2_key, ticket.artist_key, ticket.artist_name).run();
  return json({ counted: true });
}

async function adClick(request, env) {
  assertSameOrigin(request, env);
  const id = ticketId(await readJson(request, ["ticket"]));
  const device = await deviceHash(request, env);
  const ticket = await env.DB.prepare("SELECT * FROM ad_tickets WHERE id = ?").bind(id).first();
  if (!ticket || ticket.device_hash !== device || !ticket.counted_at) throw new HttpError(404, "Publicité introuvable.");
  const claimed = await env.DB.prepare(
    "UPDATE ad_tickets SET clicked_at = ? WHERE id = ? AND clicked_at IS NULL RETURNING id"
  ).bind(nowSeconds(), id).first();
  if (claimed) await env.DB.prepare("UPDATE ad_campaigns SET clicks = clicks + 1 WHERE id = ?").bind(ticket.campaign_id).run();
  return json({ ok: true });
}

async function adMedia(request, env, url) {
  let key;
  try {
    key = url.pathname.slice("/api/ads/media/".length).split("/").map(decodeURIComponent).join("/");
  } catch {
    throw new HttpError(404, "Fichier introuvable.");
  }
  if (!AD_MEDIA_PATTERN.test(key)) throw new HttpError(404, "Fichier introuvable.");
  const object = await env.MUSIC_STORE.head(key);
  if (!object) throw new HttpError(404, "Fichier introuvable.");
  return serveAudioObject(request, env, key, object, { cacheControl: "public, max-age=86400" });
}

// ---------- admin: campaigns ----------

function campaignJson(row) {
  const unitPrice = row.price_mru / row.target_impressions;
  return {
    id: row.id,
    advertiser: row.advertiser,
    title: row.title,
    kind: row.kind,
    mediaUrl: adMediaUrl(row.media_key),
    mediaType: row.media_type,
    linkUrl: row.link_url || "",
    priceMru: row.price_mru,
    targetImpressions: row.target_impressions,
    impressions: row.impressions,
    clicks: row.clicks,
    status: row.status,
    startsOn: row.starts_on || "",
    endsOn: row.ends_on || "",
    earnedMru: round2(row.impressions * unitPrice),
    createdAt: row.created_at
  };
}

function optionalDate(value, field) {
  if (!value) return null;
  if (!DATE_PATTERN.test(value)) throw new HttpError(400, `La date « ${field} » doit être au format AAAA-MM-JJ.`);
  return value;
}

function integerHeader(request, name, field, min, max) {
  const raw = (request.headers.get(name) || "").trim();
  const value = Number(raw);
  if (!raw || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new HttpError(400, `« ${field} » doit être un nombre entier entre ${min} et ${max.toLocaleString("fr-FR")}.`);
  }
  return value;
}

async function listCampaigns(env) {
  const { results } = await env.DB.prepare("SELECT * FROM ad_campaigns ORDER BY created_at DESC").all();
  return json({ campaigns: results.map(campaignJson) });
}

async function createCampaign(request, env) {
  const kind = (request.headers.get("X-Ad-Kind") || "").trim();
  if (!["audio", "banner"].includes(kind)) throw new HttpError(400, "Choisis une publicité audio ou une bannière.");
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const size = Number(request.headers.get("Content-Length"));
  let extension;
  if (kind === "audio") {
    if (!AUDIO_TYPES.has(contentType)) throw new HttpError(415, "Le spot doit être un fichier audio (MP3, M4A, AAC, OGG, WAV, FLAC ou WEBM).");
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_AD_AUDIO_BYTES) throw new HttpError(413, "Le spot audio doit peser moins de 15 Mo.");
    extension = extensionFor(contentType);
  } else {
    extension = IMAGE_TYPES[contentType];
    if (!extension) throw new HttpError(415, "La bannière doit être une image PNG, JPEG, WEBP ou GIF.");
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_AD_IMAGE_BYTES) throw new HttpError(413, "La bannière doit peser moins de 2 Mo.");
  }
  const advertiser = text(metadataHeader(request, "X-Ad-Advertiser", 200), { field: "annonceur", max: 120, required: true });
  const title = text(metadataHeader(request, "X-Ad-Title", 200), { field: "titre de la campagne", max: 120, required: true });
  const linkUrl = httpsUrl(metadataHeader(request, "X-Ad-Link", 400), { field: "lien de l'annonceur", max: 300 }) || null;
  const priceMru = integerHeader(request, "X-Ad-Price", "Prix payé (MRU)", 0, 100_000_000);
  const targetImpressions = integerHeader(request, "X-Ad-Target", "Nombre de diffusions", 1, 10_000_000);
  const startsOn = optionalDate((request.headers.get("X-Ad-Starts") || "").trim(), "début");
  const endsOn = optionalDate((request.headers.get("X-Ad-Ends") || "").trim(), "fin");
  if (startsOn && endsOn && endsOn < startsOn) throw new HttpError(400, "La date de fin doit suivre la date de début.");

  const id = crypto.randomUUID();
  const mediaKey = `ads/${id}.${extension}`;
  await env.MUSIC_STORE.put(mediaKey, request.body, {
    httpMetadata: { contentType, cacheControl: "public, max-age=86400" },
    customMetadata: { source: "ad", campaignId: id }
  });
  await env.DB.prepare(
    `INSERT INTO ad_campaigns (id, advertiser, title, kind, media_key, media_type, link_url, price_mru, target_impressions, starts_on, ends_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, advertiser, title, kind, mediaKey, contentType, linkUrl, priceMru, targetImpressions, startsOn, endsOn).run();
  const row = await env.DB.prepare("SELECT * FROM ad_campaigns WHERE id = ?").bind(id).first();
  return json({ campaign: campaignJson(row) }, 201);
}

async function updateCampaign(request, env, id) {
  assertId(id);
  const body = await readJson(request, ["status", "title", "advertiser", "linkUrl", "endsOn"]);
  const current = await env.DB.prepare("SELECT * FROM ad_campaigns WHERE id = ?").bind(id).first();
  if (!current) throw new HttpError(404, "Campagne introuvable.");
  const next = {
    status: current.status,
    title: current.title,
    advertiser: current.advertiser,
    link_url: current.link_url,
    ends_on: current.ends_on
  };
  if (body.status !== undefined) {
    if (!["active", "paused", "ended"].includes(body.status)) throw new HttpError(400, "Statut inconnu.");
    if (body.status === "active" && current.impressions >= current.target_impressions) {
      throw new HttpError(409, "Toutes les diffusions achetées ont déjà été faites.");
    }
    next.status = body.status;
  }
  if (body.title !== undefined) next.title = text(body.title, { field: "titre de la campagne", max: 120, required: true });
  if (body.advertiser !== undefined) next.advertiser = text(body.advertiser, { field: "annonceur", max: 120, required: true });
  if (body.linkUrl !== undefined) next.link_url = httpsUrl(body.linkUrl, { field: "lien de l'annonceur", max: 300 }) || null;
  if (body.endsOn !== undefined) {
    next.ends_on = optionalDate(body.endsOn, "fin");
    if (next.ends_on && current.starts_on && next.ends_on < current.starts_on) throw new HttpError(400, "La date de fin doit suivre la date de début.");
  }
  await env.DB.prepare(
    `UPDATE ad_campaigns SET status = ?, title = ?, advertiser = ?, link_url = ?, ends_on = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  ).bind(next.status, next.title, next.advertiser, next.link_url, next.ends_on, id).run();
  return json({ campaign: campaignJson(await env.DB.prepare("SELECT * FROM ad_campaigns WHERE id = ?").bind(id).first()) });
}

async function deleteCampaign(env, id) {
  assertId(id);
  const current = await env.DB.prepare("SELECT * FROM ad_campaigns WHERE id = ?").bind(id).first();
  if (!current) throw new HttpError(404, "Campagne introuvable.");
  if (current.impressions > 0) {
    // Billed impressions feed artist revenue: keep them for the accounts.
    throw new HttpError(409, "Cette campagne a déjà été diffusée : termine-la au lieu de la supprimer.");
  }
  await env.DB.prepare("DELETE FROM ad_campaigns WHERE id = ?").bind(id).run();
  await env.MUSIC_STORE.delete(current.media_key);
  return json({ ok: true });
}

// ---------- admin: settings ----------

async function updateSettings(request, env) {
  const body = await readJson(request, Object.keys(SETTING_RULES));
  const statements = [];
  for (const [key, value] of Object.entries(body)) {
    const rule = SETTING_RULES[key];
    if (rule.type === "boolean") {
      if (typeof value !== "boolean") throw new HttpError(400, `Réglage « ${key} » invalide.`);
    } else if (!Number.isSafeInteger(value) || value < rule.min || value > rule.max) {
      throw new HttpError(400, `Le réglage « ${key} » doit être un entier entre ${rule.min} et ${rule.max}.`);
    }
    statements.push(env.DB.prepare(
      `INSERT INTO monetisation_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    ).bind(key, String(value)));
  }
  if (!statements.length) throw new HttpError(400, "Aucun réglage envoyé.");
  await env.DB.batch(statements);
  return json({ settings: await getSettings(env) });
}

// ---------- reports ----------

function monthParam(url) {
  const month = url.searchParams.get("month") || today().slice(0, 7);
  if (!MONTH_PATTERN.test(month)) throw new HttpError(400, "Mois invalide (format AAAA-MM).");
  return month;
}

/** Ad revenue of a month, per artist key (empty key = not attributed to an artist). */
async function revenueByArtist(env, month, artistKey = null) {
  const filter = artistKey === null ? "" : "AND d.artist_key = ?";
  const params = artistKey === null ? [`${month}-%`] : [`${month}-%`, artistKey];
  const { results } = await env.DB.prepare(
    `SELECT d.artist_key, MAX(d.artist_name) AS artist_name,
            SUM(d.impressions) AS impressions,
            SUM(d.impressions * CAST(c.price_mru AS REAL) / c.target_impressions) AS revenue
       FROM ad_impressions_daily d JOIN ad_campaigns c ON c.id = d.campaign_id
      WHERE d.day LIKE ? ${filter}
      GROUP BY d.artist_key`
  ).bind(...params).all();
  return results;
}

async function listensByArtist(env, month, artistKey = null) {
  const filter = artistKey === null ? "" : "AND artist_key = ?";
  const params = artistKey === null ? [`${month}-%`] : [`${month}-%`, artistKey];
  const { results } = await env.DB.prepare(
    `SELECT artist_key, MAX(artist_name) AS artist_name, SUM(listens) AS listens
       FROM track_listens_daily WHERE day LIKE ? ${filter} GROUP BY artist_key`
  ).bind(...params).all();
  return results;
}

async function revenueReport(env, url) {
  const month = monthParam(url);
  const settings = await getSettings(env);
  const share = settings.artistSharePercent / 100;
  const [revenue, listens, payouts, campaigns] = await Promise.all([
    revenueByArtist(env, month),
    listensByArtist(env, month),
    env.DB.prepare("SELECT * FROM artist_payouts WHERE month = ? ORDER BY paid_at DESC").bind(month).all(),
    env.DB.prepare(
      `SELECT c.id, c.title, c.advertiser, c.kind, SUM(d.impressions) AS impressions,
              SUM(d.impressions * CAST(c.price_mru AS REAL) / c.target_impressions) AS revenue
         FROM ad_impressions_daily d JOIN ad_campaigns c ON c.id = d.campaign_id
        WHERE d.day LIKE ? GROUP BY c.id ORDER BY revenue DESC`
    ).bind(`${month}-%`).all()
  ]);
  const artists = new Map();
  const entry = (key, name) => {
    if (!artists.has(key)) artists.set(key, { artistKey: key, artistName: name || "", listens: 0, impressions: 0, adRevenueMru: 0, shareMru: 0, paidMru: 0, payouts: [] });
    const item = artists.get(key);
    if (!item.artistName && name) item.artistName = name;
    return item;
  };
  let unattributedRevenue = 0;
  let unattributedImpressions = 0;
  for (const row of revenue) {
    if (!row.artist_key) { unattributedRevenue += row.revenue || 0; unattributedImpressions += row.impressions || 0; continue; }
    const item = entry(row.artist_key, row.artist_name);
    item.impressions = row.impressions || 0;
    item.adRevenueMru = row.revenue || 0;
  }
  for (const row of listens) {
    if (!row.artist_key) continue;
    entry(row.artist_key, row.artist_name).listens = row.listens || 0;
  }
  for (const payout of payouts.results) {
    const item = entry(payout.artist_key, payout.artist_name);
    item.paidMru += payout.amount_mru;
    item.payouts.push({ id: payout.id, amountMru: payout.amount_mru, method: payout.method, reference: payout.reference, paidAt: payout.paid_at });
  }
  const rows = [...artists.values()].map(item => {
    const shareMru = round2(item.adRevenueMru * share);
    const remainingMru = round2(Math.max(0, shareMru - item.paidMru));
    return {
      ...item,
      adRevenueMru: round2(item.adRevenueMru),
      shareMru,
      paidMru: round2(item.paidMru),
      remainingMru,
      payable: remainingMru > 0 && remainingMru >= settings.payoutMinimumMru
    };
  }).sort((a, b) => b.shareMru - a.shareMru || b.listens - a.listens);
  const grossMru = revenue.reduce((total, row) => total + (row.revenue || 0), 0);
  const artistsMru = rows.reduce((total, row) => total + row.shareMru, 0);
  return json({
    month,
    artistSharePercent: settings.artistSharePercent,
    payoutMinimumMru: settings.payoutMinimumMru,
    totals: {
      grossMru: round2(grossMru),
      artistsMru: round2(artistsMru),
      platformMru: round2(grossMru - artistsMru),
      unattributedMru: round2(unattributedRevenue),
      unattributedImpressions,
      impressions: revenue.reduce((total, row) => total + (row.impressions || 0), 0),
      listens: listens.reduce((total, row) => total + (row.listens || 0), 0),
      paidMru: round2(rows.reduce((total, row) => total + row.paidMru, 0))
    },
    campaigns: campaigns.results.map(row => ({ id: row.id, title: row.title, advertiser: row.advertiser, kind: row.kind, impressions: row.impressions, revenueMru: round2(row.revenue || 0) })),
    artists: rows
  });
}

/**
 * What each artist is owed overall: the artist share of every ad served on
 * their tracks, minus every payment already recorded. Amounts below the
 * payout minimum are carried over to the next month.
 */
async function artistBalances(env, { beforeDay = null, artistKey = null } = {}) {
  const settings = await getSettings(env);
  const share = settings.artistSharePercent / 100;
  const dayFilter = beforeDay ? "AND d.day < ?" : "";
  const keyFilter = artistKey ? "AND d.artist_key = ?" : "AND d.artist_key <> ''";
  const params = [...(beforeDay ? [beforeDay] : []), ...(artistKey ? [artistKey] : [])];
  const [earned, paid] = await Promise.all([
    env.DB.prepare(
      `SELECT d.artist_key, MAX(d.artist_name) AS artist_name,
              SUM(d.impressions * CAST(c.price_mru AS REAL) / c.target_impressions) AS revenue
         FROM ad_impressions_daily d JOIN ad_campaigns c ON c.id = d.campaign_id
        WHERE 1 = 1 ${dayFilter} ${keyFilter} GROUP BY d.artist_key`
    ).bind(...params).all(),
    env.DB.prepare(
      `SELECT artist_key, MAX(artist_name) AS artist_name, SUM(amount_mru) AS paid, MAX(paid_at) AS last_paid_at
         FROM artist_payouts ${artistKey ? "WHERE artist_key = ?" : ""} GROUP BY artist_key`
    ).bind(...(artistKey ? [artistKey] : [])).all()
  ]);
  const rows = new Map();
  const entry = (key, name) => {
    if (!rows.has(key)) rows.set(key, { artistKey: key, artistName: name || "", earnedMru: 0, paidMru: 0, lastPaidAt: null });
    return rows.get(key);
  };
  for (const row of earned.results) entry(row.artist_key, row.artist_name).earnedMru = (row.revenue || 0) * share;
  for (const row of paid.results) {
    const item = entry(row.artist_key, row.artist_name);
    item.paidMru = row.paid || 0;
    item.lastPaidAt = row.last_paid_at;
  }
  return [...rows.values()].map(item => {
    const balanceMru = round2(Math.max(0, item.earnedMru - item.paidMru));
    return { ...item, earnedMru: round2(item.earnedMru), paidMru: round2(item.paidMru), balanceMru, payable: balanceMru > 0 && balanceMru >= settings.payoutMinimumMru };
  });
}

const METHOD_COOLDOWN_MS = 7 * 86400 * 1000;

/** "To pay" list: balances of closed months only (the current month is still running). */
export async function computeDue(env, now = new Date()) {
  const settings = await getSettings(env);
  const currentMonth = now.toISOString().slice(0, 7);
  const closedMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const balances = (await artistBalances(env, { beforeDay: `${currentMonth}-01` })).filter(item => item.balanceMru > 0);
  const studioIds = balances.map(item => /^artist:([a-f0-9-]{36})$/.exec(item.artistKey)?.[1]).filter(Boolean);
  const methods = new Map();
  if (studioIds.length) {
    const { results } = await env.DB.prepare(
      `SELECT * FROM artist_payout_methods WHERE artist_id IN (${studioIds.map(() => "?").join(",")})`
    ).bind(...studioIds).all();
    for (const row of results) {
      const changedAt = Date.parse(String(row.updated_at).replace(" ", "T") + "Z");
      // A payout account changed a few days ago may have been redirected by someone else: check before paying.
      methods.set(`artist:${row.artist_id}`, { ...payoutMethodJson(row, { full: true }), recentlyChanged: now.getTime() - changedAt < METHOD_COOLDOWN_MS });
    }
  }
  const artists = balances
    .map(item => ({ ...item, payoutMethod: methods.get(item.artistKey) || null }))
    .sort((a, b) => Number(b.payable) - Number(a.payable) || b.balanceMru - a.balanceMru);
  return {
    closedMonth,
    payoutMinimumMru: settings.payoutMinimumMru,
    totals: {
      payableMru: round2(artists.filter(item => item.payable).reduce((sum, item) => sum + item.balanceMru, 0)),
      carriedOverMru: round2(artists.filter(item => !item.payable).reduce((sum, item) => sum + item.balanceMru, 0))
    },
    artists
  };
}

/**
 * Records a payment. With the admin key anything can be recorded; a treasurer
 * (actor) must give a transaction reference and cannot pay more than the
 * artist's closed-month balance.
 */
async function createPayout(request, env, actor = null) {
  const body = await readJson(request, ["artistKey", "artistName", "month", "amountMru", "method", "reference"]);
  const artistKey = text(body.artistKey, { field: "artiste", max: 200, required: true });
  if (!/^(artist|name):/.test(artistKey)) throw new HttpError(400, "Artiste inconnu.");
  const artistName = text(body.artistName, { field: "nom de l'artiste", max: 120, required: true });
  const month = typeof body.month === "string" && MONTH_PATTERN.test(body.month) ? body.month : null;
  if (!month) throw new HttpError(400, "Mois invalide (format AAAA-MM).");
  const amount = Number(body.amountMru);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) throw new HttpError(400, "Montant invalide.");
  const method = text(body.method, { field: "moyen de paiement", max: 40, required: true });
  const reference = text(body.reference, { field: "référence", max: 120, required: Boolean(actor) });
  if (actor) {
    const due = await computeDue(env);
    const row = due.artists.find(item => item.artistKey === artistKey);
    if (!row || round2(amount) > row.balanceMru) throw new HttpError(400, "Le montant dépasse le solde dû à cet artiste.");
  }
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO artist_payouts (id, artist_key, artist_name, month, amount_mru, method, reference, recorded_by_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(id, artistKey, artistName, month, round2(amount), method, reference, actor?.id || null).run();
  if (actor) await audit(env, actor.id, "payout.record", "artist_payout", id);
  await notifyPayout(env, artistKey, { amountMru: round2(amount), method, reference });
  return json({ ok: true, id }, 201);
}

async function deletePayout(env, id) {
  assertId(id);
  const result = await env.DB.prepare("DELETE FROM artist_payouts WHERE id = ?").bind(id).run();
  if (!result.meta?.changes) throw new HttpError(404, "Paiement introuvable.");
  return json({ ok: true });
}

function lastDays(count) {
  const days = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    days.push(new Date(Date.now() - offset * 86400 * 1000).toISOString().slice(0, 10));
  }
  return days;
}

async function listenStats(env, artistKey = null) {
  const days = lastDays(30);
  const filter = artistKey === null ? "" : "AND artist_key = ?";
  const params = artistKey === null ? [days[0]] : [days[0], artistKey];
  const [daily, top, total] = await Promise.all([
    env.DB.prepare(`SELECT day, SUM(listens) AS listens FROM track_listens_daily WHERE day >= ? ${filter} GROUP BY day`).bind(...params).all(),
    env.DB.prepare(
      `SELECT r2_key, MAX(artist_name) AS artist_name, SUM(listens) AS listens FROM track_listens_daily
        WHERE day >= ? ${filter} GROUP BY r2_key ORDER BY listens DESC LIMIT 10`
    ).bind(...params).all(),
    env.DB.prepare(`SELECT COALESCE(SUM(listens), 0) AS listens FROM track_listens_daily ${artistKey === null ? "" : "WHERE artist_key = ?"}`)
      .bind(...(artistKey === null ? [] : [artistKey])).first()
  ]);
  const byDay = new Map(daily.results.map(row => [row.day, row.listens]));
  return {
    days: days.map(day => ({ day, listens: byDay.get(day) || 0 })),
    last30Days: daily.results.reduce((sum, row) => sum + row.listens, 0),
    allTime: total?.listens || 0,
    topTracks: top.results.map(row => ({ key: row.r2_key, artistName: row.artist_name, listens: row.listens }))
  };
}

/** Earnings of one Studio artist (artist key `artist:<id>`) over the last six months. */
export async function artistEarnings(env, artistId) {
  const artistKey = `artist:${artistId}`;
  const settings = await getSettings(env);
  const share = settings.artistSharePercent / 100;
  const months = [];
  const date = new Date();
  for (let index = 0; index < 6; index += 1) {
    months.push(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - index, 1)).toISOString().slice(0, 7));
  }
  const rows = [];
  for (const month of months) {
    const [revenue] = await revenueByArtist(env, month, artistKey);
    const [listens] = await listensByArtist(env, month, artistKey);
    const paid = await env.DB.prepare("SELECT COALESCE(SUM(amount_mru), 0) AS paid FROM artist_payouts WHERE artist_key = ? AND month = ?").bind(artistKey, month).first();
    const earnedMru = round2((revenue?.revenue || 0) * share);
    rows.push({ month, listens: listens?.listens || 0, impressions: revenue?.impressions || 0, earnedMru, paidMru: round2(paid?.paid || 0) });
  }
  const stats = await listenStats(env, artistKey);
  const titles = new Map();
  if (stats.topTracks.length) {
    const keys = stats.topTracks.map(track => track.key);
    const { results } = await env.DB.prepare(
      `SELECT r2_key, title FROM tracks WHERE r2_key IN (${keys.map(() => "?").join(",")})`
    ).bind(...keys).all();
    for (const row of results) titles.set(row.r2_key, row.title);
  }
  const [balance] = await artistBalances(env, { artistKey });
  const history = await env.DB.prepare(
    "SELECT id, month, amount_mru, method, reference, paid_at FROM artist_payouts WHERE artist_key = ? ORDER BY paid_at DESC LIMIT 24"
  ).bind(artistKey).all();
  return {
    artistSharePercent: settings.artistSharePercent,
    payoutMinimumMru: settings.payoutMinimumMru,
    balanceMru: balance?.balanceMru || 0,
    totalPaidMru: balance?.paidMru || 0,
    payouts: history.results.map(row => ({ id: row.id, month: row.month, amountMru: row.amount_mru, method: row.method, reference: row.reference, paidAt: row.paid_at })),
    months: rows,
    listens: { ...stats, topTracks: stats.topTracks.map(track => ({ ...track, title: titles.get(track.key) || "" })) }
  };
}

// ---------- treasurers ----------

/** A signed-in user with the treasurer role (or a platform admin) can pay artists. */
async function requireTreasurer(request, env) {
  const { user } = await requireUser(request, env);
  if (user.is_platform_admin === 1) return user;
  const role = await env.DB.prepare("SELECT 1 AS ok FROM platform_roles WHERE user_id = ? AND role = 'treasurer'").bind(user.id).first();
  if (!role) throw new HttpError(403, "Ton compte n'a pas le rôle de trésorier.");
  return user;
}

async function listTreasurers(env) {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, r.granted_at FROM platform_roles r JOIN users u ON u.id = r.user_id
      WHERE r.role = 'treasurer' ORDER BY r.granted_at`
  ).all();
  return json({ treasurers: results.map(row => ({ userId: row.id, email: row.email, displayName: row.display_name, grantedAt: row.granted_at })) });
}

async function addTreasurer(request, env) {
  const body = await readJson(request, ["email"]);
  const email = normalizeEmail(body.email);
  const user = await env.DB.prepare("SELECT id, status, email_verified_at FROM users WHERE email = ?").bind(email).first();
  if (!user || user.status !== "active" || !user.email_verified_at) {
    throw new HttpError(404, "Aucun compte actif et vérifié avec cette adresse : la personne doit d'abord créer son compte MrMusify.");
  }
  await env.DB.prepare("INSERT OR IGNORE INTO platform_roles (user_id, role) VALUES (?, 'treasurer')").bind(user.id).run();
  await audit(env, null, "treasurer.grant", "user", user.id);
  return listTreasurers(env);
}

async function removeTreasurer(env, userId) {
  assertId(userId);
  await env.DB.prepare("DELETE FROM platform_roles WHERE user_id = ? AND role = 'treasurer'").bind(userId).run();
  await audit(env, null, "treasurer.revoke", "user", userId);
  return listTreasurers(env);
}

// ---------- monthly payout cycle (cron) ----------

const NOTIFY_FROM_DAY = 5;
const REMIND_FROM_DAY = 12;

async function payoutRecipients(env) {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT u.email, u.display_name FROM users u LEFT JOIN platform_roles r ON r.user_id = u.id AND r.role = 'treasurer'
      WHERE u.status = 'active' AND u.email_verified_at IS NOT NULL AND (u.is_platform_admin = 1 OR r.user_id IS NOT NULL)`
  ).all();
  return results;
}

function formatMru(value) {
  return `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(value)} MRU`;
}

async function emailPayoutTeam(env, { subject, intro }) {
  if (!emailConfigured(env)) return 0;
  let sent = 0;
  for (const person of await payoutRecipients(env)) {
    try {
      await sendEmail(env, {
        to: person.email,
        subject,
        intro: `Bonjour ${person.display_name}, ${intro}`,
        actionLabel: "Ouvrir les paiements",
        actionUrl: `${appOrigin(env)}/#admin`,
        outro: "Tu reçois cet e-mail parce que tu es administrateur ou trésorier de MrMusify."
      });
      sent += 1;
    } catch {
      console.error("Payout team email delivery failed");
    }
  }
  return sent;
}

/**
 * Runs from the cron trigger. From the 5th of each month, sends the "to pay"
 * list of the closed month once to admins and treasurers; from the 12th, sends
 * one reminder if artists are still waiting. Never moves money by itself.
 */
export async function runPayoutCycle(env, now = new Date()) {
  if (!env.DB || now.getUTCDate() < NOTIFY_FROM_DAY) return;
  const closedMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const run = await env.DB.prepare("SELECT * FROM payout_runs WHERE month = ?").bind(closedMonth).first();
  if (run?.notified_at && (run.reminded_at || now.getUTCDate() < REMIND_FROM_DAY)) return;
  const due = await computeDue(env, now);
  const payable = due.artists.filter(item => item.payable);
  const missing = payable.filter(item => !item.payoutMethod).length;
  const changed = payable.filter(item => item.payoutMethod?.recentlyChanged).length;
  const details = `${payable.length} artiste${payable.length > 1 ? "s" : ""} pour ${formatMru(due.totals.payableMru)}${missing ? `, dont ${missing} sans moyen de paiement` : ""}${changed ? `, dont ${changed} avec un compte modifié il y a moins de 7 jours (à vérifier)` : ""}`;
  if (!run?.notified_at) {
    if (payable.length) {
      await emailPayoutTeam(env, {
        subject: `Paiements des artistes de ${closedMonth} : ${formatMru(due.totals.payableMru)} à verser — MrMusify`,
        intro: `les revenus de ${closedMonth} sont arrêtés : ${details}. Envoie les paiements depuis le compte de MrMusify, puis clique sur « Marquer payé » avec la référence de chaque transaction.`
      });
    }
    await env.DB.prepare(
      `INSERT INTO payout_runs (month, payable_mru, artist_count, notified_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(month) DO UPDATE SET payable_mru = excluded.payable_mru, artist_count = excluded.artist_count, notified_at = CURRENT_TIMESTAMP`
    ).bind(closedMonth, due.totals.payableMru, payable.length).run();
    return;
  }
  if (now.getUTCDate() >= REMIND_FROM_DAY && !run.reminded_at) {
    if (payable.length) {
      await emailPayoutTeam(env, {
        subject: `Rappel : ${payable.length} artiste${payable.length > 1 ? "s attendent" : " attend"} leur paiement — MrMusify`,
        intro: `il reste à payer ${details}.`
      });
    }
    await env.DB.prepare("UPDATE payout_runs SET reminded_at = CURRENT_TIMESTAMP WHERE month = ?").bind(closedMonth).run();
  }
}

// ---------- router ----------

const DB_REQUIRED = new HttpError(503, "La base de données n'est pas configurée.");

export async function handleMonetisation(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/monetisation/config" && method === "GET") return publicConfig(env);
  if (path.startsWith("/api/ads/media/") && ["GET", "HEAD"].includes(method)) return adMedia(request, env, url);

  const isPublic = path === "/api/listens/start" || path === "/api/listens/complete" || path.startsWith("/api/ads/");
  const isAdmin = /^\/api\/admin\/(ads|settings|revenue|payouts|stats|treasurers)(\/|$)/.test(path);
  if (path.startsWith("/api/treasury/")) {
    if (!env.DB) throw DB_REQUIRED;
    const user = await requireTreasurer(request, env);
    if (path === "/api/treasury/payouts/due" && method === "GET") return json(await computeDue(env));
    if (path === "/api/treasury/payouts" && method === "POST") {
      assertSameOrigin(request, env);
      await rateLimit(env, `treasury:user:${user.id}`, 60, 3600);
      return createPayout(request, env, user);
    }
    return json({ error: "Route API introuvable." }, 404);
  }
  if (!isPublic && !isAdmin) return null;

  if (isAdmin) {
    await requireUploadToken(request, env);
    if (!env.DB) throw DB_REQUIRED;
    if (path === "/api/admin/ads" && method === "GET") return listCampaigns(env);
    if (path === "/api/admin/ads" && method === "POST") return createCampaign(request, env);
    let match = /^\/api\/admin\/ads\/([^/]+)$/.exec(path);
    if (match && method === "PATCH") return updateCampaign(request, env, match[1]);
    if (match && method === "DELETE") return deleteCampaign(env, match[1]);
    if (path === "/api/admin/settings" && method === "GET") return json({ settings: await getSettings(env) });
    if (path === "/api/admin/settings" && method === "PATCH") return updateSettings(request, env);
    if (path === "/api/admin/revenue" && method === "GET") return revenueReport(env, url);
    if (path === "/api/admin/payouts" && method === "POST") return createPayout(request, env);
    if (path === "/api/admin/payouts/due" && method === "GET") return json(await computeDue(env));
    if (path === "/api/admin/treasurers" && method === "GET") return listTreasurers(env);
    if (path === "/api/admin/treasurers" && method === "POST") return addTreasurer(request, env);
    match = /^\/api\/admin\/treasurers\/([^/]+)$/.exec(path);
    if (match && method === "DELETE") return removeTreasurer(env, match[1]);
    match = /^\/api\/admin\/payouts\/([^/]+)$/.exec(path);
    if (match && method === "DELETE") return deletePayout(env, match[1]);
    if (path === "/api/admin/stats" && method === "GET") return json(await listenStats(env));
    return json({ error: "Route API introuvable." }, 404);
  }

  if (!env.DB) throw DB_REQUIRED;
  if (path === "/api/listens/start" && method === "POST") return startListen(request, env);
  if (path === "/api/listens/complete" && method === "POST") return completeListen(request, env);
  if (path === "/api/ads/next" && method === "GET") return nextAd(request, env, url);
  if (path === "/api/ads/impression" && method === "POST") return adImpression(request, env);
  if (path === "/api/ads/click" && method === "POST") return adClick(request, env);
  return json({ error: "Route API introuvable." }, 404);
}
