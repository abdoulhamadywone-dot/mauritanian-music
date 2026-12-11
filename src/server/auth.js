// Identity routes (/api/auth/*) and session helpers.
// Contract: docs/ACCOUNT-API-CONTRACT.md. Security plan: docs/ACCOUNT-SECURITY.md.
import {
  HttpError, json, readJson, assertSameOrigin, parseCookies, SESSION_COOKIE,
  sessionCookie, clearSessionCookie, clientIp, sqlNow, text
} from "./http.js";
import { hashPassword, verifyPassword, randomToken, hashToken, isWellFormedToken } from "./crypto.js";
import { rateLimit } from "./ratelimit.js";
import { emailConfigured, sendEmail, appOrigin } from "./email.js";
import { googleStart, googleCallback, oauthProviders } from "./oauth.js";
import { parseHidden, hiddenCategoriesValue } from "./categories.js";

const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 86400 * 1000;
const VERIFY_TOKEN_MS = 24 * 3600 * 1000;
const RESET_TOKEN_MS = 3600 * 1000;
const RESEND_COOLDOWN_MS = 2 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;

export function accountsEnabled(env) {
  return Boolean(env.DB) && env.ACCOUNTS_ENABLED === "true";
}

export function registrationOpen(env) {
  return accountsEnabled(env) && emailConfigured(env);
}

function assertAccountsEnabled(env) {
  if (!accountsEnabled(env)) {
    throw new HttpError(503, "Les comptes ne sont pas encore activés sur MrMusify.");
  }
}

export function normalizeEmail(value) {
  if (typeof value !== "string") throw new HttpError(400, "Adresse e-mail invalide.");
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw new HttpError(400, "Adresse e-mail invalide.");
  return email;
}

export function validatePassword(value, field = "mot de passe") {
  if (typeof value !== "string") throw new HttpError(400, `Le ${field} est obligatoire.`);
  if (value.length < 10) throw new HttpError(400, `Le ${field} doit contenir au moins 10 caractères.`);
  if (value.length > 128) throw new HttpError(400, `Le ${field} ne doit pas dépasser 128 caractères.`);
  return value;
}

export async function audit(env, actorUserId, action, targetType, targetId = null) {
  await env.DB.prepare(
    "INSERT INTO security_audit_log (id, actor_user_id, action, target_type, target_id) VALUES (?, ?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), actorUserId, action, targetType, targetId).run();
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    isPlatformAdmin: user.is_platform_admin === 1,
    // What the member chose not to see ([] = everything) and whether they chose yet.
    hiddenCategories: parseHidden(user.hidden_categories),
    preferencesSet: user.content_preferences_set === 1
  };
}

/** Returns { user, sessionId } for a valid session cookie, or null. */
export async function getSession(request, env) {
  if (!accountsEnabled(env)) return null;
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!isWellFormedToken(token)) return null;
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.last_seen_at, u.id, u.email, u.display_name, u.status,
            u.email_verified_at, u.is_platform_admin, u.hidden_categories, u.content_preferences_set
       FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`
  ).bind(tokenHash, sqlNow()).first();
  // Account status is re-checked on every request: suspension takes effect immediately.
  if (!row || row.status !== "active" || !row.email_verified_at) return null;
  if (!row.last_seen_at || row.last_seen_at < sqlNow(-3600 * 1000)) {
    await env.DB.prepare("UPDATE user_sessions SET last_seen_at = ? WHERE id = ?").bind(sqlNow(), row.session_id).run();
  }
  return { sessionId: row.session_id, user: row };
}

export async function requireUser(request, env) {
  assertAccountsEnabled(env);
  const session = await getSession(request, env);
  if (!session) throw new HttpError(401, "Connecte-toi pour continuer.");
  return session;
}

async function createSession(env, userId) {
  const token = randomToken();
  await env.DB.prepare(
    "INSERT INTO user_sessions (id, user_id, token_hash, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), userId, await hashToken(token), sqlNow(SESSION_MS), sqlNow()).run();
  return sessionCookie(token, SESSION_DAYS * 86400);
}

async function issueOneTimeToken(env, table, userId, lifetimeMs) {
  const token = randomToken();
  await env.DB.prepare(
    `INSERT INTO ${table} (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), userId, await hashToken(token), sqlNow(lifetimeMs)).run();
  return token;
}

