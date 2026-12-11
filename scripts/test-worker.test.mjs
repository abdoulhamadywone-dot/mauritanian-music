import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

function makeR2Object(key, bytes, customMetadata = {}, contentType = "audio/mpeg") {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    key,
    size: data.byteLength,
    uploaded: new Date("2026-01-01T00:00:00.000Z"),
    customMetadata,
    httpMetadata: { contentType },
    httpEtag: '"test-etag"',
    writeHttpMetadata(headers) {
      headers.set("Content-Type", contentType);
    },
    data
  };
}

function makeEnv(initial = []) {
  const objects = new Map(initial.map(object => [object.key, object]));
  let activeHeadRequests = 0;
  let maxConcurrentHeadRequests = 0;
  const store = {
    get maxConcurrentHeadRequests() { return maxConcurrentHeadRequests; },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const all = [...objects.values()].filter(object => object.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
      const offset = cursor ? Number(cursor) : 0;
      const page = all.slice(offset, offset + limit);
      const truncated = offset + page.length < all.length;
      return { objects: page, truncated, cursor: truncated ? String(offset + page.length) : undefined };
    },
    async head(key) {
      activeHeadRequests += 1;
      maxConcurrentHeadRequests = Math.max(maxConcurrentHeadRequests, activeHeadRequests);
      await Promise.resolve();
      const object = objects.get(key);
      activeHeadRequests -= 1;
      if (!object) return null;
      return makeR2Object(object.key, object.data, object.customMetadata, object.httpMetadata.contentType);
    },
    async put(key, body, options = {}) {
      const data = new Uint8Array(await new Response(body).arrayBuffer());
      objects.set(key, makeR2Object(key, data, options.customMetadata, options.httpMetadata?.contentType));
      return { key };
    },
    async get(key, options = {}) {
      const object = objects.get(key);
      if (!object) return null;
      const range = options.range;
      const data = range
        ? object.data.slice(range.offset, range.offset + range.length)
        : object.data;
      return { body: new Response(data).body };
    },
    async delete(key) {
      objects.delete(key);
    },
    objects
  };
  return { MUSIC_STORE: store, UPLOAD_TOKEN: "test-upload-token", ASSETS: { fetch: async () => new Response("asset") } };
}

async function call(env, path, init = {}) {
  return worker.fetch(new Request("https://music.example" + path, init), env);
}

test("health reports R2 and D1 configuration without exposing secrets", async () => {
  const env = makeEnv();
  env.DB = { prepare: sql => ({ first: async () => ({ ok: sql === "SELECT 1 AS ok" ? 1 : 0 }) }) };
  const response = await call(env, "/api/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "MrMusify",
    r2Configured: true,
    d1Configured: true,
    d1Connected: true,
    accountsEnabled: false,
    registrationOpen: false
  });
});

test("API responses carry security headers, errors included", async () => {
  const env = makeEnv();
  env.DB = { prepare: () => ({ first: async () => ({ ok: 1 }) }) };
  for (const path of ["/api/health", "/api/route-inexistante"]) {
    const response = await call(env, path);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", path);
    assert.equal(response.headers.get("X-Frame-Options"), "DENY", path);
    assert.match(response.headers.get("Strict-Transport-Security"), /max-age=31536000/, path);
    assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/, path);
  }
});

test("the static site sends its security headers and needs no inline script", async () => {
  const { readFile } = await import("node:fs/promises");
  const headers = await readFile(new URL("../public/_headers", import.meta.url), "utf8");
  assert.match(headers, /^\/\*$/m);
  assert.match(headers, /Content-Security-Policy: .*script-src 'self'[^;]*;.*frame-ancestors 'none'/);
  assert.match(headers, /Strict-Transport-Security: max-age=31536000/);
  for (const file of ["main.js", "studio.js", "admin.js", "admin-monetisation.js", "admin-distribution.js"]) {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /\son[a-z]+="/, `${file} must not use inline event handlers (blocked by the CSP)`);
  }
});

test("health remains available when D1 is absent or unreachable", async () => {
  const env = makeEnv();
  env.DB = { prepare: () => ({ first: async () => { throw new Error("offline"); } }) };
  const response = await call(env, "/api/health");
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.d1Configured, true);
  assert.equal(data.d1Connected, false);
});

test("catalogue returns R2 metadata and encoded playback URL", async () => {
  const env = makeEnv([
    makeR2Object("tracks/song one.mp3", [1, 2, 3], {
      title: "Song One", artist: "Artist One", genre: "Afro", language: "Pulaar"
    })
  ]);
  const response = await call(env, "/api/tracks");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.tracks.length, 1);
  assert.equal(data.tracks[0].title, "Song One");
  assert.equal(data.tracks[0].artist, "Artist One");
  assert.equal(data.tracks[0].language, "Pulaar");
  assert.equal(data.tracks[0].url, "/api/audio/tracks/song%20one.mp3");
});

