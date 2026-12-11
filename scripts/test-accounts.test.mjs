// Account, session, studio and authorization tests.
// Runs the real Worker against an in-memory SQLite database built from the
// D1 migrations (node:sqlite), an in-memory R2 fake and a mocked email API.
// Run with: node --test scripts/
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";
import { publishDueReleases } from "../src/server/studio.js";
import { previewLength } from "../src/server/share.js";

const ORIGIN = "https://music.example";
const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

// ---------- D1 fake backed by SQLite ----------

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
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

// ---------- R2 fake ----------

function makeR2() {
  const objects = new Map();
  const toObject = (key, data, customMetadata = {}, contentType = "audio/mpeg") => ({
    key, size: data.byteLength, uploaded: new Date("2026-01-01T00:00:00.000Z"), customMetadata,
    httpMetadata: { contentType }, httpEtag: '"etag"', data,
    writeHttpMetadata(headers) { headers.set("Content-Type", contentType); }
  });
  return {
    objects,
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const all = [...objects.values()].filter(object => object.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
      const offset = cursor ? Number(cursor) : 0;
      const page = all.slice(offset, offset + limit);
      const truncated = offset + page.length < all.length;
      return { objects: page, truncated, cursor: truncated ? String(offset + page.length) : undefined };
    },
    async head(key) { return objects.get(key) || null; },
    async get(key, options = {}) {
      const object = objects.get(key);
      if (!object) return null;
      const range = options.range;
      return { body: new Response(range ? object.data.slice(range.offset, range.offset + range.length) : object.data).body };
    },
    async put(key, body, options = {}) {
      const data = new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, toObject(key, data, options.customMetadata, options.httpMetadata?.contentType));
    },
    async delete(key) { objects.delete(key); },
    seed(key, bytes, metadata) { objects.set(key, toObject(key, new Uint8Array(bytes), metadata)); }
  };
}

// ---------- email capture ----------

const outbox = [];
let googleProfile = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(init.body);
    assert.equal(form.get("client_secret"), "google-secret");
    assert.ok(form.get("code_verifier"));
    if (form.get("code") !== "good-code") return new Response("{}", { status: 400 });
    return new Response(JSON.stringify({ access_token: "google-access" }), { status: 200 });
  }
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
    assert.equal(init.headers.Authorization, "Bearer google-access");
    return new Response(JSON.stringify(googleProfile), { status: 200 });
  }
  if (url === "https://api.resend.com/emails") {
    const message = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, "Bearer test-resend-key");
    outbox.push(message);
    return new Response(JSON.stringify({ id: "email" }), { status: 200 });
  }
  return realFetch(input, init);
};

function lastTokenFor(email, parameter) {
  const message = [...outbox].reverse().find(item => item.to[0] === email && item.text.includes(`?${parameter}=`));
  assert.ok(message, `expected an email with ${parameter} for ${email}`);
  return decodeURIComponent(new RegExp(`\\?${parameter}=([^\\s&]+)`).exec(message.text)[1]);
}

// ---------- helpers ----------

function makeEnv(overrides = {}) {
  return {
    DB: makeD1(),
    MUSIC_STORE: makeR2(),
    ASSETS: { fetch: async () => new Response("asset") },
    UPLOAD_TOKEN: "admin-token",
    ACCOUNTS_ENABLED: "true",
    RESEND_API_KEY: "test-resend-key",
    EMAIL_FROM: "MrMusify <compte@music.example>",
    APP_ORIGIN: ORIGIN,
    ...overrides
  };
}

let ipCounter = 0;
async function call(env, path, { method = "GET", body, cookie, origin = ORIGIN, headers = {}, ip, raw } = {}) {
  const finalHeaders = { "CF-Connecting-IP": ip || `10.0.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}`, ...headers };
  if (origin) finalHeaders.Origin = origin;
  if (cookie) finalHeaders.Cookie = cookie;
  let payload = raw;
  if (body !== undefined) {
    finalHeaders["Content-Type"] ||= "application/json";
    payload = JSON.stringify(body);
  }
  const response = await worker.fetch(new Request(ORIGIN + path, { method, headers: finalHeaders, body: payload }), env);
  const type = response.headers.get("Content-Type") || "";
  const data = type.includes("application/json") ? await response.json() : null;
  return { status: response.status, data, headers: response.headers, response };
}

function cookieFrom(result) {
  const header = result.headers.get("Set-Cookie");
  assert.ok(header, "expected a Set-Cookie header");
  return header.split(";")[0];
}

const PASSWORD = "un-mot-de-passe-solide";

async function createVerifiedUser(env, email, displayName = "Utilisateur") {
  const registered = await call(env, "/api/auth/register", { method: "POST", body: { email, password: PASSWORD, displayName } });
  assert.equal(registered.status, 202);
  const verified = await call(env, "/api/auth/verify-email", { method: "POST", body: { token: lastTokenFor(email.toLowerCase(), "verifier") } });
  assert.equal(verified.status, 200);
  const login = await call(env, "/api/auth/login", { method: "POST", body: { email, password: PASSWORD } });
  assert.equal(login.status, 200);
  const user = env.DB.raw.prepare("SELECT id FROM users WHERE email = ?").get(email.toLowerCase());
  return { cookie: cookieFrom(login), id: user.id, email: email.toLowerCase() };
}

async function createArtist(env, cookie, displayName = "Noura Mint Seymali") {
  const result = await call(env, "/api/studio/artists", { method: "POST", cookie, body: { displayName, city: "Nouakchott" } });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.artist;
}

async function createRelease(env, cookie, artistId, body = { title: "Tidinit", releaseType: "single" }) {
  const result = await call(env, `/api/studio/artists/${artistId}/releases`, { method: "POST", cookie, body });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  return result.data.release;
}

async function uploadTrack(env, cookie, releaseId, title = "Morceau", extraHeaders = {}) {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const result = await call(env, `/api/studio/releases/${releaseId}/tracks`, {
    method: "POST", cookie, raw: bytes,
    headers: { "Content-Type": "audio/mpeg", "Content-Length": String(bytes.byteLength), "X-Track-Title": title, "X-Track-Language": "Hassaniya", ...extraHeaders }
  });
  return result;
}

let listenerCounter = 0;
/** A signed-in listener: every catalogue, audio and listen route needs an account. */
async function listenerCookie(env) {
  env.__listener ||= (await createVerifiedUser(env, `auditeur${++listenerCounter}@example.mr`, "Auditeur")).cookie;
  return env.__listener;
}

async function catalogue(env) {
  const result = await call(env, "/api/tracks", { origin: null, cookie: await listenerCookie(env) });
  assert.equal(result.status, 200);
  return result.data.tracks;
}

// ---------- configuration ----------

test("accounts stay disabled until explicitly enabled", async () => {
  const env = makeEnv({ ACCOUNTS_ENABLED: undefined });
  const session = await call(env, "/api/auth/session", { origin: null });
  assert.deepEqual(session.data, { accountsEnabled: false, registrationOpen: false, providers: [], user: null });
  const register = await call(env, "/api/auth/register", { method: "POST", body: { email: "a@b.mr", password: PASSWORD, displayName: "Ab" } });
  assert.equal(register.status, 503);
  assert.equal((await call(env, "/api/studio/artists", { origin: null })).status, 503);
});

test("registration stays closed when email delivery is not configured", async () => {
  const env = makeEnv({ RESEND_API_KEY: undefined });
  const register = await call(env, "/api/auth/register", { method: "POST", body: { email: "a@b.mr", password: PASSWORD, displayName: "Ab" } });
  assert.equal(register.status, 503);
  assert.equal((await call(env, "/api/auth/session", { origin: null })).data.registrationOpen, false);
});

// ---------- registration and verification ----------

test("registration normalizes email and never reveals existing accounts", async () => {
  const env = makeEnv();
  const before = outbox.length;
  const first = await call(env, "/api/auth/register", { method: "POST", body: { email: "  Aicha@Example.MR ", password: PASSWORD, displayName: "Aïcha" } });
  const duplicate = await call(env, "/api/auth/register", { method: "POST", body: { email: "aicha@example.mr", password: "autre-mot-de-passe", displayName: "Autre" } });
  assert.equal(first.status, 202);
  assert.deepEqual(duplicate.data, first.data);
  assert.equal(duplicate.status, first.status);
  assert.equal(outbox.length, before + 1, "only one verification email is sent");
  const rows = env.DB.raw.prepare("SELECT email, status, password_hash FROM users").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, "aicha@example.mr");
  assert.equal(rows[0].status, "pending");
  assert.match(rows[0].password_hash, /^pbkdf2-sha256\$100000\$/);
  assert.ok(!rows[0].password_hash.includes(PASSWORD));
  // Only token hashes are stored.
  const token = lastTokenFor("aicha@example.mr", "verifier");
  const stored = env.DB.raw.prepare("SELECT token_hash FROM email_verification_tokens").get();
  assert.notEqual(stored.token_hash, token);
});

test("registration validates password and fields", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "/api/auth/register", { method: "POST", body: { email: "x@y.mr", password: "court", displayName: "Xy" } })).status, 400);
  assert.equal((await call(env, "/api/auth/register", { method: "POST", body: { email: "pas-un-email", password: PASSWORD, displayName: "Xy" } })).status, 400);
  assert.equal((await call(env, "/api/auth/register", { method: "POST", body: { email: "x@y.mr", password: PASSWORD, displayName: "Xy", role: "admin" } })).status, 400);
});

