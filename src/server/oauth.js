// Sign-in with Google (OpenID Connect, authorization code + PKCE).
// Configuration: GOOGLE_CLIENT_ID (variable) and GOOGLE_CLIENT_SECRET (secret).
// Redirect URI to register at Google: <APP_ORIGIN>/api/auth/oauth/google/callback
import { HttpError, parseCookies, sqlNow, clientIp } from "./http.js";
import { randomToken, isWellFormedToken } from "./crypto.js";
import { rateLimit } from "./ratelimit.js";
import { appOrigin } from "./email.js";

const STATE_COOKIE = "mm_oauth";
const STATE_SECONDS = 600;
// Accounts created through Google have no usable password until the owner
// sets one with "mot de passe oublié": this value never verifies.
export const NO_PASSWORD = "oauth-only";

const GOOGLE = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  userinfo: "https://openidconnect.googleapis.com/v1/userinfo"
};

export function oauthProviders(env) {
  return env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? ["google"] : [];
}

function siteOrigin(request, env) {
  return appOrigin(env) || new URL(request.url).origin;
}

function redirect(location, cookies = []) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function stateCookie(value, maxAge) {
  return `${STATE_COOKIE}=${value}; Path=/api/auth/oauth; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sameString(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

export async function googleStart(request, env, { assertAccountsEnabled }) {
  assertAccountsEnabled(env);
  if (!oauthProviders(env).includes("google")) throw new HttpError(404, "Connexion Google indisponible.");
  const origin = siteOrigin(request, env);
  // The state cookie must live on the same host as the callback.
  if (new URL(request.url).origin !== origin) return redirect(origin + "/api/auth/oauth/google/start");
  await rateLimit(env, `oauth:start:${clientIp(request)}`, 30, 900);
  const state = randomToken();
  const verifier = randomToken();
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: origin + "/api/auth/oauth/google/callback",
    response_type: "code",
    scope: "openid email profile",
    state,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
    prompt: "select_account"
  });
  return redirect(`${GOOGLE.authorize}?${params}`, [stateCookie(`${state}.${verifier}`, STATE_SECONDS)]);
}

async function googleProfile(request, env, url) {
  const [state, verifier] = String(parseCookies(request)[STATE_COOKIE] || "").split(".");
  if (!isWellFormedToken(state) || !isWellFormedToken(verifier) || !sameString(state, url.searchParams.get("state"))) {
    throw new Error("state");
  }
  const code = url.searchParams.get("code");
  if (!code || code.length > 2048) throw new Error("code");
  const tokenResponse = await fetch(GOOGLE.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: siteOrigin(request, env) + "/api/auth/oauth/google/callback",
      grant_type: "authorization_code",
      code_verifier: verifier
    })
  });
  if (!tokenResponse.ok) throw new Error("token");
  const { access_token: accessToken } = await tokenResponse.json();
  if (typeof accessToken !== "string" || !accessToken) throw new Error("token");
  // Read straight from Google over TLS with the fresh access token.
  const profileResponse = await fetch(GOOGLE.userinfo, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!profileResponse.ok) throw new Error("profile");
  const profile = await profileResponse.json();
  if (typeof profile.sub !== "string" || !profile.sub || profile.sub.length > 255) throw new Error("profile");
  if (profile.email_verified !== true || typeof profile.email !== "string") throw new Error("unverified");
  return profile;
}

/**
 * Finds or creates the user for a verified Google profile.
 * An existing account with the same address is linked; if that address was
 * never confirmed, its password and sessions are dropped first, so whoever
 * registered it without owning the mailbox loses access.
 */
async function userForProfile(env, profile, { normalizeEmail, registrationOpen, audit }) {
  const email = normalizeEmail(profile.email);
  const linked = await env.DB.prepare(
    "SELECT u.id, u.status FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = ?"
  ).bind(profile.sub).first();
  if (linked) {
    await env.DB.prepare("UPDATE user_identities SET last_login_at = ?, email = ? WHERE provider = 'google' AND subject = ?").bind(sqlNow(), email, profile.sub).run();
    return linked;
  }
  const existing = await env.DB.prepare("SELECT id, status, email_verified_at FROM users WHERE email = ?").bind(email).first();
  let userId = existing?.id;
  if (existing) {
    if (existing.status === "suspended") return existing;
    if (!existing.email_verified_at) {
      await env.DB.batch([
        env.DB.prepare("UPDATE users SET password_hash = ?, status = 'active', email_verified_at = ?, updated_at = ? WHERE id = ?").bind(NO_PASSWORD, sqlNow(), sqlNow(), userId),
        env.DB.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(sqlNow(), userId)
      ]);
    }
    await audit(env, userId, "account.oauth_link", "user", userId);
  } else {
    if (!registrationOpen(env)) throw new Error("closed");
    userId = crypto.randomUUID();
    const name = String(profile.name || profile.given_name || email.split("@")[0]).trim().slice(0, 80);
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, display_name, status, email_verified_at) VALUES (?, ?, ?, ?, 'active', ?)"
    ).bind(userId, email, NO_PASSWORD, name.length >= 2 ? name : "Auditeur", sqlNow()).run();
    await audit(env, userId, "account.register_oauth", "user", userId);
  }
  await env.DB.prepare(
    "INSERT INTO user_identities (provider, subject, user_id, email, last_login_at) VALUES ('google', ?, ?, ?, ?)"
  ).bind(profile.sub, userId, email, sqlNow()).run();
  return { id: userId, status: "active" };
}

export async function googleCallback(request, env, helpers) {
  const url = new URL(request.url);
  const origin = siteOrigin(request, env);
  const clear = stateCookie("", 0);
  const fail = reason => redirect(`${origin}/?connexion=${reason}`, [clear]);
  try {
    helpers.assertAccountsEnabled(env);
    if (!oauthProviders(env).includes("google")) return fail("erreur");
    await rateLimit(env, `oauth:callback:${clientIp(request)}`, 30, 900);
  } catch {
    return fail("erreur");
  }
  if (url.searchParams.get("error")) return fail("annulee");
  let profile;
  try {
    profile = await googleProfile(request, env, url);
  } catch (error) {
    return fail(error.message === "unverified" ? "non-verifiee" : "erreur");
  }
  let user;
  try {
    user = await userForProfile(env, profile, helpers);
  } catch (error) {
    if (error.message === "closed") return fail("fermee");
    console.error("Google sign-in failed", error);
    return fail("erreur");
  }
  if (user.status !== "active") return fail("suspendu");
  const session = await helpers.createSession(env, user.id);
  await helpers.audit(env, user.id, "account.login_oauth", "user", user.id);
  return redirect(origin + "/", [clear, session]);
}