test("upload rejects missing and incorrect bearer tokens", async () => {
  const env = makeEnv();
  const request = new Request("https://music.example/api/upload", {
    method: "POST",
    headers: { "Content-Type": "audio/mpeg", "Content-Length": "3" },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal((await worker.fetch(request, env)).status, 401);
});

test("upload validates content type and required metadata", async () => {
  const env = makeEnv();
  const invalidType = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "application/octet-stream",
      "Content-Length": "3"
    },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal(invalidType.status, 415);

  const missingTitle = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "audio/mpeg",
      "Content-Length": "3",
      "X-Track-Artist": "Artist One"
    },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal(missingTitle.status, 400);
});

test("authorized upload stores audio and metadata in R2", async () => {
  const env = makeEnv();
  const response = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "audio/mpeg",
      "Content-Length": "4",
      "X-Track-Title": "Test Track",
      "X-Track-Artist": "Test Artist",
      "X-Track-Language": "Pulaar"
    },
    body: new Uint8Array([9, 8, 7, 6])
  });
  assert.equal(response.status, 201);
  const result = await response.json();
  const stored = env.MUSIC_STORE.objects.get(result.key);
  assert.ok(stored);
  assert.deepEqual([...stored.data], [9, 8, 7, 6]);
  assert.equal(stored.customMetadata.title, "Test Track");
  assert.equal(stored.customMetadata.language, "Pulaar");
});


test("upload rejects unsafe public artist profile links", async () => {
  const env = makeEnv();
  const response = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "audio/mpeg",
      "Content-Length": "3",
      "X-Track-Title": "Test Track",
      "X-Track-Artist": "Test Artist",
      "X-Artist-Instagram": "javascript:alert(1)"
    },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal(response.status, 400);
  assert.equal(env.MUSIC_STORE.objects.size, 0);
});

test("upload rejects links to unrelated domains in social fields", async () => {
  const env = makeEnv();
  const response = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "audio/mpeg",
      "Content-Length": "3",
      "X-Track-Title": "Test Track",
      "X-Track-Artist": "Test Artist",
      "X-Artist-Instagram": "https://example.com/fake-instagram"
    },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal(response.status, 400);
  assert.equal(env.MUSIC_STORE.objects.size, 0);
});

test("upload accepts secure HTTPS artist profile links", async () => {
  const env = makeEnv();
  const response = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "audio/mpeg",
      "Content-Length": "3",
      "X-Track-Title": "Test Track",
      "X-Track-Artist": "Test Artist",
      "X-Artist-Instagram": "https://instagram.com/example",
      "X-Artist-YouTube": "https://youtube.com/@example"
    },
    body: new Uint8Array([1, 2, 3])
  });
  assert.equal(response.status, 201);
  const stored = env.MUSIC_STORE.objects.values().next().value;
  assert.equal(stored.customMetadata.artistInstagram, "https://instagram.com/example");
  assert.equal(stored.customMetadata.artistYoutube, "https://youtube.com/@example");
});

test("audio supports full, ranged, and HEAD responses", async () => {
  const env = makeEnv([makeR2Object("tracks/test.mp3", [10, 20, 30, 40, 50])]);

  const full = await call(env, "/api/audio/tracks/test.mp3");
  assert.equal(full.status, 200);
  assert.deepEqual([...new Uint8Array(await full.arrayBuffer())], [10, 20, 30, 40, 50]);

  const partial = await call(env, "/api/audio/tracks/test.mp3", { headers: { Range: "bytes=1-3" } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("Content-Range"), "bytes 1-3/5");
  assert.deepEqual([...new Uint8Array(await partial.arrayBuffer())], [20, 30, 40]);

  const head = await call(env, "/api/audio/tracks/test.mp3", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), "5");
  assert.equal(await head.text(), "");
});

test("audio rejects invalid ranges and unsafe object keys", async () => {
  const env = makeEnv([makeR2Object("tracks/test.mp3", [1, 2, 3])]);
  const invalidRange = await call(env, "/api/audio/tracks/test.mp3", {
    headers: { Range: "bytes=9-12" }
  });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get("Content-Range"), "bytes */3");

  const traversal = await call(env, "/api/audio/tracks/%2E%2E/private.mp3");
  assert.equal(traversal.status, 404);
});

test("unknown API paths return a JSON 404", async () => {
  const response = await call(makeEnv(), "/api/not-a-route");
  assert.equal(response.status, 404);
  assert.ok((await response.json()).error);
});