test("unverified accounts cannot log in; verification tokens are single-use", async () => {
  const env = makeEnv();
  await call(env, "/api/auth/register", { method: "POST", body: { email: "moussa@example.mr", password: PASSWORD, displayName: "Moussa" } });
  const early = await call(env, "/api/auth/login", { method: "POST", body: { email: "moussa@example.mr", password: PASSWORD } });
  assert.equal(early.status, 403);
  const token = lastTokenFor("moussa@example.mr", "verifier");
  assert.equal((await call(env, "/api/auth/verify-email", { method: "POST", body: { token: "mauvais" } })).status, 400);
  assert.equal((await call(env, "/api/auth/verify-email", { method: "POST", body: { token } })).status, 200);
  assert.equal((await call(env, "/api/auth/verify-email", { method: "POST", body: { token } })).status, 400, "replay is rejected");
  assert.equal((await call(env, "/api/auth/login", { method: "POST", body: { email: "moussa@example.mr", password: PASSWORD } })).status, 200);
});

test("expired verification tokens are rejected", async () => {
  const env = makeEnv();
  await call(env, "/api/auth/register", { method: "POST", body: { email: "exp@example.mr", password: PASSWORD, displayName: "Exp" } });
  env.DB.raw.exec("UPDATE email_verification_tokens SET expires_at = '2000-01-01 00:00:00'");
  const result = await call(env, "/api/auth/verify-email", { method: "POST", body: { token: lastTokenFor("exp@example.mr", "verifier") } });
  assert.equal(result.status, 400);
});

// ---------- login and sessions ----------

test("login failures are generic and sessions use hardened cookies", async () => {
  const env = makeEnv();
  await createVerifiedUser(env, "fatou@example.mr");
  const wrong = await call(env, "/api/auth/login", { method: "POST", body: { email: "fatou@example.mr", password: "mauvais-mot-de-passe" } });
  const unknown = await call(env, "/api/auth/login", { method: "POST", body: { email: "personne@example.mr", password: "mauvais-mot-de-passe" } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.data, unknown.data);
  const ok = await call(env, "/api/auth/login", { method: "POST", body: { email: "FATOU@example.mr", password: PASSWORD } });
  const header = ok.headers.get("Set-Cookie");
  assert.match(header, /^__Host-mm_session=[A-Za-z0-9_-]{43};/);
  for (const attribute of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age="]) assert.ok(header.includes(attribute), attribute);
  const session = await call(env, "/api/auth/session", { origin: null, cookie: cookieFrom(ok) });
  assert.equal(session.data.user.email, "fatou@example.mr");
  assert.equal(session.data.user.isPlatformAdmin, false);
  assert.equal(JSON.stringify(session.data).includes("password"), false);
});

test("each login rotates to a new session token", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "rotate@example.mr");
  const again = await call(env, "/api/auth/login", { method: "POST", body: { email: user.email, password: PASSWORD } });
  assert.notEqual(cookieFrom(again), user.cookie);
});

test("logout revokes the session server-side", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "logout@example.mr");
  const logout = await call(env, "/api/auth/logout", { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: user.cookie })).data.user, null);
});

test("expired sessions and suspended accounts are rejected", async () => {
  const env = makeEnv();
  const expired = await createVerifiedUser(env, "expire@example.mr");
  env.DB.raw.prepare("UPDATE user_sessions SET expires_at = '2000-01-01 00:00:00' WHERE user_id = ?").run(expired.id);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: expired.cookie })).data.user, null);

  const suspended = await createVerifiedUser(env, "suspendu@example.mr");
  env.DB.raw.prepare("UPDATE users SET status = 'suspended' WHERE id = ?").run(suspended.id);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: suspended.cookie })).data.user, null);
  assert.equal((await call(env, "/api/studio/artists", { origin: null, cookie: suspended.cookie })).status, 401);
  assert.equal((await call(env, "/api/auth/login", { method: "POST", body: { email: suspended.email, password: PASSWORD } })).status, 401);
});

test("forged or malformed session cookies are ignored", async () => {
  const env = makeEnv();
  for (const cookie of ["__Host-mm_session=abc", "__Host-mm_session=' OR 1=1 --", "__Host-mm_session=" + "A".repeat(43)]) {
    assert.equal((await call(env, "/api/auth/session", { origin: null, cookie })).data.user, null);
  }
});

// ---------- CSRF, body limits and rate limits ----------

test("every mutation requires a same-origin JSON request", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "csrf@example.mr");
  const artist = await createArtist(env, user.cookie);
  const mutations = [
    ["/api/auth/login", "POST"], ["/api/auth/logout", "POST"], ["/api/auth/register", "POST"],
    ["/api/auth/change-password", "POST"], ["/api/studio/artists", "POST"],
    [`/api/studio/artists/${artist.id}`, "PATCH"], [`/api/studio/artists/${artist.id}/releases`, "POST"]
  ];
  for (const [path, method] of mutations) {
    const missing = await call(env, path, { method, cookie: user.cookie, origin: null, body: {} });
    assert.equal(missing.status, 403, `${method} ${path} without Origin`);
    const foreign = await call(env, path, { method, cookie: user.cookie, origin: "https://evil.example", body: {} });
    assert.equal(foreign.status, 403, `${method} ${path} cross-origin`);
  }
  const form = await call(env, "/api/studio/artists", {
    method: "POST", cookie: user.cookie, raw: "displayName=x", headers: { "Content-Type": "application/x-www-form-urlencoded" }
  });
  assert.equal(form.status, 415);
});

test("oversized and unexpected bodies are rejected", async () => {
  const env = makeEnv();
  const huge = await call(env, "/api/auth/login", { method: "POST", body: { email: "a@b.mr", password: "x".repeat(20000) } });
  assert.equal(huge.status, 413);
  const array = await call(env, "/api/auth/login", { method: "POST", raw: "[]", headers: { "Content-Type": "application/json" } });
  assert.equal(array.status, 400);
  const invalid = await call(env, "/api/auth/login", { method: "POST", raw: "{oops", headers: { "Content-Type": "application/json" } });
  assert.equal(invalid.status, 400);
});

test("login is rate limited per IP address", async () => {
  const env = makeEnv();
  let last;
  for (let attempt = 0; attempt < 21; attempt += 1) {
    last = await call(env, "/api/auth/login", { method: "POST", ip: "203.0.113.9", body: { email: `x${attempt}@example.mr`, password: "mauvais-mot-de-passe" } });
  }
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("Retry-After")) > 0);
});

test("login is rate limited per account across IP addresses", async () => {
  const env = makeEnv();
  let last;
  for (let attempt = 0; attempt < 11; attempt += 1) {
    last = await call(env, "/api/auth/login", { method: "POST", body: { email: "cible@example.mr", password: "mauvais-mot-de-passe" } });
  }
  assert.equal(last.status, 429);
});

// ---------- password reset and change ----------

test("password reset is generic, single-use and revokes every session", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "reset@example.mr");
  const unknown = await call(env, "/api/auth/forgot-password", { method: "POST", body: { email: "inconnu@example.mr" } });
  const known = await call(env, "/api/auth/forgot-password", { method: "POST", body: { email: user.email } });
  assert.deepEqual(unknown.data, known.data);
  const token = lastTokenFor(user.email, "reinitialiser");
  const reset = await call(env, "/api/auth/reset-password", { method: "POST", body: { token, password: "nouveau-mot-de-passe" } });
  assert.equal(reset.status, 200);
  assert.equal((await call(env, "/api/auth/reset-password", { method: "POST", body: { token, password: "encore-un-autre-mdp" } })).status, 400);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: user.cookie })).data.user, null);
  assert.equal((await call(env, "/api/auth/login", { method: "POST", body: { email: user.email, password: PASSWORD } })).status, 401);
  assert.equal((await call(env, "/api/auth/login", { method: "POST", body: { email: user.email, password: "nouveau-mot-de-passe" } })).status, 200);
});

test("expired reset tokens are rejected", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "reset-exp@example.mr");
  await call(env, "/api/auth/forgot-password", { method: "POST", body: { email: user.email } });
  env.DB.raw.exec("UPDATE password_reset_tokens SET expires_at = '2000-01-01 00:00:00'");
  const result = await call(env, "/api/auth/reset-password", { method: "POST", body: { token: lastTokenFor(user.email, "reinitialiser"), password: "nouveau-mot-de-passe" } });
  assert.equal(result.status, 400);
});

test("change-password checks the current password and rotates sessions", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "change@example.mr");
  const otherDevice = cookieFrom(await call(env, "/api/auth/login", { method: "POST", body: { email: user.email, password: PASSWORD } }));
  const wrong = await call(env, "/api/auth/change-password", { method: "POST", cookie: user.cookie, body: { currentPassword: "faux-mot-de-passe", newPassword: "nouveau-mot-de-passe" } });
  assert.equal(wrong.status, 400);
  const changed = await call(env, "/api/auth/change-password", { method: "POST", cookie: user.cookie, body: { currentPassword: PASSWORD, newPassword: "nouveau-mot-de-passe" } });
  assert.equal(changed.status, 200);
  const fresh = cookieFrom(changed);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: user.cookie })).data.user, null);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: otherDevice })).data.user, null);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: fresh })).data.user.email, user.email);
});

// ---------- studio authorization ----------

