import { HttpError } from "./http.js";

/**
 * Fixed-window rate limit stored in D1 (table rate_limits, migration 0004).
 * Throws 429 once `limit` hits are exceeded inside `windowSeconds`.
 */
export async function rateLimit(env, bucket, limit, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - (now % windowSeconds);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET count = count + 1
     RETURNING count`
  ).bind(bucket, windowStart).first();
  // Opportunistic cleanup of old windows (cheap, indexed).
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(now - 2 * 86400).run();
  }
  if ((row?.count ?? 0) > limit) {
    const retryAfter = windowStart + windowSeconds - now;
    throw new HttpError(429, "Trop de tentatives. Réessaie dans quelques minutes.", { "Retry-After": String(Math.max(1, retryAfter)) });
  }
}