/** Atomically marks a one-time token as used. Returns the user id or null. */
async function consumeOneTimeToken(env, table, token) {
  if (!isWellFormedToken(token)) return null;
  const row = await env.DB.prepare(
    `UPDATE ${table} SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id`
  ).bind(sqlNow(), await hashToken(token), sqlNow()).first();
  return row?.user_id || null;
}

async function recentlyIssued(env, table, userId) {
  const row = await env.DB.prepare(
    `SELECT 1 AS recent FROM ${table} WHERE user_id = ? AND created_at > ? LIMIT 1`
  ).bind(userId, sqlNow(-RESEND_COOLDOWN_MS)).first();
  return Boolean(row);
}

async function sendVerificationEmail(env, user, token) {
  await sendEmail(env, {
    to: user.email,
    subject: "Confirme ton adresse e-mail — MrMusify",
    intro: `Bonjour ${user.display_name}, confirme ton adresse pour activer ton compte MrMusify.`,
    actionLabel: "Confirmer mon adresse",
    actionUrl: `${appOrigin(env)}/?verifier=${encodeURIComponent(token)}`,
    outro: "Ce lien expire dans 24 heures. Si tu n'as pas créé de compte, ignore ce message."
  });
}

const GENERIC_EMAIL_SENT = "Si cette adresse peut recevoir un message, un e-mail vient d'être envoyé.";

// ---------- route handlers ----------

async function register(request, env) {
  assertSameOrigin(request, env);
  if (!registrationOpen(env)) throw new HttpError(503, "Les inscriptions ne sont pas encore ouvertes.");
  await rateLimit(env, `register:ip:${clientIp(request)}`, 5, 3600);
  const body = await readJson(request, ["email", "password", "displayName"]);
  const email = normalizeEmail(body.email);
  const password = validatePassword(body.password);
  const displayName = text(body.displayName, { field: "nom affiché", min: 2, max: 80, required: true });
  // Always hash, so timing does not depend on whether the address exists.
  const passwordHash = await hashPassword(password);
  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (!existing) {
    const userId = crypto.randomUUID();
    const inserted = await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, display_name, status) VALUES (?, ?, ?, ?, 'pending') ON CONFLICT (email) DO NOTHING RETURNING id"
    ).bind(userId, email, passwordHash, displayName).first();
    if (inserted) {
      await audit(env, userId, "account.register", "user", userId);
      const token = await issueOneTimeToken(env, "email_verification_tokens", userId, VERIFY_TOKEN_MS);
      try {
        await sendVerificationEmail(env, { email, display_name: displayName }, token);
      } catch {
        console.error("Verification email delivery failed");
      }
    }
  }
  return json({ ok: true, message: GENERIC_EMAIL_SENT }, 202);
}

async function login(request, env) {
  assertSameOrigin(request, env);
  assertAccountsEnabled(env);
  await rateLimit(env, `login:ip:${clientIp(request)}`, 20, 900);
  const body = await readJson(request, ["email", "password"]);
  const email = normalizeEmail(body.email);
  if (typeof body.password !== "string" || !body.password || body.password.length > 128) {
    throw new HttpError(401, "Adresse e-mail ou mot de passe incorrect.");
  }
  await rateLimit(env, `login:email:${await hashToken(email)}`, 10, 900);
  const user = await env.DB.prepare(
    "SELECT id, email, display_name, password_hash, status, email_verified_at, is_platform_admin FROM users WHERE email = ?"
  ).bind(email).first();
  const valid = await verifyPassword(body.password, user?.password_hash);
  if (!user || !valid || user.status === "suspended") {
    throw new HttpError(401, "Adresse e-mail ou mot de passe incorrect.");
  }
  if (user.status !== "active" || !user.email_verified_at) {
    throw new HttpError(403, "Confirme d'abord ton adresse e-mail grâce au lien reçu.");
  }
  // A fresh session identifier on every login (session rotation).
  const cookie = await createSession(env, user.id);
  await audit(env, user.id, "account.login", "user", user.id);
  return json({ ok: true, user: publicUser(user) }, 200, { "Set-Cookie": cookie });
}