test("users cannot read or modify another user's artist, release or track", async () => {
  const env = makeEnv();
  const alice = await createVerifiedUser(env, "alice@example.mr");
  const bob = await createVerifiedUser(env, "bob@example.mr");
  const artist = await createArtist(env, alice.cookie);
  const release = await createRelease(env, alice.cookie, artist.id);
  const track = (await uploadTrack(env, alice.cookie, release.id)).data.track;

  const attempts = [
    ["GET", `/api/studio/artists/${artist.id}`],
    ["PATCH", `/api/studio/artists/${artist.id}`, { biography: "piratage" }],
    ["GET", `/api/studio/artists/${artist.id}/releases`],
    ["POST", `/api/studio/artists/${artist.id}/releases`, { title: "X", releaseType: "single" }],
    ["GET", `/api/studio/releases/${release.id}`],
    ["PATCH", `/api/studio/releases/${release.id}`, { title: "X" }],
    ["POST", `/api/studio/releases/${release.id}/submit`, {}],
    ["DELETE", `/api/studio/releases/${release.id}`],
    ["PATCH", `/api/studio/tracks/${track.id}`, { title: "X" }],
    ["DELETE", `/api/studio/tracks/${track.id}`],
    ["GET", `/api/studio/tracks/${track.id}/audio`],
    ["POST", `/api/studio/artists/${artist.id}/invitations`, { email: "bob@example.mr" }],
    ["POST", `/api/studio/artists/${artist.id}/verification-requests`, { evidenceUrl: "https://example.mr" }]
  ];
  for (const [method, path, body] of attempts) {
    const result = await call(env, path, { method, cookie: bob.cookie, body: method === "GET" || method === "DELETE" ? undefined : body, origin: method === "GET" ? null : ORIGIN });
    assert.equal(result.status, 404, `${method} ${path} must be hidden from another user`);
  }
  assert.deepEqual((await call(env, "/api/studio/artists", { origin: null, cookie: bob.cookie })).data.artists, []);
  const unchanged = env.DB.raw.prepare("SELECT biography FROM artists WHERE id = ?").get(artist.id);
  assert.equal(unchanged.biography, "");
  // Anonymous access is refused.
  assert.equal((await call(env, `/api/studio/artists/${artist.id}`, { origin: null })).status, 401);
});

test("invalid identifiers and injection payloads are handled safely", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "inject@example.mr");
  assert.equal((await call(env, "/api/studio/artists/1%20OR%201=1", { origin: null, cookie: user.cookie })).status, 404);
  const payload = "Robert'); DROP TABLE artists; --";
  const artist = await createArtist(env, user.cookie, payload);
  assert.equal(artist.displayName, payload);
  assert.ok(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM artists").get().n === 1);
  const badLink = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { instagramUrl: "javascript:alert(1)" } });
  assert.equal(badLink.status, 400);
  const wrongHost = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { youtubeUrl: "https://evil.example/watch" } });
  assert.equal(wrongHost.status, 400);
  const fakeTiktok = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { tiktokUrl: "https://tiktok.com.evil.example/@x" } });
  assert.equal(fakeTiktok.status, 400);
});

test("artist profiles keep links to social networks and store profiles", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "liens@example.mr");
  const artist = await createArtist(env, user.cookie, "Noura Liens Test");
  const links = {
    tiktokUrl: "https://www.tiktok.com/@noura",
    facebookUrl: "https://www.facebook.com/noura",
    spotifyUrl: "https://open.spotify.com/artist/abc",
    appleMusicUrl: "https://music.apple.com/fr/artist/noura/1",
    audiomackUrl: "https://audiomack.com/noura",
    boomplayUrl: "https://www.boomplay.com/artists/1"
  };
  const saved = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: links });
  assert.equal(saved.status, 200);
  for (const [key, url] of Object.entries(links)) assert.equal(saved.data.artist[key], url);
  const wrongStore = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { spotifyUrl: "https://spotify.evil.example/artist/abc" } });
  assert.equal(wrongStore.status, 400);
  const cleared = await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { facebookUrl: "" } });
  assert.equal(cleared.data.artist.facebookUrl, "");
  assert.equal(cleared.data.artist.tiktokUrl, links.tiktokUrl);
});

// ---------- release lifecycle and public catalogue ----------

test("drafts stay private; publishing exposes them; archiving hides them again", async () => {
  const env = makeEnv();
  env.MUSIC_STORE.seed("tracks/legacy.mp3", [9, 9], { title: "Ancien titre", artist: "Ancien artiste" });
  const user = await createVerifiedUser(env, "artiste@example.mr");
  const artist = await createArtist(env, user.cookie, "Ooleya Mint Amartichitt");
  const release = await createRelease(env, user.cookie, artist.id, { title: "Sahel", releaseType: "ep" });
  const first = await uploadTrack(env, user.cookie, release.id, "Premier");
  const second = await uploadTrack(env, user.cookie, release.id, "Second");
  assert.equal(first.status, 201);
  assert.equal(second.data.track.trackNumber, 2);

  // Draft: not in the catalogue and not playable publicly, but the owner can preview.
  assert.deepEqual((await catalogue(env)).map(track => track.title), ["Ancien titre"]);
  const key = env.DB.raw.prepare("SELECT r2_key FROM tracks WHERE id = ?").get(first.data.track.id).r2_key;
  assert.equal((await call(env, "/api/audio/" + key, { origin: null, cookie: await listenerCookie(env) })).status, 404);
  assert.equal((await call(env, `/api/studio/tracks/${first.data.track.id}/audio`, { origin: null, cookie: user.cookie })).status, 200);

  const published = await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(published.status, 200, JSON.stringify(published.data));
  assert.equal(published.data.release.status, "published");
  const tracks = await catalogue(env);
  const studioTrack = tracks.find(track => track.title === "Premier");
  assert.equal(studioTrack.artist, "Ooleya Mint Amartichitt");
  assert.equal(studioTrack.album, "Sahel");
  assert.equal(studioTrack.language, "Hassaniya");
  assert.equal((await call(env, studioTrack.url, { origin: null, cookie: await listenerCookie(env) })).status, 200);
  const ranged = await call(env, studioTrack.url, { origin: null, cookie: await listenerCookie(env), headers: { Range: "bytes=1-2" } });
  assert.equal(ranged.status, 206);

  // Profile edits are reflected in the public catalogue.
  await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: user.cookie, body: { city: "Atar" } });
  assert.equal((await catalogue(env)).find(track => track.title === "Premier").artistCity, "Atar");

  // Published releases are locked; archiving hides them.
  assert.equal((await call(env, `/api/studio/releases/${release.id}`, { method: "PATCH", cookie: user.cookie, body: { title: "Autre" } })).status, 409);
  assert.equal((await call(env, `/api/studio/tracks/${first.data.track.id}`, { method: "DELETE", cookie: user.cookie })).status, 409);
  const archived = await call(env, `/api/studio/releases/${release.id}/archive`, { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(archived.data.release.status, "archived");
  assert.deepEqual((await catalogue(env)).map(track => track.title), ["Ancien titre"]);
  assert.equal((await call(env, studioTrack.url, { origin: null, cookie: await listenerCookie(env) })).status, 404);
  const restored = await call(env, `/api/studio/releases/${release.id}/restore`, { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(restored.data.release.status, "draft");
});

test("the catalogue fails closed for studio uploads when D1 is unavailable", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "fail@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id);
  await uploadTrack(env, user.cookie, release.id, "Titre");
  await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: {} });
  env.MUSIC_STORE.seed("tracks/legacy.mp3", [1], { title: "Ancien", artist: "A" });
  const listener = await listenerCookie(env);
  const brokenEnv = { ...env, DB: { prepare: () => { throw new Error("D1 offline"); } } };
  // Sessions cannot be checked without D1, so nothing is served at all.
  const result = await call(brokenEnv, "/api/tracks", { origin: null, cookie: listener });
  assert.ok(result.status >= 500, String(result.status));
  assert.equal(result.data?.tracks, undefined);
});

test("only allowed release transitions are accepted", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "etat@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id);
  for (const action of ["archive", "restore", "unschedule"]) {
    assert.equal((await call(env, `/api/studio/releases/${release.id}/${action}`, { method: "POST", cookie: user.cookie, body: {} })).status, 409, action);
  }
  assert.equal((await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: {} })).status, 400, "an empty release cannot be published");
});

test("release validation enforces track counts, numbering and codes", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "valid@example.mr");
  const artist = await createArtist(env, user.cookie);
  const single = await createRelease(env, user.cookie, artist.id, { title: "Single", releaseType: "single" });
  for (let index = 1; index <= 4; index += 1) await uploadTrack(env, user.cookie, single.id, `T${index}`);
  const tooMany = await call(env, `/api/studio/releases/${single.id}/submit`, { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(tooMany.status, 400);

  const gap = await createRelease(env, user.cookie, artist.id, { title: "Trou", releaseType: "single" });
  await uploadTrack(env, user.cookie, gap.id, "Un", { "X-Track-Number": "2" });
  assert.equal((await call(env, `/api/studio/releases/${gap.id}/submit`, { method: "POST", cookie: user.cookie, body: {} })).status, 400);

  const isrcRelease = await createRelease(env, user.cookie, artist.id, { title: "ISRC", releaseType: "single" });
  assert.equal((await uploadTrack(env, user.cookie, isrcRelease.id, "Bad", { "X-Track-Isrc": "123" })).status, 400);
  assert.equal((await uploadTrack(env, user.cookie, isrcRelease.id, "Ok", { "X-Track-Isrc": "FR-AB1-24-00001" })).status, 201);
  assert.equal((await uploadTrack(env, user.cookie, isrcRelease.id, "Dup", { "X-Track-Isrc": "FRAB12400001" })).status, 409);
  const badUpc = await call(env, `/api/studio/releases/${isrcRelease.id}`, { method: "PATCH", cookie: user.cookie, body: { upc: "12AB" } });
  assert.equal(badUpc.status, 400);
  const badType = await call(env, `/api/studio/artists/${artist.id}/releases`, { method: "POST", cookie: user.cookie, body: { title: "X", releaseType: "mixtape" } });
  assert.equal(badType.status, 400);
  const badAudio = await call(env, `/api/studio/releases/${isrcRelease.id}/tracks`, {
    method: "POST", cookie: user.cookie, raw: new Uint8Array([1]), headers: { "Content-Type": "text/html", "Content-Length": "1", "X-Track-Title": "x" }
  });
  assert.equal(badAudio.status, 415);
});

