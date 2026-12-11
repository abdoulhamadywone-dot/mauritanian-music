// Listens, advertising and revenue sharing tests.
// Runs the real Worker against SQLite (node:sqlite) built from the D1 migrations.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const ORIGIN = "https://music.example";
const TOKEN = "admin-token";
const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

class D1Statement {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...params) {
    for (const value of params) if (value === undefined) throw new Error("D1_TYPE_ERROR: undefined bind value");
    return new D1Statement(this.db, this.sql, params);
  }
  async first() { return this.db.prepare(this.sql).get(...this.params) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.params) }; }
  async run() { const info = this.db.prepare(this.sql).run(...this.params); return { meta: { changes: Number(info.changes) } }; }
}

function makeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(MIGRATIONS_DIR).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
  }
  return {
    raw: db,
    prepare: sql => new D1Statement(db, sql),
    async batch(statements) {
      db.exec("BEGIN");
      try { const out = []; for (const statement of statements) out.push(await statement.run()); db.exec("COMMIT"); return out; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    }
  };
}

function makeR2() {
  const objects = new Map();
  const toObject = (key, data, customMetadata = {}, contentType = "audio/mpeg") => ({
    key, size: data.byteLength, uploaded: new Date("2026-01-01T00:00:00.000Z"), customMetadata,
    httpMetadata: { contentType }, httpEtag: '"etag"', data,
    writeHttpMetadata(headers) { headers.set("Content-Type", contentType); }
  });
  return {
    objects,
    async list({ prefix = "" } = {}) { return { objects: [...objects.values()].filter(object => object.key.startsWith(prefix)), truncated: false }; },
    async head(key) { return objects.get(key) || null; },
    async get(key) { const object = objects.get(key); return object ? { body: new Response(object.data).body } : null; },
    async put(key, body, options = {}) {
      const data = new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, toObject(key, data, options.customMetadata, options.httpMetadata?.contentType));
    },
    async delete(key) { objects.delete(key); },
    seed(key, metadata) { objects.set(key, toObject(key, new Uint8Array([1, 2, 3]), metadata)); }
  };
}

function makeEnv() {
  const env = { DB: makeD1(), MUSIC_STORE: makeR2(), ASSETS: { fetch: async () => new Response("asset") }, UPLOAD_TOKEN: TOKEN };
  env.MUSIC_STORE.seed("tracks/a.mp3", { title: "Chanson A", artist: "Aïcha" });
  env.MUSIC_STORE.seed("tracks/b.mp3", { title: "Chanson B", artist: " aïcha " });
  return env;
}

// Controllable clock: the server checks elapsed time with Date.now().
let clock = Date.parse("2026-12-11T10:00:00Z");
const realNow = Date.now;
Date.now = () => clock;
const advance = seconds => { clock += seconds * 1000; };
test.after(() => { Date.now = realNow; });

