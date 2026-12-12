// M7: Cloudflare Turnstile server-side Siteverify (fail-closed in product mode).
import { type Env, HttpError, isDemo } from './util';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

interface SiteverifyResult {
  success: boolean;
  action?: string;
  hostname?: string;
  'error-codes'?: string[];
}

function clientIp(req: Request): string | undefined {
  return req.headers.get('CF-Connecting-IP')
    || req.headers.get('X-Forwarded-For')?.split(',')[0]?.trim()
    || undefined;
}

export async function verifyTurnstile(
  env: Env,
  req: Request,
  token: string | undefined | null,
  expectedAction: 'early_access' | 'family_signup' | 'signin_link',
): Promise<void> {
  const secret = env.TURNSTILE_SECRET?.trim();
  if (!secret) {
    if (isDemo(env)) return;
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken || cleanToken.length > 2048) {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  let res: Response;
  try {
    res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret,
        response: cleanToken,
        remoteip: clientIp(req),
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  if (!res.ok) {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  let data: SiteverifyResult;
  try {
    data = (await res.json()) as SiteverifyResult;
  } catch {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  if (!data.success) {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }
  if (data.action !== expectedAction) {
    throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
  }

  const allowedRaw = String(env.TURNSTILE_HOSTNAMES || '').trim();
  if (allowedRaw) {
    const allowed = new Set(allowedRaw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));
    const host = String(data.hostname || '').trim().toLowerCase();
    if (!host || !allowed.has(host)) {
      throw new HttpError(403, 'turnstile_failed', 'Please complete the quick security check and try again.');
    }
  }
}