test("studio uploads accept URI-encoded titles in Arabic script", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "arabe@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id);
  const title = "أغنية من نواكشوط";
  const result = await uploadTrack(env, user.cookie, release.id, encodeURIComponent(title), { "X-Metadata-Encoding": "uri", "X-Track-Language": encodeURIComponent("Ḥassāniya") });
  assert.equal(result.status, 201);
  assert.equal(result.data.track.title, title);
  assert.equal(result.data.track.language, "Ḥassāniya");
  const broken = await uploadTrack(env, user.cookie, release.id, "%E0%A4%A", { "X-Metadata-Encoding": "uri" });
  assert.equal(broken.status, 400);
});

test("deleting a track renumbers the rest and removes its audio", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "renum@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id, { title: "EP", releaseType: "ep" });
  const one = (await uploadTrack(env, user.cookie, release.id, "Un")).data.track;
  await uploadTrack(env, user.cookie, release.id, "Deux");
  const objectsBefore = env.MUSIC_STORE.objects.size;
  assert.equal((await call(env, `/api/studio/tracks/${one.id}`, { method: "DELETE", cookie: user.cookie })).status, 200);
  assert.equal(env.MUSIC_STORE.objects.size, objectsBefore - 1);
  const detail = await call(env, `/api/studio/releases/${release.id}`, { origin: null, cookie: user.cookie });
  assert.deepEqual(detail.data.tracks.map(track => [track.title, track.trackNumber]), [["Deux", 1]]);
});

test("scheduled releases stay private until due and publish exactly once", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "prog@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id);
  await uploadTrack(env, user.cookie, release.id, "Bientôt");
  const past = await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: { publishAt: "2000-01-01T00:00:00Z" } });
  assert.equal(past.status, 400, "a client-provided past date never publishes");
  const future = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
  const scheduled = await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: { publishAt: future } });
  assert.equal(scheduled.data.release.status, "scheduled");
  assert.equal(await publishDueReleases(env), 0);
  assert.equal((await catalogue(env)).length, 0);

  env.DB.raw.prepare("UPDATE albums SET scheduled_at = '2001-01-01 00:00:00' WHERE id = ?").run(release.id);
  assert.equal(await publishDueReleases(env), 1);
  assert.equal(await publishDueReleases(env), 0, "never published twice");
  assert.equal((await catalogue(env)).length, 1);
  const audits = env.DB.raw.prepare("SELECT COUNT(*) AS n FROM security_audit_log WHERE action = 'release.publish_scheduled'").get();
  assert.equal(audits.n, 1);
});

test("a scheduled release can be cancelled back to draft", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "annule@example.mr");
  const artist = await createArtist(env, user.cookie);
  const release = await createRelease(env, user.cookie, artist.id);
  await uploadTrack(env, user.cookie, release.id, "Plus tard");
  await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: { publishAt: new Date(Date.now() + 86400 * 1000).toISOString() } });
  const cancelled = await call(env, `/api/studio/releases/${release.id}/unschedule`, { method: "POST", cookie: user.cookie, body: {} });
  assert.equal(cancelled.data.release.status, "draft");
  assert.equal(cancelled.data.release.scheduledAt, null);
});

// ---------- team management ----------

test("invitations are owner-only, bound to the invited email and single-use", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "owner@example.mr", "Owner");
  const editor = await createVerifiedUser(env, "editor@example.mr", "Editor");
  const stranger = await createVerifiedUser(env, "stranger@example.mr", "Stranger");
  const artist = await createArtist(env, owner.cookie);

  const invited = await call(env, `/api/studio/artists/${artist.id}/invitations`, { method: "POST", cookie: owner.cookie, body: { email: "Editor@example.mr" } });
  assert.equal(invited.status, 201);
  const token = lastTokenFor("editor@example.mr", "invitation");
  const wrongUser = await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: stranger.cookie, body: { token } });
  assert.equal(wrongUser.status, 400);
  const accepted = await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: editor.cookie, body: { token } });
  assert.equal(accepted.status, 200);
  assert.equal((await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: editor.cookie, body: { token } })).status, 400, "replay is rejected");

  // Editors can edit the profile and releases...
  assert.equal((await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: editor.cookie, body: { biography: "Griotte" } })).status, 200);
  await createRelease(env, editor.cookie, artist.id);
  // ...but cannot invite or remove owners, and do not see emails.
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/invitations`, { method: "POST", cookie: editor.cookie, body: { email: "x@example.mr" } })).status, 403);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/members/${owner.id}`, { method: "DELETE", cookie: editor.cookie })).status, 403);
  const editorView = await call(env, `/api/studio/artists/${artist.id}`, { origin: null, cookie: editor.cookie });
  assert.equal(editorView.data.members.find(member => member.userId === owner.id).email, undefined);
  assert.deepEqual(editorView.data.invitations, []);

  // The final owner cannot be removed, even by themselves.
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/members/${owner.id}`, { method: "DELETE", cookie: owner.cookie })).status, 409);
  // The owner can remove the editor, who then loses access.
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/members/${editor.id}`, { method: "DELETE", cookie: owner.cookie })).status, 200);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}`, { origin: null, cookie: editor.cookie })).status, 404);
});

test("expired and revoked invitations cannot be accepted", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "owner2@example.mr");
  const invitee = await createVerifiedUser(env, "invitee@example.mr");
  const artist = await createArtist(env, owner.cookie);
  await call(env, `/api/studio/artists/${artist.id}/invitations`, { method: "POST", cookie: owner.cookie, body: { email: invitee.email } });
  env.DB.raw.exec("UPDATE artist_invites SET expires_at = '2000-01-01 00:00:00'");
  assert.equal((await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: invitee.cookie, body: { token: lastTokenFor(invitee.email, "invitation") } })).status, 400);

  const second = await call(env, `/api/studio/artists/${artist.id}/invitations`, { method: "POST", cookie: owner.cookie, body: { email: invitee.email } });
  const revoked = await call(env, `/api/studio/artists/${artist.id}/invitations/${second.data.invitation.id}`, { method: "DELETE", cookie: owner.cookie });
  assert.equal(revoked.status, 200);
  assert.equal((await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: invitee.cookie, body: { token: lastTokenFor(invitee.email, "invitation") } })).status, 400);
});

// ---------- verification ----------

test("verification is reviewed by platform administrators only", async () => {
  const env = makeEnv();
  const artistUser = await createVerifiedUser(env, "verif@example.mr");
  const admin = await createVerifiedUser(env, "admin@example.mr");
  env.DB.raw.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").run(admin.id);
  const artist = await createArtist(env, artistUser.cookie, "Dimi");
  const requested = await call(env, `/api/studio/artists/${artist.id}/verification-requests`, { method: "POST", cookie: artistUser.cookie, body: { evidenceUrl: "https://example.mr/presse" } });
  assert.equal(requested.status, 201);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/verification-requests`, { method: "POST", cookie: artistUser.cookie, body: { evidenceUrl: "https://example.mr/presse" } })).status, 409);

  assert.equal((await call(env, "/api/admin/verification-requests", { origin: null, cookie: artistUser.cookie })).status, 403);
  const selfReview = await call(env, `/api/admin/verification-requests/${requested.data.request.id}/review`, { method: "POST", cookie: artistUser.cookie, body: { decision: "approve" } });
  assert.equal(selfReview.status, 403, "an artist can never approve their own verification");
  assert.equal(env.DB.raw.prepare("SELECT verified FROM artists WHERE id = ?").get(artist.id).verified, 0);

  const queue = await call(env, "/api/admin/verification-requests", { origin: null, cookie: admin.cookie });
  assert.equal(queue.data.requests.length, 1);
  const approved = await call(env, `/api/admin/verification-requests/${requested.data.request.id}/review`, { method: "POST", cookie: admin.cookie, body: { decision: "approve", note: "Presse vérifiée" } });
  assert.equal(approved.status, 200);
  assert.equal((await call(env, `/api/admin/verification-requests/${requested.data.request.id}/review`, { method: "POST", cookie: admin.cookie, body: { decision: "reject" } })).status, 404, "a request is reviewed once");
  assert.equal(env.DB.raw.prepare("SELECT verified FROM artists WHERE id = ?").get(artist.id).verified, 1);
  // The artist cannot rename a verified profile or set the flag themselves.
  assert.equal((await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: artistUser.cookie, body: { displayName: "Autre nom" } })).status, 409);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: artistUser.cookie, body: { verified: true } })).status, 400);
});

test("sensitive actions are written to the audit log without secrets", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "audit@example.mr");
  await createArtist(env, user.cookie);
  const actions = env.DB.raw.prepare("SELECT action FROM security_audit_log ORDER BY created_at").all().map(row => row.action);
  for (const action of ["account.register", "account.verify_email", "account.login", "artist.create"]) assert.ok(actions.includes(action), action);
  const dump = JSON.stringify(env.DB.raw.prepare("SELECT * FROM security_audit_log").all());
  assert.equal(dump.includes(PASSWORD), false);
});

