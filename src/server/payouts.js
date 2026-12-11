// How artists get paid: each artist profile records a mobile money account
// (Bankily, Masrvi, Sedad, Click, BIMBANK). The admin pays by hand from the
// platform's business account and records the transaction reference; the
// artist sees the history in the Studio and is told by email.
//
//   GET    /api/studio/artists/:id/payout-method   members (number masked for editors)
//   PUT    /api/studio/artists/:id/payout-method   owners only
//   DELETE /api/studio/artists/:id/payout-method   owners only
import { HttpError, json, readJson, assertSameOrigin, text, assertId } from "./http.js";
import { requireUser, audit } from "./auth.js";
import { rateLimit } from "./ratelimit.js";
import { emailConfigured, sendEmail, appOrigin } from "./email.js";

export const PAYOUT_PROVIDERS = {
  bankily: "Bankily",
  masrvi: "Masrvi",
  sedad: "Sedad",
  click: "Click",
  bimbank: "BIMBANK"
};
// Mauritanian mobile numbers: 8 digits starting with 2 (Chinguitel), 3 (Mattel) or 4 (Mauritel).
const PHONE_PATTERN = /^[234]\d{7}$/;

async function membership(env, artistId, userId) {
  assertId(artistId);
  const row = await env.DB.prepare("SELECT role FROM artist_memberships WHERE artist_id = ? AND user_id = ?").bind(artistId, userId).first();
  if (!row) throw new HttpError(404, "Artiste introuvable.");
  return row.role;
}

export function maskPhone(phone) {
  return phone ? `${phone.slice(0, 2)} •• •• ${phone.slice(-2)}` : "";
}

export function normalizePhone(value) {
  const phone = text(value, { field: "numéro", max: 20, required: true }).replace(/[\s.-]/g, "").replace(/^(\+|00)222/, "");
  if (!PHONE_PATTERN.test(phone)) throw new HttpError(400, "Numéro invalide : 8 chiffres commençant par 2, 3 ou 4.");
  return phone;
}

export function payoutMethodJson(row, { full }) {
  if (!row) return null;
  return {
    provider: row.provider,
    providerLabel: PAYOUT_PROVIDERS[row.provider] || row.provider,
    phone: full ? row.phone : maskPhone(row.phone),
    holderName: full ? row.holder_name : "",
    updatedAt: row.updated_at
  };
}

async function loadMethod(env, artistId) {
  return env.DB.prepare("SELECT * FROM artist_payout_methods WHERE artist_id = ?").bind(artistId).first();
}

async function ownerEmails(env, artistId) {
  const { results } = await env.DB.prepare(
    `SELECT u.email, u.display_name, ar.display_name AS artist_name FROM artist_memberships m
       JOIN users u ON u.id = m.user_id JOIN artists ar ON ar.id = m.artist_id
      WHERE m.artist_id = ? AND m.role = 'owner' AND u.status = 'active'`
  ).bind(artistId).all();
  return results;
}

async function emailOwners(env, artistId, { subject, intro, outro }) {
  if (!emailConfigured(env)) return;
  for (const owner of await ownerEmails(env, artistId)) {
    try {
      await sendEmail(env, {
        to: owner.email,
        subject: subject(owner),
        intro: intro(owner),
        actionLabel: "Ouvrir mon Studio",
        actionUrl: `${appOrigin(env)}/`,
        outro
      });
    } catch {
      console.error("Payout email delivery failed");
    }
  }
}

async function getMethod(request, env, artistId) {
  const { user } = await requireUser(request, env);
  const role = await membership(env, artistId, user.id);
  return json({ method: payoutMethodJson(await loadMethod(env, artistId), { full: role === "owner" }), canEdit: role === "owner", providers: PAYOUT_PROVIDERS });
}

async function requireOwnerFor(request, env, artistId) {
  assertSameOrigin(request, env);
  const { user } = await requireUser(request, env);
  if (await membership(env, artistId, user.id) !== "owner") {
    throw new HttpError(403, "Seul un propriétaire du profil peut changer le moyen de paiement.");
  }
  await rateLimit(env, `payout-method:user:${user.id}`, 10, 86400);
  return user;
}

async function putMethod(request, env, artistId) {
  const user = await requireOwnerFor(request, env, artistId);
  const body = await readJson(request, ["provider", "phone", "holderName"]);
  if (!Object.hasOwn(PAYOUT_PROVIDERS, body.provider)) throw new HttpError(400, "Choisis Bankily, Masrvi, Sedad, Click ou BIMBANK.");
  const phone = normalizePhone(body.phone);
  const holderName = text(body.holderName, { field: "nom du titulaire", min: 2, max: 120, required: true });
  await env.DB.prepare(
    `INSERT INTO artist_payout_methods (artist_id, provider, phone, holder_name, updated_by_user_id, updated_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(artist_id) DO UPDATE SET provider = excluded.provider, phone = excluded.phone,
       holder_name = excluded.holder_name, updated_by_user_id = excluded.updated_by_user_id, updated_at = CURRENT_TIMESTAMP`
  ).bind(artistId, body.provider, phone, holderName, user.id).run();
  await audit(env, user.id, "artist.payout_method.update", "artist", artistId);
  await emailOwners(env, artistId, {
    subject: owner => `Moyen de paiement modifié pour ${owner.artist_name} — MrMusify`,
    intro: owner => `Bonjour ${owner.display_name}, les paiements de ${owner.artist_name} iront désormais sur ${PAYOUT_PROVIDERS[body.provider]} ${maskPhone(phone)}, au nom de ${holderName}.`,
    outro: "Si tu n'es pas à l'origine de ce changement, change ton mot de passe et réponds à cet e-mail immédiatement."
  });
  return getMethod(request, env, artistId);
}

async function deleteMethod(request, env, artistId) {
  const user = await requireOwnerFor(request, env, artistId);
  await env.DB.prepare("DELETE FROM artist_payout_methods WHERE artist_id = ?").bind(artistId).run();
  await audit(env, user.id, "artist.payout_method.delete", "artist", artistId);
  return getMethod(request, env, artistId);
}

/** Emails the owners of a Studio artist that a payment was sent. */
export async function notifyPayout(env, artistKey, { amountMru, method, reference }) {
  const match = /^artist:([a-f0-9-]{36})$/.exec(artistKey);
  if (!match) return;
  const amount = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(amountMru);
  await emailOwners(env, match[1], {
    subject: owner => `Paiement de ${amount} MRU envoyé à ${owner.artist_name} — MrMusify`,
    intro: owner => `Bonjour ${owner.display_name}, MrMusify vient d'envoyer ${amount} MRU pour ${owner.artist_name} via ${method}${reference ? ` (référence ${reference})` : ""}. Le détail est dans ton Studio.`,
    outro: "Tu reçois cet e-mail parce que tu gères ce profil d'artiste sur MrMusify."
  });
}

const ROUTES = [
  ["GET", getMethod],
  ["PUT", putMethod],
  ["DELETE", deleteMethod]
];

export async function handlePayouts(request, env, url) {
  const match = /^\/api\/studio\/artists\/([^/]+)\/payout-method$/.exec(url.pathname);
  if (!match) return null;
  const route = ROUTES.find(([method]) => method === request.method);
  if (!route) return json({ error: "Méthode non autorisée." }, 405);
  if (!env.DB) throw new HttpError(503, "La base de données n'est pas configurée.");
  return route[1](request, env, match[1]);
}