async function logout(request, env) {
  assertSameOrigin(request, env);
  if (accountsEnabled(env)) {
    const token = parseCookies(request)[SESSION_COOKIE];
    if (isWellFormedToken(token)) {
      await env.DB.prepare("UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
        .bind(sqlNow(), await hashToken(token)).run();
    }
  }
  return json({ ok: true }, 200, { "Set-Cookie": clearSessionCookie() });
}

// Lets the app show the payments page to treasurers; the treasury routes
// check the role again on every call.
async function isTreasurer(env, userId) {
  const row = await env.DB.prepare("SELECT 1 AS ok FROM platform_roles WHERE user_id = ? AND role = 'treasurer'")
    .bind(userId).first().catch(() => null);
  return Boolean(row);
}

async function updatePreferences(request, env) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await rateLimit(env, `preferences:user:${user.id}`, 60, 3600);
  const body = await readJson(request, ["hiddenCategories"]);
  const value = hiddenCategoriesValue(body.hiddenCategories);
  await env.DB.prepare("UPDATE users SET hidden_categories = ?, content_preferences_set = 1, updated_at = ? WHERE id = ?")
    .bind(value, sqlNow(), user.id).run();
  return json({ ok: true, hiddenCategories: parseHidden(value), preferencesSet: true });
}

async function session(request, env) {
  const current = await getSession(request, env);
  return json({
    accountsEnabled: accountsEnabled(env),
    registrationOpen: registrationOpen(env),
    providers: accountsEnabled(env) ? oauthProviders(env) : [],
    user: current ? { ...publicUser(current.user), isTreasurer: await isTreasurer(env, current.user.id) } : null
  });
}

async function verifyEmail(request, env) {
  assertSameOrigin(request, env);
  assertAccountsEnabled(env);
  await rateLimit(env, `verify:ip:${clientIp(request)}`, 20, 900);
  const body = await readJson(request, ["token"]);
  const userId = await consumeOneTimeToken(env, "email_verification_tokens", body.token);
  if (!userId) throw new HttpError(400, "Ce lien de confirmation est invalide, expiré ou déjà utilisé.");
  await env.DB.prepare(
    "UPDATE users SET status = CASE WHEN status = 'pending' THEN 'active' ELSE status END, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?"
  ).bind(sqlNow(), sqlNow(), userId).run();
  await audit(env, userId, "account.verify_email", "user", userId);
  return json({ ok: true, message: "Adresse confirmée. Tu peux maintenant te connecter." });
}

async function resendVerification(request, env) {
  assertSameOrigin(request, env);
  if (!registrationOpen(env)) throw new HttpError(503, "Les inscriptions ne sont pas encore ouvertes.");
  await rateLimit(env, `resend:ip:${clientIp(request)}`, 5, 3600);
  const body = await readJson(request, ["email"]);
  const email = normalizeEmail(body.email);
  const user = await env.DB.prepare(
    "SELECT id, email, display_name FROM users WHERE email = ? AND status = 'pending' AND email_verified_at IS NULL"
  ).bind(email).first();
  if (user && !(await recentlyIssued(env, "email_verification_tokens", user.id))) {
    const token = await issueOneTimeToken(env, "email_verification_tokens", user.id, VERIFY_TOKEN_MS);
    try { await sendVerificationEmail(env, user, token); } catch { console.error("Verification email delivery failed"); }
  }
  return json({ ok: true, message: GENERIC_EMAIL_SENT }, 202);
}

