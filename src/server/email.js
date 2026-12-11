// Transactional email delivery through the Resend HTTP API.
// Required Worker configuration (never in Git):
//   RESEND_API_KEY  - secret (wrangler secret put RESEND_API_KEY)
//   EMAIL_FROM      - e.g. "Mauritanian Music <compte@votre-domaine>"
//   APP_ORIGIN      - canonical site origin used in links, e.g. https://music.example

export function emailConfigured(env) {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM && appOrigin(env));
}

export function appOrigin(env) {
  try {
    const url = new URL(env.APP_ORIGIN || "");
    return url.protocol === "https:" ? url.origin : "";
  } catch {
    return "";
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

export async function sendEmail(env, { to, subject, intro, actionLabel, actionUrl, outro }) {
  if (!emailConfigured(env)) throw new Error("Email delivery is not configured");
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1b16">
<p><strong>Mauritanian Music</strong></p>
<p>${escapeHtml(intro)}</p>
<p><a href="${escapeHtml(actionUrl)}" style="display:inline-block;background:#d6a33b;color:#111;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(actionLabel)}</a></p>
<p style="color:#666;font-size:13px">${escapeHtml(outro)}</p></div>`;
  const textBody = `${intro}\n\n${actionLabel} : ${actionUrl}\n\n${outro}`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, html, text: textBody })
  });
  if (!response.ok) throw new Error(`Email provider error ${response.status}`);
}
