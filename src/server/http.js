// Shared HTTP helpers for the Worker API: JSON responses, strict JSON body
// parsing, Origin (CSRF) checks, cookies and small validation utilities.

export const MAX_JSON_BYTES = 16 * 1024;

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

export function json(data, status = 200, headers = {}) {
  const response = Response.json(data, { status, headers });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function errorResponse(error) {
  if (error instanceof HttpError) {
    return json({ error: error.message }, error.status, error.headers);
  }
  // Never expose stack traces or SQL details.
  console.error("Unhandled API error", error?.name || "Error");
  return json({ error: "Une erreur interne est survenue. Réessaie plus tard." }, 500);
}

/** Current UTC time in SQLite's datetime('now') text format. */
export function sqlNow(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString().replace("T", " ").slice(0, 19);
}

export function toSqlDate(date) {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Rejects state-changing requests that do not come from this site.
 * Combined with SameSite=Lax cookies and JSON-only bodies, this blocks CSRF.
 */
export function assertSameOrigin(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = new Set([new URL(request.url).origin]);
  if (env.APP_ORIGIN) {
    try { allowed.add(new URL(env.APP_ORIGIN).origin); } catch { /* ignore invalid config */ }
  }
  if (!origin || !allowed.has(origin)) {
    throw new HttpError(403, "Requête refusée : origine non autorisée.");
  }
}

/** Reads a small JSON object body and enforces a strict field allowlist. */
export async function readJson(request, allowedFields, { maxBytes = MAX_JSON_BYTES } = {}) {
  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") {
    throw new HttpError(415, "Le corps de la requête doit être au format JSON.");
  }
  const declared = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, "Requête trop volumineuse.");
  }
  const reader = request.body?.getReader();
  const chunks = [];
  let total = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Requête trop volumineuse.");
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(bytes) || "null");
  } catch {
    throw new HttpError(400, "JSON invalide.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(400, "Un objet JSON est attendu.");
  }
  const unexpected = Object.keys(data).filter(key => !allowedFields.includes(key));
  if (unexpected.length) {
    throw new HttpError(400, "Champ non autorisé : " + unexpected[0].slice(0, 40) + ".");
  }
  return data;
}

export function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (name && !(name in cookies)) cookies[name] = part.slice(index + 1).trim();
  }
  return cookies;
}

// __Host- prefix: Secure, Path=/ and no Domain are enforced by the browser.
export const SESSION_COOKIE = "__Host-mm_session";

export function sessionCookie(token, maxAgeSeconds) {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

// ---------- validation helpers ----------

export function text(value, { field, min = 0, max, required = false, multiline = false }) {
  if (value === undefined || value === null) value = "";
  if (typeof value !== "string") throw new HttpError(400, `Le champ « ${field} » doit être un texte.`);
  let result = value.trim();
  if (!multiline) result = result.replace(/\s+/g, " ");
  // Strip control characters except newlines/tabs in multiline fields.
  result = result.replace(multiline ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g : /[\u0000-\u001F\u007F]/g, "");
  if (required && !result) throw new HttpError(400, `Le champ « ${field} » est obligatoire.`);
  if (result && result.length < min) throw new HttpError(400, `Le champ « ${field} » doit contenir au moins ${min} caractères.`);
  if (max && result.length > max) throw new HttpError(400, `Le champ « ${field} » ne doit pas dépasser ${max} caractères.`);
  return result;
}

export function httpsUrl(value, { field, hosts = null, max = 300 }) {
  const raw = text(value, { field, max });
  if (!raw) return "";
  let url;
  try { url = new URL(raw); } catch { throw new HttpError(400, `Le lien « ${field} » est invalide.`); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new HttpError(400, `Le lien « ${field} » doit commencer par https://.`);
  }
  if (hosts && !hosts.includes(url.hostname.toLowerCase())) {
    throw new HttpError(400, `Le lien « ${field} » doit pointer vers ${hosts[0]}.`);
  }
  return url.href;
}

export const INSTAGRAM_HOSTS = ["instagram.com", "www.instagram.com"];
export const YOUTUBE_HOSTS = ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"];

const ID_PATTERN = /^[a-f0-9-]{36}$/;
export function assertId(value) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new HttpError(404, "Élément introuvable.");
  return value;
}

export function slugify(value) {
  return value
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 60) || "artiste";
}