test("studio listens count only once published and earnings are visible to members only", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "gains@example.mr");
  const outsider = await createVerifiedUser(env, "curieux@example.mr");
  const artist = await createArtist(env, user.cookie, "Dimi Test");
  const release = await createRelease(env, user.cookie, artist.id, { title: "Gains", releaseType: "single" });
  const upload = await uploadTrack(env, user.cookie, release.id, "Titre payé");
  const key = env.DB.raw.prepare("SELECT r2_key FROM tracks WHERE id = ?").get(upload.data.track.id).r2_key;

  // A draft cannot collect listens.
  assert.equal((await call(env, "/api/listens/start", { method: "POST", body: { key }, cookie: await listenerCookie(env) })).status, 404);
  await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: user.cookie, body: {} });
  const started = await call(env, "/api/listens/start", { method: "POST", body: { key }, ip: "10.9.9.9", cookie: await listenerCookie(env) });
  assert.equal(started.status, 201);
  // Pretend the listen started 40 seconds ago.
  env.DB.raw.prepare("UPDATE listen_tickets SET started_at = started_at - 40 WHERE id = ?").run(started.data.ticket);
  const done = await call(env, "/api/listens/complete", { method: "POST", body: { ticket: started.data.ticket }, ip: "10.9.9.9", cookie: await listenerCookie(env) });
  assert.equal(done.data.counted, true);
  const row = env.DB.raw.prepare("SELECT artist_key, artist_name FROM track_listens_daily").get();
  assert.equal(row.artist_key, `artist:${artist.id}`);
  assert.equal(row.artist_name, "Dimi Test");

  const earnings = await call(env, `/api/studio/artists/${artist.id}/earnings`, { cookie: user.cookie });
  assert.equal(earnings.status, 200);
  assert.equal(earnings.data.listens.allTime, 1);
  assert.equal(earnings.data.listens.topTracks[0].title, "Titre payé");
  assert.equal(earnings.data.months.length, 6);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/earnings`, { cookie: outsider.cookie })).status, 404);
  assert.equal((await call(env, `/api/studio/artists/${artist.id}/earnings`)).status, 401);
});

test("every catalogue, audio, ad and admin route needs a signed-in account", async () => {
  const env = makeEnv();
  env.MUSIC_STORE.seed("tracks/legacy.mp3", [9], { title: "Ancien", artist: "A" });
  for (const path of ["/api/tracks", "/api/audio/tracks/legacy.mp3", "/api/monetisation/config", "/api/ads/next?kind=banner", "/api/admin/session", "/api/studio/artists"]) {
    const result = await call(env, path, { origin: null });
    assert.equal(result.status, 401, path);
    assert.equal(result.data.loginRequired, true, path);
  }
  for (const path of ["/api/health", "/api/auth/session"]) {
    assert.equal((await call(env, path, { origin: null })).status, 200, path);
  }
  const tracks = await call(env, "/api/tracks", { origin: null, cookie: await listenerCookie(env) });
  assert.deepEqual(tracks.data.tracks.map(track => track.title), ["Ancien"]);
});

// ---------- Google sign-in ----------

function googleEnv() {
  return makeEnv({ GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret" });
}

/** Runs start + callback like a browser and returns the callback response. */
async function googleSignIn(env, profile, { code = "good-code", tamperState = false } = {}) {
  googleProfile = profile;
  const start = await call(env, "/api/auth/oauth/google/start", { origin: null });
  assert.equal(start.status, 302);
  const location = new URL(start.headers.get("Location"));
  assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(location.searchParams.get("redirect_uri"), ORIGIN + "/api/auth/oauth/google/callback");
  assert.equal(location.searchParams.get("code_challenge_method"), "S256");
  const stateCookie = start.headers.get("Set-Cookie").split(";")[0];
  const state = tamperState ? "x".repeat(43) : location.searchParams.get("state");
  return call(env, `/api/auth/oauth/google/callback?state=${state}&code=${code}`, { origin: null, cookie: stateCookie });
}

function sessionCookieFrom(response) {
  const cookies = response.headers.getSetCookie();
  return cookies.find(cookie => cookie.startsWith("__Host-mm_session=") && !cookie.includes("Max-Age=0"))?.split(";")[0];
}

test("Google sign-in creates a verified account and opens a session", async () => {
  const env = googleEnv();
  const session = await call(env, "/api/auth/session", { origin: null });
  assert.deepEqual(session.data.providers, ["google"]);
  assert.deepEqual((await call(makeEnv(), "/api/auth/session", { origin: null })).data.providers, []);

  const result = await googleSignIn(env, { sub: "g-1", email: "Aicha@Gmail.com", email_verified: true, name: "Aïcha" });
  assert.equal(result.status, 302);
  assert.equal(result.headers.get("Location"), ORIGIN + "/");
  const cookie = sessionCookieFrom(result.response);
  assert.ok(cookie);
  const me = await call(env, "/api/auth/session", { origin: null, cookie });
  assert.equal(me.data.user.email, "aicha@gmail.com");
  assert.equal(me.data.user.displayName, "Aïcha");
  assert.equal((await call(env, "/api/tracks", { origin: null, cookie })).status, 200);
  // A Google-only account has no password that could be guessed.
  const login = await call(env, "/api/auth/login", { method: "POST", body: { email: "aicha@gmail.com", password: "oauth-only" } });
  assert.equal(login.status, 401);

  // Signing in again reuses the same account.
  const again = await googleSignIn(env, { sub: "g-1", email: "aicha@gmail.com", email_verified: true, name: "Aïcha" });
  assert.equal(again.status, 302);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
});

test("Google sign-in rejects a forged state, a bad code and unverified addresses", async () => {
  const env = googleEnv();
  const profile = { sub: "g-2", email: "x@gmail.com", email_verified: true, name: "X" };
  const forged = await googleSignIn(env, profile, { tamperState: true });
  assert.equal(forged.headers.get("Location"), ORIGIN + "/?connexion=erreur");
  assert.equal(sessionCookieFrom(forged.response), undefined);
  const badCode = await googleSignIn(env, profile, { code: "bad-code" });
  assert.equal(badCode.headers.get("Location"), ORIGIN + "/?connexion=erreur");
  const unverified = await googleSignIn(env, { ...profile, email_verified: false });
  assert.equal(unverified.headers.get("Location"), ORIGIN + "/?connexion=non-verifiee");
  const missing = await call(env, "/api/auth/oauth/google/callback?state=a&code=b", { origin: null });
  assert.equal(missing.headers.get("Location"), ORIGIN + "/?connexion=erreur");
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
  assert.equal((await call(makeEnv(), "/api/auth/oauth/google/start", { origin: null })).status, 404);
});

test("Google sign-in links existing accounts and evicts unconfirmed squatters", async () => {
  const env = googleEnv();
  // Someone registered the address without owning the mailbox.
  const squatter = await call(env, "/api/auth/register", { method: "POST", body: { email: "victime@gmail.com", password: PASSWORD, displayName: "Squatteur" } });
  assert.equal(squatter.status, 202);
  const result = await googleSignIn(env, { sub: "g-3", email: "victime@gmail.com", email_verified: true, name: "Victime" });
  assert.ok(sessionCookieFrom(result.response));
  const login = await call(env, "/api/auth/login", { method: "POST", body: { email: "victime@gmail.com", password: PASSWORD } });
  assert.equal(login.status, 401);

  // A confirmed account keeps its password and gains Google sign-in.
  const owner = await createVerifiedUser(env, "proprio@gmail.com");
  const linked = await googleSignIn(env, { sub: "g-4", email: "proprio@gmail.com", email_verified: true, name: "Proprio" });
  const cookie = sessionCookieFrom(linked.response);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie })).data.user.id, owner.id);
  assert.equal((await call(env, "/api/auth/login", { method: "POST", body: { email: "proprio@gmail.com", password: PASSWORD } })).status, 200);
});

// ---------- distribution ----------

function fakePng(width, height) {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

async function putCover(env, cookie, releaseId, bytes, type = "image/png") {
  return call(env, `/api/studio/releases/${releaseId}/cover`, {
    method: "PUT", cookie, raw: bytes, headers: { "Content-Type": type, "Content-Length": String(bytes.byteLength) }
  });
}

test("distribution: checklist, request, admin workflow and package", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "distrib@example.mr");
  const artist = await createArtist(env, owner.cookie, "Vieux Farka Test");
  const release = await createRelease(env, owner.cookie, artist.id, { title: "Sahara", releaseType: "single" });
  const mp3 = await uploadTrack(env, owner.cookie, release.id, "Version MP3");
  const wav = await uploadTrack(env, owner.cookie, release.id, "Désert", { "Content-Type": "audio/wav" });
  assert.equal(wav.status, 201);
  await call(env, `/api/studio/tracks/${mp3.data.track.id}`, { method: "DELETE", cookie: owner.cookie });
  const base = `/api/studio/releases/${release.id}`;

  let state = await call(env, `${base}/distribution`, { origin: null, cookie: owner.cookie });
  assert.equal(state.status, 200);
  assert.equal(state.data.ready, false);
  assert.equal(state.data.presence.filled, 0);
  await call(env, `/api/studio/artists/${artist.id}`, { method: "PATCH", cookie: owner.cookie, body: { youtubeUrl: "https://www.youtube.com/@vieux", tiktokUrl: "https://www.tiktok.com/@vieux" } });
  const failing = state.data.checklist.filter(item => !item.ok).map(item => item.id).sort();
  assert.deepEqual(failing, ["cover", "credits", "date", "published", "rights"]);

  // Covers must be square and large enough; 1400 px is accepted but not enough to distribute.
  assert.equal((await putCover(env, owner.cookie, release.id, fakePng(3000, 2000))).status, 400);
  assert.equal((await putCover(env, owner.cookie, release.id, fakePng(800, 800))).status, 400);
  assert.equal((await putCover(env, owner.cookie, release.id, new Uint8Array([1, 2, 3]), "image/gif")).status, 415);
  state = await putCover(env, owner.cookie, release.id, fakePng(1400, 1400));
  assert.equal(state.status, 200);
  assert.equal(state.data.checklist.find(item => item.id === "cover").ok, false);
  state = await putCover(env, owner.cookie, release.id, fakePng(3000, 3000));
  assert.equal(state.data.checklist.find(item => item.id === "cover").ok, true);
  assert.equal([...env.MUSIC_STORE.objects.keys()].filter(key => key.startsWith("covers/")).length, 1, "the replaced cover is deleted");

  await call(env, `${base}/submit`, { method: "POST", cookie: owner.cookie, body: {} });
  const trackId = wav.data.track.id;
  assert.equal((await call(env, `/api/studio/tracks/${trackId}/credits`, { method: "PATCH", cookie: owner.cookie, body: { isrc: "bad" } })).status, 400);
  await call(env, `/api/studio/tracks/${trackId}/credits`, { method: "PATCH", cookie: owner.cookie, body: { songwriters: "Aïcha Mint Test", producers: "Studio Nouakchott", isrc: "MR-AB1-26-00001" } });
  state = await call(env, `${base}/distribution-info`, { method: "PATCH", cookie: owner.cookie, body: { copyrightLine: "© 2026 Vieux Farka Test", phonographicLine: "℗ 2026 Vieux Farka Test", upc: "123456789012", releaseDate: "2026-12-01" } });
  assert.equal(state.data.ready, true, JSON.stringify(state.data.checklist));
  assert.equal(state.data.tracks[0].isrc, "MRAB12600001");

  // Only an owner can request, with platforms and a rights statement.
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body: { platforms: ["youtube"], rightsConfirmed: false } })).status, 400);
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body: { platforms: ["napster"], rightsConfirmed: true } })).status, 400);
  const outsider = await createVerifiedUser(env, "outsider@example.mr");
  assert.equal((await call(env, `${base}/distribution`, { origin: null, cookie: outsider.cookie })).status, 404);
  const requested = await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body: { platforms: ["youtube", "spotify", "youtube"], rightsConfirmed: true } });
  assert.equal(requested.status, 201, JSON.stringify(requested.data));
  assert.equal(requested.data.request.status, "pending");
  assert.deepEqual(requested.data.request.platforms, ["youtube", "spotify"]);
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body: { platforms: ["youtube"], rightsConfirmed: true } })).status, 409);
  // Everything is locked while the request is in progress.
  assert.equal((await putCover(env, owner.cookie, release.id, fakePng(3000, 3000))).status, 409);
  assert.equal((await call(env, `/api/studio/tracks/${trackId}/credits`, { method: "PATCH", cookie: owner.cookie, body: { songwriters: "X" } })).status, 409);

  // Admin side.
  const admin = { origin: null, cookie: owner.cookie, headers: { Authorization: "Bearer admin-token" } };
  assert.equal((await call(env, "/api/admin/distribution", { origin: null, cookie: owner.cookie })).status, 401);
  const list = await call(env, "/api/admin/distribution", admin);
  assert.equal(list.data.requests.length, 1);
  const id = list.data.requests[0].id;
  assert.equal(list.data.requests[0].artistName, "Vieux Farka Test");
  const patch = body => call(env, `/api/admin/distribution/${id}`, { ...admin, method: "PATCH", body });
  assert.equal((await patch({ status: "live" })).status, 409);
  assert.equal((await patch({ status: "approved" })).data.request.status, "approved");
  assert.equal((await patch({ status: "delivered", partnerReference: "FUGA-123" })).data.request.partnerReference, "FUGA-123");
  assert.equal((await patch({ links: { youtube: "javascript:alert(1)" } })).status, 400);
  const live = await patch({ status: "live", links: { youtube: "https://music.youtube.com/playlist?list=abc", spotify: "https://open.spotify.com/album/xyz" } });
  assert.equal(live.data.request.status, "live");
  assert.ok(outbox.some(message => message.subject.includes("en ligne")), "the owner is told by email");

  const pack = await call(env, `/api/admin/distribution/${id}/package`, admin);
  assert.equal(pack.data.release.upc, "123456789012");
  assert.equal(pack.data.tracks[0].songwriters, "Aïcha Mint Test");
  assert.deepEqual(pack.data.artistLinks, { YouTube: "https://www.youtube.com/@vieux", TikTok: "https://www.tiktok.com/@vieux" });
  const file = await call(env, pack.data.tracks[0].file, admin);
  assert.equal(file.status, 200);
  assert.equal((await call(env, pack.data.release.cover.file, admin)).status, 200);

  state = await call(env, `${base}/distribution`, { origin: null, cookie: owner.cookie });
  assert.equal(state.data.request.links.spotify, "https://open.spotify.com/album/xyz");
  assert.equal(state.data.presence.filled, 2);
  assert.equal(state.data.presence.social, 2);
  assert.equal(state.data.presence.youtube, true);
  // Published covers show in the catalogue for signed-in members.
  const catalogueTrack = (await catalogue(env)).find(track => track.title === "Désert");
  assert.equal(catalogueTrack.coverUrl, `/api/covers/${release.id}`);
  assert.equal((await call(env, catalogueTrack.coverUrl, { origin: null, cookie: outsider.cookie })).status, 200);
  assert.equal((await call(env, catalogueTrack.coverUrl, { origin: null })).status, 401);
});

test("distribution: rejection needs a reason and pending requests can be cancelled", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "rejet@example.mr");
  const artist = await createArtist(env, owner.cookie, "Groupe Test");
  const release = await createRelease(env, owner.cookie, artist.id, { title: "Nuit", releaseType: "single" });
  const wav = await uploadTrack(env, owner.cookie, release.id, "Nuit", { "Content-Type": "audio/flac" });
  const base = `/api/studio/releases/${release.id}`;
  await putCover(env, owner.cookie, release.id, fakePng(3000, 3000));
  await call(env, `${base}/submit`, { method: "POST", cookie: owner.cookie, body: {} });
  await call(env, `/api/studio/tracks/${wav.data.track.id}/credits`, { method: "PATCH", cookie: owner.cookie, body: { songwriters: "Groupe Test" } });
  await call(env, `${base}/distribution-info`, { method: "PATCH", cookie: owner.cookie, body: { copyrightLine: "© 2026 G", phonographicLine: "℗ 2026 G" } });
  const body = { platforms: ["boomplay"], rightsConfirmed: true };
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body })).status, 201);
  const cancelled = await call(env, `${base}/distribution/cancel`, { method: "POST", cookie: owner.cookie, body: {} });
  assert.equal(cancelled.data.request.status, "cancelled");
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body })).status, 201);
  const admin = { origin: null, cookie: owner.cookie, headers: { Authorization: "Bearer admin-token" } };
  const id = (await call(env, "/api/admin/distribution?status=pending", admin)).data.requests[0].id;
  assert.equal((await call(env, `/api/admin/distribution/${id}`, { ...admin, method: "PATCH", body: { status: "rejected" } })).status, 400);
  const rejected = await call(env, `/api/admin/distribution/${id}`, { ...admin, method: "PATCH", body: { status: "rejected", note: "Pochette floue" } });
  assert.equal(rejected.data.request.status, "rejected");
  // After a rejection the artist can fix the release and ask again.
  assert.equal((await putCover(env, owner.cookie, release.id, fakePng(3000, 3000))).status, 200);
  assert.equal((await call(env, `${base}/distribution`, { method: "POST", cookie: owner.cookie, body })).status, 201);
});

// ---------- artist payouts ----------

test("payouts: owner sets the mobile money account, admin pays the closed-month balance", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "paie@example.mr", "Owner");
  const editor = await createVerifiedUser(env, "paie-editor@example.mr", "Editor");
  const stranger = await createVerifiedUser(env, "paie-stranger@example.mr", "Stranger");
  const artist = await createArtist(env, owner.cookie, "Dimi Paie Test");
  await call(env, `/api/studio/artists/${artist.id}/invitations`, { method: "POST", cookie: owner.cookie, body: { email: editor.email } });
  await call(env, "/api/studio/invitations/accept", { method: "POST", cookie: editor.cookie, body: { token: lastTokenFor(editor.email, "invitation") } });
  const path = `/api/studio/artists/${artist.id}/payout-method`;

  let state = await call(env, path, { origin: null, cookie: owner.cookie });
  assert.equal(state.status, 200);
  assert.equal(state.data.method, null);
  assert.equal(state.data.canEdit, true);
  assert.equal((await call(env, path, { origin: null, cookie: stranger.cookie })).status, 404);
  assert.equal((await call(env, path, { method: "PUT", cookie: editor.cookie, body: { provider: "bankily", phone: "22123456", holderName: "Editor" } })).status, 403, "editors cannot redirect payments");
  assert.equal((await call(env, path, { method: "PUT", cookie: owner.cookie, origin: "https://evil.example", body: { provider: "bankily", phone: "22123456", holderName: "Dimi" } })).status, 403);
  assert.equal((await call(env, path, { method: "PUT", cookie: owner.cookie, body: { provider: "paypal", phone: "22123456", holderName: "Dimi" } })).status, 400);
  assert.equal((await call(env, path, { method: "PUT", cookie: owner.cookie, body: { provider: "bankily", phone: "5212345", holderName: "Dimi" } })).status, 400);

  const before = outbox.length;
  state = await call(env, path, { method: "PUT", cookie: owner.cookie, body: { provider: "bankily", phone: "+222 22 12 34 56", holderName: "Dimi Mint Abba" } });
  assert.equal(state.status, 200);
  assert.deepEqual([state.data.method.provider, state.data.method.phone, state.data.method.holderName], ["bankily", "22123456", "Dimi Mint Abba"]);
  assert.ok(outbox.slice(before).some(message => message.to[0] === owner.email && message.subject.includes("Moyen de paiement modifié")), "owners are told by email");
  assert.ok(!outbox.slice(before).some(message => message.text.includes("22123456")), "the full number is never emailed");
  const editorView = await call(env, path, { origin: null, cookie: editor.cookie });
  assert.equal(editorView.data.canEdit, false);
  assert.equal(editorView.data.method.phone, "22 •• •• 56");
  assert.equal(editorView.data.method.holderName, "");

  // 400 MRU of ads last month and 300 MRU this month on the artist's tracks (60 % share).
  const db = env.DB.raw;
  const now = new Date();
  const thisMonth = now.toISOString().slice(0, 7);
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  db.prepare("INSERT INTO ad_campaigns (id, advertiser, title, kind, media_key, media_type, price_mru, target_impressions) VALUES (?, ?, ?, 'audio', ?, 'audio/mpeg', 1000, 1000)")
    .run("11111111-1111-1111-1111-111111111111", "Banque", "Pub", "ads/11111111-1111-1111-1111-111111111111.mp3");
  const impressions = db.prepare("INSERT INTO ad_impressions_daily (day, campaign_id, r2_key, artist_key, artist_name, impressions) VALUES (?, '11111111-1111-1111-1111-111111111111', 'tracks/x.mp3', ?, 'Dimi Paie Test', ?)");
  impressions.run(`${lastMonth}-10`, `artist:${artist.id}`, 1000);
  impressions.run(`${thisMonth}-01`, `artist:${artist.id}`, 500);

  const admin = { origin: null, cookie: stranger.cookie, headers: { Authorization: "Bearer admin-token" } };
  assert.equal((await call(env, "/api/admin/payouts/due", { origin: null, cookie: owner.cookie })).status, 401);
  let due = await call(env, "/api/admin/payouts/due", admin);
  assert.equal(due.status, 200);
  assert.equal(due.data.closedMonth, lastMonth);
  let row = due.data.artists.find(item => item.artistKey === `artist:${artist.id}`);
  assert.equal(row.balanceMru, 600, "only the closed month counts: 60 % of 1000 MRU");
  assert.equal(row.payable, true);
  assert.equal(row.payoutMethod.phone, "22123456");

  const sent = outbox.length;
  const paid = await call(env, "/api/admin/payouts", { ...admin, method: "POST", body: { artistKey: row.artistKey, artistName: row.artistName, month: lastMonth, amountMru: 600, method: "Bankily 22123456", reference: "TX-42" } });
  assert.equal(paid.status, 201);
  assert.ok(outbox.slice(sent).some(message => message.to[0] === owner.email && message.subject.includes("600 MRU")), "the artist is told about the payment");
  due = await call(env, "/api/admin/payouts/due", admin);
  assert.equal(due.data.artists.find(item => item.artistKey === row.artistKey), undefined, "nothing left to pay for closed months");

  const earnings = await call(env, `/api/studio/artists/${artist.id}/earnings`, { origin: null, cookie: editor.cookie });
  assert.equal(earnings.data.balanceMru, 300, "the running month stays on the balance");
  assert.equal(earnings.data.payouts[0].reference, "TX-42");

  // Below the minimum, the balance is carried over.
  impressions.run(`${lastMonth}-11`, `artist:${artist.id}`, 100);
  due = await call(env, "/api/admin/payouts/due", admin);
  row = due.data.artists.find(item => item.artistKey === `artist:${artist.id}`);
  assert.equal(row.balanceMru, 60);
  assert.equal(row.payable, false);
  assert.equal(due.data.totals.carriedOverMru, 60);

  state = await call(env, path, { method: "DELETE", cookie: owner.cookie });
  assert.equal(state.data.method, null);
  // The owner can remove the account; nothing is left in the database.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM artist_payout_methods").get().n, 0);
});

test("treasurer: pays artists with their own account, within the balance; monthly emails go out once", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "tresor-artiste@example.mr", "Owner");
  const treasurer = await createVerifiedUser(env, "tresorier@example.mr", "Tréso");
  const someone = await createVerifiedUser(env, "quelquun@example.mr", "Someone");
  const artist = await createArtist(env, owner.cookie, "Ooleya Tresor Test");
  await call(env, `/api/studio/artists/${artist.id}/payout-method`, { method: "PUT", cookie: owner.cookie, body: { provider: "sedad", phone: "46123456", holderName: "Ooleya" } });
  const db = env.DB.raw;
  const now = new Date();
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  db.prepare("INSERT INTO ad_campaigns (id, advertiser, title, kind, media_key, media_type, price_mru, target_impressions) VALUES (?, 'Banque', 'Pub', 'audio', ?, 'audio/mpeg', 1000, 1000)")
    .run("33333333-3333-3333-3333-333333333333", "ads/33333333-3333-3333-3333-333333333333.mp3");
  db.prepare("INSERT INTO ad_impressions_daily (day, campaign_id, r2_key, artist_key, artist_name, impressions) VALUES (?, '33333333-3333-3333-3333-333333333333', 'tracks/t.mp3', ?, 'Ooleya Tresor Test', 1000)")
    .run(`${lastMonth}-05`, `artist:${artist.id}`);

  // Without the role, the treasury is closed.
  assert.equal((await call(env, "/api/treasury/payouts/due", { origin: null, cookie: treasurer.cookie })).status, 403);
  assert.equal((await call(env, "/api/treasury/payouts/due", { origin: null })).status, 401);

  const admin = { origin: null, cookie: someone.cookie, headers: { Authorization: "Bearer admin-token" } };
  assert.equal((await call(env, "/api/admin/treasurers", { ...admin, method: "POST", body: { email: "inconnu@example.mr" } })).status, 404);
  const granted = await call(env, "/api/admin/treasurers", { ...admin, method: "POST", body: { email: "Tresorier@example.mr" } });
  assert.equal(granted.status, 200);
  assert.equal(granted.data.treasurers[0].email, treasurer.email);
  const treasurerSession = await call(env, "/api/auth/session", { origin: null, cookie: treasurer.cookie });
  assert.equal(treasurerSession.data.user.isTreasurer, true, "the session tells the app to show the payments page");
  assert.equal(treasurerSession.data.user.isPlatformAdmin, false);
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: someone.cookie })).data.user.isTreasurer, false);
  assert.equal((await call(env, "/api/admin/treasurers", { origin: null, cookie: treasurer.cookie, method: "POST", body: { email: someone.email } })).status, 401, "a treasurer cannot name other treasurers");

  const due = await call(env, "/api/treasury/payouts/due", { origin: null, cookie: treasurer.cookie });
  assert.equal(due.status, 200);
  const row = due.data.artists[0];
  assert.equal(row.balanceMru, 600);
  assert.equal(row.payoutMethod.recentlyChanged, true, "a just-set account is flagged");
  assert.equal((await call(env, "/api/treasury/payouts", { origin: null, cookie: treasurer.cookie })).status, 404);

  const pay = body => call(env, "/api/treasury/payouts", { method: "POST", cookie: treasurer.cookie, body: { artistKey: row.artistKey, artistName: row.artistName, month: due.data.closedMonth, method: "Sedad 46123456", ...body } });
  assert.equal((await pay({ amountMru: 600, reference: "" })).status, 400, "the reference is required");
  assert.equal((await pay({ amountMru: 601, reference: "TX-9" })).status, 400, "cannot pay more than the balance");
  assert.equal((await call(env, "/api/treasury/payouts", { method: "POST", cookie: treasurer.cookie, origin: "https://evil.example", body: {} })).status, 403);
  assert.equal((await pay({ amountMru: 600, reference: "TX-9" })).status, 201);
  assert.equal(db.prepare("SELECT recorded_by_user_id AS who FROM artist_payouts").get().who, treasurer.id);
  assert.equal((await pay({ amountMru: 1, reference: "TX-10" })).status, 400, "nothing left to pay");
  assert.equal((await call(env, `/api/admin/payouts/${db.prepare("SELECT id FROM artist_payouts").get().id}`, { origin: null, cookie: treasurer.cookie, method: "DELETE" })).status, 401, "only the admin can cancel a payment");

  // Monthly cycle: one list from the 5th, one reminder from the 12th, never twice.
  db.prepare("DELETE FROM artist_payouts").run();
  const { runPayoutCycle } = await import("../src/server/monetisation.js");
  const day = d => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d, 9));
  const teamMails = () => outbox.filter(message => message.to[0] === treasurer.email && /Paiements des artistes|Rappel/.test(message.subject));
  await runPayoutCycle(env, day(3));
  assert.equal(teamMails().length, 0, "nothing before the 5th");
  await runPayoutCycle(env, day(5));
  await runPayoutCycle(env, day(6));
  assert.equal(teamMails().length, 1, "the list is sent once");
  assert.ok(teamMails()[0].subject.includes("600 MRU"));
  await runPayoutCycle(env, day(12));
  await runPayoutCycle(env, day(13));
  assert.equal(teamMails().length, 2, "one reminder");
  assert.ok(teamMails()[1].subject.startsWith("Rappel"));

  // Removing the role closes the treasury again.
  await call(env, `/api/admin/treasurers/${treasurer.id}`, { ...admin, method: "DELETE" });
  assert.equal((await call(env, "/api/auth/session", { origin: null, cookie: treasurer.cookie })).data.user.isTreasurer, false);
  assert.equal((await call(env, "/api/treasury/payouts/due", { origin: null, cookie: treasurer.cookie })).status, 403);
});

test("share pages: public track and artist pages, 30-second extract, nothing private leaks", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "partage@example.mr");
  const artist = await createArtist(env, owner.cookie, "Noura <Partage>");
  const release = await createRelease(env, owner.cookie, artist.id, { title: "Sahel & Co", releaseType: "single" });
  const uploaded = await uploadTrack(env, owner.cookie, release.id, 'Titre "<script>alert(1)</script>"');
  assert.equal(uploaded.status, 201);
  assert.equal((await putCover(env, owner.cookie, release.id, fakePng(3000, 3000))).status, 200);
  const key = env.DB.raw.prepare("SELECT r2_key FROM tracks WHERE id = ?").get(uploaded.data.track.id).r2_key;
  const file = key.slice("tracks/".length);
  const slug = env.DB.raw.prepare("SELECT slug FROM artists WHERE id = ?").get(artist.id).slug;
  const visitor = { origin: null };
  const html = async path => {
    const result = await call(env, path, visitor);
    return { ...result, body: await result.response.text() };
  };

  // Draft: no page, no extract, no cover, no artist track list.
  assert.equal((await html(`/t/${file}`)).status, 404);
  assert.equal((await call(env, `/api/public/preview/${file}`, visitor)).status, 404);
  assert.equal((await call(env, `/api/public/cover/${release.id}`, visitor)).status, 404);
  assert.doesNotMatch((await html(`/a/${slug}`)).body, new RegExp(file));

  await call(env, `/api/studio/releases/${release.id}/submit`, { method: "POST", cookie: owner.cookie, body: {} });

  const page = await html(`/t/${file}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Type"), /text\/html/);
  assert.match(page.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  assert.equal(page.headers.get("X-Frame-Options"), "DENY");
  assert.match(page.body, /<meta property="og:title" content="Titre &quot;&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot; — Noura &lt;Partage&gt; \| MrMusify">/);
  assert.doesNotMatch(page.body, /<script>alert/, "titles are escaped");
  assert.match(page.body, new RegExp(`og:image" content="${ORIGIN}/api/public/cover/${release.id}"`));
  assert.match(page.body, new RegExp(`/api/public/preview/${file}`));
  assert.match(page.body, new RegExp(`href="/a/${slug}"`));
  assert.match(page.body, /\?track=tracks%2F/);

  // Extract and cover are open to visitors; the full file still needs an account.
  const preview = await call(env, `/api/public/preview/${file}`, visitor);
  assert.equal(preview.status, 200);
  assert.equal((await call(env, `/api/public/preview/${file}`, { ...visitor, headers: { Range: "bytes=1-2" } })).status, 206);
  assert.equal((await call(env, `/api/public/cover/${release.id}`, visitor)).status, 200);
  assert.equal((await call(env, `/api/audio/${key}`, visitor)).status, 401);
  assert.equal((await call(env, `/api/public/unknown`, visitor)).status, 404);

  const artistPage = await html(`/a/${slug}`);
  assert.equal(artistPage.status, 200);
  assert.match(artistPage.body, /Noura &lt;Partage&gt;/);
  assert.match(artistPage.body, new RegExp(`href="/t/${file}"`));
  assert.equal((await html("/a/inconnu")).status, 404);
  assert.equal((await html("/a/..%2Fetc")).status, 404);

  // Admin uploads have a page too (default image); odd file names are refused.
  env.MUSIC_STORE.seed("tracks/11111111-2222-4333-8444-555555555555.mp3", [1, 2, 3], { title: "Titre admin", artist: "Artiste admin" });
  const adminPage = await html("/t/11111111-2222-4333-8444-555555555555.mp3");
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.body, /og-default\.jpg/);
  env.MUSIC_STORE.seed("tracks/legacy.mp3", [1], { title: "Ancien" });
  assert.equal((await html("/t/legacy.mp3")).status, 404);

  // Archiving takes the page, the extract and the cover down again.
  await call(env, `/api/studio/releases/${release.id}/archive`, { method: "POST", cookie: owner.cookie, body: {} });
  assert.equal((await html(`/t/${file}`)).status, 404);
  assert.equal((await call(env, `/api/public/preview/${file}`, visitor)).status, 404);
  assert.equal((await call(env, `/api/public/cover/${release.id}`, visitor)).status, 404);
});