test("catalogue pagination exposes a continuation cursor without losing tracks", async () => {
  const objects = Array.from({ length: 1001 }, (_, index) =>
    makeR2Object("tracks/" + String(index).padStart(4, "0") + ".mp3", [index % 255], {
      title: "Track " + index, artist: "Artist"
    })
  );
  const env = makeEnv(objects);
  const first = await (await call(env, "/api/tracks")).json();
  assert.equal(first.tracks.length, 1000);
  assert.equal(first.truncated, true);
  assert.ok(first.cursor);
  const second = await (await call(env, "/api/tracks?cursor=" + encodeURIComponent(first.cursor))).json();
  assert.equal(second.tracks.length, 1);
  assert.equal(second.truncated, false);
  assert.equal(second.tracks[0].title, "Track 1000");
  assert.ok(env.MUSIC_STORE.maxConcurrentHeadRequests <= 40);
  assert.ok(env.MUSIC_STORE.maxConcurrentHeadRequests > 1);
});


const ADMIN = { Authorization: "Bearer test-upload-token" };

test("admin session accepts only the upload token", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "/api/admin/session")).status, 401);
  assert.equal((await call(env, "/api/admin/session", { headers: { Authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await call(env, "/api/admin/session", { headers: ADMIN })).status, 200);
  assert.equal((await call(env, "/api/admin/session", { method: "POST", headers: ADMIN })).status, 405);
});

test("admin upload decodes URI-encoded metadata such as Arabic titles", async () => {
  const env = makeEnv();
  const response = await call(env, "/api/upload", {
    method: "POST",
    headers: {
      ...ADMIN,
      "Content-Type": "audio/mpeg",
      "Content-Length": "2",
      "X-Metadata-Encoding": "uri",
      "X-Track-Title": encodeURIComponent("أغنية"),
      "X-Track-Artist": encodeURIComponent("Ousmane Diaw")
    },
    body: new Uint8Array([1, 2])
  });
  assert.equal(response.status, 201);
  const { key } = await response.json();
  assert.equal(env.MUSIC_STORE.objects.get(key).customMetadata.title, "أغنية");
  const listed = await (await call(env, "/api/tracks")).json();
  assert.equal(listed.tracks[0].source, "admin");
});

test("admin can edit metadata and delete an admin-uploaded track", async () => {
  const env = makeEnv([makeR2Object("tracks/a.mp3", [5, 6, 7], { title: "Old", artist: "A", artistCity: "Kaédi" })]);
  const unauthorized = await call(env, "/api/admin/tracks?key=tracks/a.mp3", { method: "DELETE" });
  assert.equal(unauthorized.status, 401);
  assert.ok(env.MUSIC_STORE.objects.has("tracks/a.mp3"));

  const edited = await call(env, "/api/admin/tracks?key=tracks/a.mp3", {
    method: "PATCH",
    headers: { ...ADMIN, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "  Nouveau titre ", genre: "Afro" })
  });
  assert.equal(edited.status, 200);
  const stored = env.MUSIC_STORE.objects.get("tracks/a.mp3");
  assert.equal(stored.customMetadata.title, "Nouveau titre");
  assert.equal(stored.customMetadata.genre, "Afro");
  assert.equal(stored.customMetadata.artistCity, "Kaédi");
  assert.deepEqual([...stored.data], [5, 6, 7]);

  const unknownField = await call(env, "/api/admin/tracks?key=tracks/a.mp3", {
    method: "PATCH",
    headers: { ...ADMIN, "Content-Type": "application/json" },
    body: JSON.stringify({ source: "studio" })
  });
  assert.equal(unknownField.status, 400);

  const removed = await call(env, "/api/admin/tracks?key=tracks/a.mp3", { method: "DELETE", headers: ADMIN });
  assert.equal(removed.status, 200);
  assert.equal(env.MUSIC_STORE.objects.has("tracks/a.mp3"), false);
  assert.equal((await call(env, "/api/admin/tracks?key=tracks/a.mp3", { method: "DELETE", headers: ADMIN })).status, 404);
});

test("admin cannot touch studio tracks or keys outside the catalogue", async () => {
  const env = makeEnv([makeR2Object("tracks/s.mp3", [1], { source: "studio", trackId: "x" })]);
  const studio = await call(env, "/api/admin/tracks?key=tracks/s.mp3", { method: "DELETE", headers: ADMIN });
  assert.equal(studio.status, 409);
  assert.ok(env.MUSIC_STORE.objects.has("tracks/s.mp3"));
  const outside = await call(env, "/api/admin/tracks?key=" + encodeURIComponent("../secret"), { method: "DELETE", headers: ADMIN });
  assert.equal(outside.status, 404);
});

test("www requests are redirected to the bare domain", async () => {
  const response = await worker.fetch(new Request("https://www.mrmusify.com/explorer?q=1"), { ASSETS: { fetch: () => new Response("x") } });
  assert.equal(response.status, 301);
  assert.equal(response.headers.get("Location"), "https://mrmusify.com/explorer?q=1");
});
