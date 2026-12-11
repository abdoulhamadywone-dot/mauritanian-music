import { json } from "./http.js";

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
export const AUDIO_TYPES = new Set([
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/wav",
  "audio/flac",
  "audio/webm"
]);

export function extensionFor(type) {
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

export function audioUrl(key) {
  return "/api/audio/" + key.split("/").map(encodeURIComponent).join("/");
}

/** Validates the Content-Type and Content-Length of an audio upload. */
export function checkAudioUpload(request) {
  const contentType = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const size = Number(request.headers.get("Content-Length"));
  if (!AUDIO_TYPES.has(contentType)) {
    return { error: json({ error: "Format audio non accepté. Utilise MP3, M4A, AAC, OGG, WAV, FLAC ou WEBM." }, 415) };
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_UPLOAD_BYTES) {
    return { error: json({ error: "Le fichier doit peser entre 1 octet et 100 Mo." }, 413) };
  }
  return { contentType, size };
}

export function parseRange(value, size) {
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

/**
 * Streams an R2 audio object with HTTP Range support.
 * `object` is the result of a prior head() call on `key`.
 */
export async function serveAudioObject(request, env, key, object, { cacheControl = "public, max-age=31536000, immutable" } = {}) {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Accept-Ranges", "bytes");
  headers.set("ETag", object.httpEtag);
  headers.set("Cache-Control", cacheControl);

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