test("share extract keeps about 30 seconds, never the whole of a long file", () => {
  const object = size => ({ size });
  // 4-minute MP3 of 8 MB with a known duration: 30/240 of the file.
  assert.equal(previewLength({ file: "a.mp3", object: object(8_000_000), durationSeconds: 240 }), 1_000_000);
  // Unknown duration: 30 s at 192 kbit/s, or CD-quality for WAV.
  assert.equal(previewLength({ file: "a.mp3", object: object(8_000_000), durationSeconds: null }), 720_000);
  assert.equal(previewLength({ file: "a.wav", object: object(50_000_000), durationSeconds: null }), 5_292_000);
  // A short file is served whole.
  assert.equal(previewLength({ file: "a.mp3", object: object(5), durationSeconds: null }), 5);
});

test("content types: series rules, catalogue type, admin corrections and share kicker", async () => {
  const env = makeEnv();
  const owner = await createVerifiedUser(env, "podcast@example.mr");
  const artist = await createArtist(env, owner.cookie, "Voix du Sahel");

  assert.equal((await call(env, `/api/studio/artists/${artist.id}/releases`, { method: "POST", cookie: owner.cookie, body: { title: "X", releaseType: "single", category: "rap" } })).status, 400);

  // A podcast "album" (series) can publish with a single episode; a music album cannot.
  const series = await createRelease(env, owner.cookie, artist.id, { title: "Parlons vrai", releaseType: "album", category: "podcast" });
  assert.equal(series.category, "podcast");
  const music = await createRelease(env, owner.cookie, artist.id, { title: "Album", releaseType: "album" });
  assert.equal(music.category, "music");
  const episode = await uploadTrack(env, owner.cookie, series.id, "Épisode 1");
  assert.equal(episode.status, 201);
  await uploadTrack(env, owner.cookie, music.id, "Seul titre");
  assert.equal((await call(env, `/api/studio/releases/${music.id}/submit`, { method: "POST", cookie: owner.cookie, body: {} })).status, 400);
  const published = await call(env, `/api/studio/releases/${series.id}/submit`, { method: "POST", cookie: owner.cookie, body: {} });
  assert.equal(published.status, 200, JSON.stringify(published.data));

  const track = (await catalogue(env)).find(item => item.title === "Épisode 1");
  assert.equal(track.category, "podcast");
  assert.equal(track.releaseId, series.id);
  const file = track.key.slice("tracks/".length);
  assert.match(await (await call(env, `/t/${file}`, { origin: null })).response.text(), /PODCAST/);

  // Admin correction of a published release: token required, value validated.
  const path = `/api/admin/releases/${series.id}/category`;
  assert.equal((await call(env, path, { method: "PATCH", cookie: owner.cookie, body: { category: "humour" } })).status, 401);
  const auth = { Authorization: "Bearer admin-token" };
  assert.equal((await call(env, path, { method: "PATCH", cookie: owner.cookie, headers: auth, body: { category: "rap" } })).status, 400);
  assert.equal((await call(env, "/api/admin/releases/00000000-0000-4000-8000-000000000000/category", { method: "PATCH", cookie: owner.cookie, headers: auth, body: { category: "humour" } })).status, 404);
  assert.equal((await call(env, path, { method: "PATCH", cookie: owner.cookie, headers: auth, body: { category: "humour" } })).status, 200);
  assert.equal((await catalogue(env)).find(item => item.title === "Épisode 1").category, "humour");

  // Admin uploads carry a type, defaulting to music; legacy files count as music.
  env.MUSIC_STORE.seed("tracks/ancien.mp3", [1], { title: "Ancien", artist: "A" });
  const upload = await call(env, "/api/upload", {
    method: "POST", cookie: owner.cookie, raw: new Uint8Array([1, 2]),
    headers: { ...auth, "Content-Type": "audio/mpeg", "Content-Length": "2", "X-Track-Title": "Prêche", "X-Track-Artist": "Imam", "X-Track-Category": "religious" }
  });
  assert.equal(upload.status, 201);
  const badUpload = await call(env, "/api/upload", {
    method: "POST", cookie: owner.cookie, raw: new Uint8Array([1, 2]),
    headers: { ...auth, "Content-Type": "audio/mpeg", "Content-Length": "2", "X-Track-Title": "X", "X-Track-Artist": "Y", "X-Track-Category": "rap" }
  });
  assert.equal(badUpload.status, 400);
  const all = await catalogue(env);
  assert.equal(all.find(item => item.title === "Prêche").category, "religious");
  assert.equal(all.find(item => item.title === "Ancien").category, "music");
});

