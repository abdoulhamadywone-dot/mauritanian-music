const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const AUDIO_TYPES = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/wav",
  "audio/flac",
  "audio/webm"
]);

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers });
}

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

function extensionFor(type) {
  return ({
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/flac": "flac",
    "audio/webm": "webm"
  })[type] || "audio";
}

function parseRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match) return { invalid: true };
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!suffix) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) {
    return { invalid: true };
  }
  end = Math.min(end, size - 1);
  return { start, end, length: end - start + 1 };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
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
        service: "Mauritanian Music",
        r2Configured: Boolean(env.MUSIC_STORE),
        d1Configured: Boolean(env.DB),
        d1Connected
      });
    }

    if (!env.MUSIC_STORE) {
      return json({ error: "Le stockage audio n'est pas configuré." }, 503);
    }

    if (url.pathname === "/api/tracks" && request.method === "GET") {
      const cursor = url.searchParams.get("cursor") || undefined;
      const listed = await env.MUSIC_STORE.list({ prefix: "tracks/", limit: 1000, cursor });
      // R2 list entries do not reliably include custom metadata; read each
      // object's headers so the catalogue can display the title and artist.
      // Keep metadata lookups bounded: a full 1,000-object R2 page must not
      // fan out 1,000 simultaneous HEAD requests from a single catalogue call.
      const tracks = [];
      const batchSize = 40;
      for (let offset = 0; offset < listed.objects.length; offset += batchSize) {
        const batch = listed.objects.slice(offset, offset + batchSize);
        const resolved = await Promise.all(batch.map(async (object) => {
          const stored = await env.MUSIC_STORE.head(object.key);
          const metadata = stored?.customMetadata || object.customMetadata || {};
          return {
            key: object.key,
            title: metadata.title || object.key.split("/").pop(),
            artist: metadata.artist || "Artiste mauritanien",
            genre: metadata.genre || "Non classé",
            album: metadata.album || "",
            language: metadata.language || "",
            artistCity: metadata.artistCity || "",
            artistBio: metadata.artistBio || "",
            artistInstagram: metadata.artistInstagram || "",
            artistYoutube: metadata.artistYoutube || "",
            contentType: stored?.httpMetadata?.contentType || object.httpMetadata?.contentType || "audio/mpeg",
            size: object.size,
            uploaded: object.uploaded,
            url: "/api/audio/" + object.key.split("/").map(encodeURIComponent).join("/")
          };
        }));
        tracks.push(...resolved);
      }
      return json({ tracks, truncated: listed.truncated, cursor: listed.truncated ? listed.cursor : null });
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      const token = request.headers.get("Authorization") || "";
      if (!env.UPLOAD_TOKEN) {
        return json({ error: "La protection des téléversements n'est pas encore configurée." }, 503);
      }
      if (token !== `Bearer ${env.UPLOAD_TOKEN}`) {
        return json({ error: "Accès refusé." }, 401);
      }

      const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      const size = Number(request.headers.get("Content-Length"));
      if (!AUDIO_TYPES.has(contentType)) {
        return json({ error: "Format audio non accepté. Utilise MP3, M4A, AAC, OGG, WAV, FLAC ou WEBM." }, 415);
      }
      if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
        return json({ error: "Le fichier doit peser entre 1 octet et 100 Mo." }, 413);
      }

      const title = (request.headers.get("X-Track-Title") || "").trim().slice(0, 160);
      const artist = (request.headers.get("X-Track-Artist") || "").trim().slice(0, 120);
      const genre = (request.headers.get("X-Track-Genre") || "").trim().slice(0, 60);
      const album = (request.headers.get("X-Track-Album") || "").trim().slice(0, 120);
      const language = (request.headers.get("X-Track-Language") || "").trim().slice(0, 40);
      const artistCity = (request.headers.get("X-Artist-City") || "").trim().slice(0, 80);
      const artistBio = (request.headers.get("X-Artist-Bio") || "").trim().slice(0, 500);
      const artistInstagram = (request.headers.get("X-Artist-Instagram") || "").trim().slice(0, 300);
      const artistYoutube = (request.headers.get("X-Artist-YouTube") || "").trim().slice(0, 300);
      if (!title || !artist) {
        return json({ error: "Le titre et le nom de l'artiste sont obligatoires." }, 400);
      }
      if (!validSocialUrl(artistInstagram, ["instagram.com", "www.instagram.com"]) ||
          !validSocialUrl(artistYoutube, ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"])) {
        return json({ error: "Utilise un lien HTTPS officiel Instagram pour Instagram et YouTube pour YouTube." }, 400);
      }

      const key = `tracks/${crypto.randomUUID()}.${extensionFor(contentType)}`;
      await env.MUSIC_STORE.put(key, request.body, {
        httpMetadata: { contentType, cacheControl: "public, max-age=31536000, immutable" },
        customMetadata: { title, artist, genre, album, language, artistCity, artistBio, artistInstagram, artistYoutube }
      });
      return json({ ok: true, key, url: "/api/audio/" + key.split("/").map(encodeURIComponent).join("/") }, 201);
    }

    if (url.pathname.startsWith("/api/audio/") && ["GET", "HEAD"].includes(request.method)) {
      let key;
      try {
        key = url.pathname.slice("/api/audio/".length).split("/").map(decodeURIComponent).join("/");
      } catch {
        return json({ error: "Adresse du fichier invalide." }, 400);
      }
      if (!safeKey(key)) return json({ error: "Fichier introuvable." }, 404);

      const object = await env.MUSIC_STORE.head(key);
      if (!object) return json({ error: "Fichier introuvable." }, 404);

      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("Accept-Ranges", "bytes");
      headers.set("ETag", object.httpEtag);
      headers.set("Cache-Control", "public, max-age=31536000, immutable");

      const range = parseRange(request.headers.get("Range"), object.size);
      if (range?.invalid) {
        headers.set("Content-Range", `bytes */${object.size}`);
        return new Response(null, { status: 416, headers });
      }

      if (request.method === "HEAD") {
        headers.set("Content-Length", String(object.size));
        return new Response(null, { status: 200, headers });
      }

      const bodyObject = range
        ? await env.MUSIC_STORE.get(key, { range: { offset: range.start, length: range.length } })
        : await env.MUSIC_STORE.get(key);
      if (!bodyObject) return json({ error: "Fichier introuvable." }, 404);
      if (range) {
        headers.set("Content-Length", String(range.length));
        headers.set("Content-Range", `bytes ${range.start}-${range.end}/${object.size}`);
        return new Response(bodyObject.body, { status: 206, headers });
      }
      headers.set("Content-Length", String(object.size));
      return new Response(bodyObject.body, { status: 200, headers });
    }

    return json({ error: "Route API introuvable." }, 404);
  }
};
