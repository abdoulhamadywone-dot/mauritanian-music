// Password hashing and one-time token helpers built on Web Crypto.
// Passwords: PBKDF2-HMAC-SHA256 with a per-user random salt. The format is
// versioned so the work factor can be raised later without breaking logins.
// (Cloudflare Workers cap PBKDF2 at 100 000 iterations.)

const PASSWORD_SCHEME = "pbkdf2-sha256";
export const PASSWORD_ITERATIONS = 100000;
const SALT_BYTES = 16;
const HASH_BITS = 256;

const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, HASH_BITS);
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, PASSWORD_ITERATIONS);
  return `${PASSWORD_SCHEME}$${PASSWORD_ITERATIONS}$${toBase64Url(salt)}$${toBase64Url(hash)}`;
}

// A fixed hash used to spend the same time when an account does not exist,
// so response timing does not reveal registered email addresses.
let dummyHashPromise;
function dummyHash() {
  dummyHashPromise ||= hashPassword("mauritanian-music-dummy-password");
  return dummyHashPromise;
}

export async function verifyPassword(password, stored) {
  const value = stored || await dummyHash();
  const [scheme, iterationsText, saltText, hashText] = value.split("$");
  const iterations = Number(iterationsText);
  if (scheme !== PASSWORD_SCHEME || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > PASSWORD_ITERATIONS || !saltText || !hashText) {
    await derive(password, new Uint8Array(SALT_BYTES), PASSWORD_ITERATIONS);
    return false;
  }
  const expected = fromBase64Url(hashText);
  const actual = await derive(password, fromBase64Url(saltText), iterations);
  return Boolean(stored) && timingSafeEqual(actual, expected);
}

/** High-entropy random token for sessions and one-time links. */
export function randomToken() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Only the SHA-256 hash of a token is ever stored in D1. */
export async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(token)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isWellFormedToken(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
}