test("listener preferences: validated, same-origin, reflected in the session", async () => {
  const env = makeEnv();
  const user = await createVerifiedUser(env, "fidele@example.mr");
  const session = async () => (await call(env, "/api/auth/session", { origin: null, cookie: user.cookie })).data.user;
  assert.deepEqual((await session()).hiddenCategories, []);
  assert.equal((await session()).preferencesSet, false);

  assert.equal((await call(env, "/api/auth/preferences", { method: "PUT", body: { hiddenCategories: ["music"] } })).status, 401);
  assert.equal((await call(env, "/api/auth/preferences", { method: "PUT", cookie: user.cookie, origin: "https://evil.example", body: { hiddenCategories: ["music"] } })).status, 403);
  assert.equal((await call(env, "/api/auth/preferences", { method: "PUT", cookie: user.cookie, body: { hiddenCategories: ["rap"] } })).status, 400);
  assert.equal((await call(env, "/api/auth/preferences", { method: "PUT", cookie: user.cookie, body: { hiddenCategories: "music" } })).status, 400);

  const saved = await call(env, "/api/auth/preferences", { method: "PUT", cookie: user.cookie, body: { hiddenCategories: ["podcast", "music", "music"] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual((await session()).hiddenCategories, ["music", "podcast"]);
  assert.equal((await session()).preferencesSet, true);

  // "Tout voir": an empty list is a valid, recorded choice.
  assert.equal((await call(env, "/api/auth/preferences", { method: "PUT", cookie: user.cookie, body: { hiddenCategories: [] } })).status, 200);
  assert.deepEqual((await session()).hiddenCategories, []);
  assert.equal((await session()).preferencesSet, true);
});
