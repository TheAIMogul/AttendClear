// Atomic D1-backed fixed-window rate limiter using real wall-clock time.
import { sha256Hex } from './util';

export const DEMO_RESET = { limit: 1, windowSec: 600 } as const;
export const SCENARIO_IP = { limit: 5, windowSec: 86400 } as const;
export const SCENARIO_GLOBAL = { limit: 30, windowSec: 86400 } as const;
export const SIGNUP_IP = { limit: 15, windowSec: 3600 } as const;
export const EARLY_TESTER_IP = { limit: 10, windowSec: 3600 } as const;
export const AUTH_LINK_IP = { limit: 10, windowSec: 900 } as const;
export const AUTH_LINK_EMAIL = { limit: 5, windowSec: 900 } as const;
export const INVITE_ORG = { limit: 20, windowSec: 3600 } as const;

export type RateLimitResult = {
  allowed: boolean;
  count: number;
  retryAfter: number;
};

export function clientIp(req: Request): string {
  return (req.headers.get('cf-connecting-ip')?.trim() || 'local').toLowerCase().slice(0, 64);
}

export function ipKey(req: Request): Promise<string> {
  const bytes = new TextEncoder().encode(clientIp(req));
  return sha256Hex(bytes.slice().buffer);
}

export async function takeSlot(
  db: D1Database,
  scope: string,
  bucketKey: string,
  limit: number,
  windowSec: number,
): Promise<RateLimitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(nowSec / windowSec) * windowSec;
  const retryAfter = Math.max(1, windowStart + windowSec - nowSec);
  if (limit <= 0) return { allowed: false, count: 0, retryAfter };

  const row = await db
    .prepare(
      `INSERT INTO rate_limits (scope, bucket_key, window_start, count, updated_at)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(scope, bucket_key, window_start)
       DO UPDATE SET count = count + 1, updated_at = excluded.updated_at
       WHERE rate_limits.count < ?
       RETURNING count`,
    )
    .bind(scope, bucketKey, windowStart, nowSec, limit)
    .first<{ count: number }>();

  if (!row) return { allowed: false, count: limit, retryAfter };
  return { allowed: true, count: row.count, retryAfter };
}

export async function pruneRateLimits(db: D1Database): Promise<void> {
  const cutoff = Math.floor(Date.now() / 1000) - 172800;
  await db.prepare(`DELETE FROM rate_limits WHERE updated_at < ?`).bind(cutoff).run();
}