async function call(env, path, { method = "GET", body, raw, headers = {}, ua = "device-1", origin = ORIGIN, admin = false } = {}) {
  const finalHeaders = { "CF-Connecting-IP": "10.0.0.1", "User-Agent": ua, ...headers };
  if (origin) finalHeaders.Origin = origin;
  if (admin) finalHeaders.Authorization = `Bearer ${TOKEN}`;
  let payload = raw;
  if (body !== undefined) { finalHeaders["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  const response = await worker.fetch(new Request(ORIGIN + path, { method, headers: finalHeaders, body: payload }), env);
  const type = response.headers.get("Content-Type") || "";
  return { status: response.status, data: type.includes("application/json") ? await response.json() : null, response };
}

async function listen(env, key, ua = "device-1") {
  const started = await call(env, "/api/listens/start", { method: "POST", body: { key }, ua });
  assert.equal(started.status, 201);
  advance(31);
  return call(env, "/api/listens/complete", { method: "POST", body: { ticket: started.data.ticket }, ua });
}

async function createCampaign(env, { kind = "audio", price = 1000, target = 10, type = kind === "audio" ? "audio/mpeg" : "image/png", bytes = [1, 2, 3, 4] } = {}) {
  return call(env, "/api/admin/ads", {
    method: "POST",
    admin: true,
    raw: new Uint8Array(bytes),
    headers: {
      "Content-Type": type,
      "Content-Length": String(bytes.length),
      "X-Metadata-Encoding": "uri",
      "X-Ad-Kind": kind,
      "X-Ad-Advertiser": encodeURIComponent("Boutique Ténéré"),
      "X-Ad-Title": encodeURIComponent("Promo de fin d'année"),
      "X-Ad-Link": encodeURIComponent("https://example.com/promo"),
      "X-Ad-Price": String(price),
      "X-Ad-Target": String(target)
    }
  });
}

test("a listen counts only after 30 seconds, once, from the same device", async () => {
  const env = makeEnv();
  const config = await call(env, "/api/monetisation/config");
  assert.equal(config.data.listensEnabled, true);
  assert.equal(config.data.listenMinSeconds, 30);

  const noOrigin = await call(env, "/api/listens/start", { method: "POST", body: { key: "tracks/a.mp3" }, origin: null });
  assert.equal(noOrigin.status, 403);
  assert.equal((await call(env, "/api/listens/start", { method: "POST", body: { key: "tracks/none.mp3" } })).status, 404);
  assert.equal((await call(env, "/api/listens/start", { method: "POST", body: { key: "../secret" } })).status, 404);

  const started = await call(env, "/api/listens/start", { method: "POST", body: { key: "tracks/a.mp3" } });
  const ticket = started.data.ticket;
  advance(10);
  assert.equal((await call(env, "/api/listens/complete", { method: "POST", body: { ticket } })).status, 409);
  advance(25);
  assert.equal((await call(env, "/api/listens/complete", { method: "POST", body: { ticket }, ua: "other-device" })).status, 404);
  const done = await call(env, "/api/listens/complete", { method: "POST", body: { ticket } });
  assert.deepEqual(done.data, { counted: true });
  const again = await call(env, "/api/listens/complete", { method: "POST", body: { ticket } });
  assert.equal(again.data.counted, false);

  const stats = await call(env, "/api/admin/stats", { admin: true });
  assert.equal(stats.data.allTime, 1);
  assert.equal(stats.data.topTracks[0].key, "tracks/a.mp3");
  assert.equal(stats.data.topTracks[0].artistName, "Aïcha");
});

test("a device can count at most three listens of a track per day", async () => {
  const env = makeEnv();
  const results = [];
  for (let index = 0; index < 4; index += 1) results.push((await listen(env, "tracks/a.mp3")).data.counted);
  assert.deepEqual(results, [true, true, true, false]);
  assert.equal((await listen(env, "tracks/a.mp3", "device-2")).data.counted, true);
  const row = env.DB.raw.prepare("SELECT SUM(listens) AS total FROM track_listens_daily").get();
  assert.equal(row.total, 4);
});

test("admin routes require the upload token", async () => {
  const env = makeEnv();
  for (const path of ["/api/admin/ads", "/api/admin/settings", "/api/admin/revenue", "/api/admin/stats"]) {
    assert.equal((await call(env, path)).status, 401, path);
  }
  assert.equal((await call(env, "/api/admin/payouts", { method: "POST", body: {} })).status, 401);
});

test("campaign validation rejects bad media and figures", async () => {
  const env = makeEnv();
  assert.equal((await createCampaign(env, { type: "image/png" })).status, 415);
  assert.equal((await createCampaign(env, { kind: "banner", type: "image/svg+xml" })).status, 415);
  assert.equal((await createCampaign(env, { target: 0 })).status, 400);
  assert.equal((await createCampaign(env, { price: -5 })).status, 400);
  assert.equal(env.MUSIC_STORE.objects.size, 2);
});

test("ads are served, counted once, attributed to the artist and shared in the revenue report", async () => {
  const env = makeEnv();
  const created = await createCampaign(env, { price: 1000, target: 10 });
  assert.equal(created.status, 201);
  const campaign = created.data.campaign;
  assert.equal(campaign.advertiser, "Boutique Ténéré");
  assert.equal(env.MUSIC_STORE.objects.size, 3);

  const media = await call(env, campaign.mediaUrl);
  assert.equal(media.status, 200);
  assert.equal((await call(env, "/api/ads/media/tracks/a.mp3")).status, 404);

  assert.equal((await call(env, "/api/ads/next?kind=banner")).status, 204);
  const served = await call(env, "/api/ads/next?kind=audio&context=" + encodeURIComponent("tracks/a.mp3"));
  assert.equal(served.status, 200);
  assert.equal(served.data.title, "Promo de fin d'année");
  const ticket = served.data.ticket;
  assert.equal((await call(env, "/api/ads/impression", { method: "POST", body: { ticket } })).status, 409);
  advance(5);
  assert.deepEqual((await call(env, "/api/ads/impression", { method: "POST", body: { ticket } })).data, { counted: true });
  assert.equal((await call(env, "/api/ads/impression", { method: "POST", body: { ticket } })).data.counted, false);
  assert.equal((await call(env, "/api/ads/click", { method: "POST", body: { ticket } })).status, 200);
  await call(env, "/api/ads/click", { method: "POST", body: { ticket } });

  // A second ad heard before track B: same artist (names are normalised).
  const second = await call(env, "/api/ads/next?kind=audio&context=" + encodeURIComponent("tracks/b.mp3"));
  advance(5);
  await call(env, "/api/ads/impression", { method: "POST", body: { ticket: second.data.ticket } });
  // An ad with no track context is not attributed to any artist.
  const third = await call(env, "/api/ads/next?kind=audio");
  advance(5);
  await call(env, "/api/ads/impression", { method: "POST", body: { ticket: third.data.ticket } });
  await listen(env, "tracks/a.mp3");

  const campaigns = await call(env, "/api/admin/ads", { admin: true });
  assert.equal(campaigns.data.campaigns[0].impressions, 3);
  assert.equal(campaigns.data.campaigns[0].clicks, 1);
  assert.equal(campaigns.data.campaigns[0].earnedMru, 300);

  const month = new Date(clock).toISOString().slice(0, 7);
  const report = await call(env, `/api/admin/revenue?month=${month}`, { admin: true });
  assert.equal(report.status, 200);
  assert.equal(report.data.artistSharePercent, 60);
  assert.equal(report.data.totals.grossMru, 300);
  assert.equal(report.data.totals.unattributedMru, 100);
  assert.equal(report.data.totals.artistsMru, 120);
  assert.equal(report.data.totals.platformMru, 180);
  const artist = report.data.artists.find(item => item.artistKey === "name:aïcha");
  assert.equal(artist.impressions, 2);
  assert.equal(artist.adRevenueMru, 200);
  assert.equal(artist.shareMru, 120);
  assert.equal(artist.listens, 1);
  assert.equal(artist.payable, false, "below the 500 MRU payout minimum");

  const payout = await call(env, "/api/admin/payouts", { method: "POST", admin: true, body: { artistKey: "name:aïcha", artistName: "Aïcha", month, amountMru: 100, method: "Bankily", reference: "TX-1" } });
  assert.equal(payout.status, 201);
  const after = (await call(env, `/api/admin/revenue?month=${month}`, { admin: true })).data.artists.find(item => item.artistKey === "name:aïcha");
  assert.equal(after.paidMru, 100);
  assert.equal(after.remainingMru, 20);
  assert.equal((await call(env, `/api/admin/payouts/${payout.data.id}`, { method: "DELETE", admin: true })).status, 200);
  assert.equal((await call(env, "/api/admin/revenue?month=2026-13", { admin: true })).status, 400);
});

test("a campaign stops at its purchased impressions and cannot be deleted once billed", async () => {
  const env = makeEnv();
  const { campaign } = (await createCampaign(env, { target: 2 })).data;
  for (const ua of ["d1", "d2", "d3"]) {
    const served = await call(env, "/api/ads/next?kind=audio", { ua });
    if (served.status === 204) { assert.equal(ua, "d3"); continue; }
    advance(5);
    await call(env, "/api/ads/impression", { method: "POST", body: { ticket: served.data.ticket }, ua });
  }
  const listed = (await call(env, "/api/admin/ads", { admin: true })).data.campaigns[0];
  assert.equal(listed.impressions, 2);
  assert.equal(listed.status, "ended");
  assert.equal((await call(env, `/api/admin/ads/${campaign.id}`, { method: "PATCH", admin: true, body: { status: "active" } })).status, 409);
  assert.equal((await call(env, `/api/admin/ads/${campaign.id}`, { method: "DELETE", admin: true })).status, 409);

  const fresh = (await createCampaign(env, { kind: "banner" })).data.campaign;
  const paused = await call(env, `/api/admin/ads/${fresh.id}`, { method: "PATCH", admin: true, body: { status: "paused" } });
  assert.equal(paused.data.campaign.status, "paused");
  assert.equal((await call(env, "/api/ads/next?kind=banner")).status, 204);
  const mediaCount = env.MUSIC_STORE.objects.size;
  assert.equal((await call(env, `/api/admin/ads/${fresh.id}`, { method: "DELETE", admin: true })).status, 200);
  assert.equal(env.MUSIC_STORE.objects.size, mediaCount - 1);
});

test("settings are validated and can switch ads off", async () => {
  const env = makeEnv();
  await createCampaign(env);
  assert.equal((await call(env, "/api/admin/settings", { method: "PATCH", admin: true, body: { artistSharePercent: 150 } })).status, 400);
  assert.equal((await call(env, "/api/admin/settings", { method: "PATCH", admin: true, body: { adsEnabled: "no" } })).status, 400);
  assert.equal((await call(env, "/api/admin/settings", { method: "PATCH", admin: true, body: { unknown: 1 } })).status, 400);
  const saved = await call(env, "/api/admin/settings", { method: "PATCH", admin: true, body: { adsEnabled: false, adEveryTracks: 3, artistSharePercent: 70 } });
  assert.equal(saved.data.settings.artistSharePercent, 70);
  const config = (await call(env, "/api/monetisation/config")).data;
  assert.equal(config.adsEnabled, false);
  assert.equal(config.adEveryTracks, 3);
  assert.equal((await call(env, "/api/ads/next?kind=audio")).status, 204);
});