async function forgotPassword(request, env) {
  assertSameOrigin(request, env);
  if (!registrationOpen(env)) throw new HttpError(503, "La réinitialisation n'est pas encore disponible.");
  await rateLimit(env, `forgot:ip:${clientIp(request)}`, 5, 3600);
  const body = await readJson(request, ["email"]);
  const email = normalizeEmail(body.email);
  const user = await env.DB.prepare(
    "SELECT id, email, display_name FROM users WHERE email = ? AND status = 'active' AND email_verified_at IS NOT NULL"
  ).bind(email).first();
  if (user && !(await recentlyIssued(env, "password_reset_tokens", user.id))) {
    const token = await issueOneTimeToken(env, "password_reset_tokens", user.id, RESET_TOKEN_MS);
    await audit(env, user.id, "account.password_reset_requested", "user", user.id);
    try {
      await sendEmail(env, {
        to: user.email,
        subject: "Réinitialise ton mot de passe — MrMusify",
        intro: `Bonjour ${user.display_name}, une réinitialisation du mot de passe a été demandée pour ton compte.`,
        actionLabel: "Choisir un nouveau mot de passe",
        actionUrl: `${appOrigin(env)}/?reinitialiser=${encodeURIComponent(token)}`,
        outro: "Ce lien expire dans 1 heure. Si tu n'es pas à l'origine de cette demande, ignore ce message : ton mot de passe ne change pas."
      });
    } catch {
      console.error("Password reset email delivery failed");
    }
  }
  return json({ ok: true, message: GENERIC_EMAIL_SENT }, 202);
}

async function resetPassword(request, env) {
  assertSameOrigin(request, env);
  assertAccountsEnabled(env);
  await rateLimit(env, `reset:ip:${clientIp(request)}`, 10, 900);
  const body = await readJson(request, ["token", "password"]);
  const password = validatePassword(body.password);
  const passwordHash = await hashPassword(password);
  const userId = await consumeOneTimeToken(env, "password_reset_tokens", body.token);
  if (!userId) throw new HttpError(400, "Ce lien de réinitialisation est invalide, expiré ou déjà utilisé.");
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").bind(passwordHash, sqlNow(), userId),
    // A reset revokes every existing session.
    env.DB.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(sqlNow(), userId),
    env.DB.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(sqlNow(), userId)
  ]);
  await audit(env, userId, "account.password_reset", "user", userId);
  return json({ ok: true, message: "Mot de passe modifié. Connecte-toi avec ton nouveau mot de passe." });
}

async function changePassword(request, env) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  await rateLimit(env, `change-password:user:${user.id}`, 10, 900);
  const body = await readJson(request, ["currentPassword", "newPassword"]);
  const stored = await env.DB.prepare("SELECT password_hash FROM users WHERE id = ?").bind(user.id).first();
  const current = typeof body.currentPassword === "string" ? body.currentPassword.slice(0, 128) : "";
  if (!(await verifyPassword(current, stored?.password_hash))) {
    throw new HttpError(400, "Le mot de passe actuel est incorrect.");
  }
  const passwordHash = await hashPassword(validatePassword(body.newPassword, "nouveau mot de passe"));
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").bind(passwordHash, sqlNow(), user.id),
    env.DB.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(sqlNow(), user.id)
  ]);
  const cookie = await createSession(env, user.id);
  await audit(env, user.id, "account.password_change", "user", user.id);
  return json({ ok: true, message: "Mot de passe modifié." }, 200, { "Set-Cookie": cookie });
}

const ROUTES = {
  "POST /api/auth/register": register,
  "POST /api/auth/login": login,
  "POST /api/auth/logout": logout,
  "GET /api/auth/session": session,
  "POST /api/auth/verify-email": verifyEmail,
  "POST /api/auth/resend-verification": resendVerification,
  "POST /api/auth/forgot-password": forgotPassword,
  "POST /api/auth/reset-password": resetPassword,
  "POST /api/auth/change-password": changePassword,
  "PUT /api/auth/preferences": updatePreferences,
  "GET /api/auth/oauth/google/start": (request, env) => googleStart(request, env, { assertAccountsEnabled }),
  "GET /api/auth/oauth/google/callback": (request, env) => googleCallback(request, env, {
    assertAccountsEnabled, registrationOpen, normalizeEmail, audit, createSession
  })
};

export async function handleAuth(request, env, url) {
  const handler = ROUTES[`${request.method} ${url.pathname}`];
  if (!handler) return null;
  return handler(request, env);
}
