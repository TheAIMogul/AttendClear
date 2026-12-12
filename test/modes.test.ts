import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callWorker(path: string, init: RequestInit = {}, mode: string | undefined) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  let body = init.body;
  if (method !== 'GET' && method !== 'HEAD') {
    if (!headers.has('Origin')) headers.set('Origin', 'https://example.test');
    if (method !== 'DELETE' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
      if (body === undefined) body = '{}';
    }
  }
  const req = new Request(`https://example.test${path}`, { ...init, method, headers, ...(body !== undefined ? { body } : {}) });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: mode } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function makeProductSessionCookie(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const org = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name) VALUES ('modes-org', 'Modes Org')`).run();
  const orgId = Number(org.meta.last_row_id);
  const user = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES ('modes@example.test', 'Modes User')`).run();
  const userId = Number(user.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(userId, orgId).run();
  const raw = randomToken();
  await baseEnv.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();
  return raw;
}

describe('APP_MODE separation (product vs demo)', () => {
  it('product mode requires auth (401 signed out) and hides all demo-only routes with 404 when signed in', async () => {
    const health = await callWorker('/api/health', {}, 'product');
    expect(health.status).toBe(200);
    const h = (await health.json()) as { ok: boolean; mode: string; today: string };
    expect(h.ok).toBe(true);
    expect(h.mode).toBe('product');
    expect(h.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(h.today).not.toBe(baseEnv.DEMO_TODAY);

    const cookie = await makeProductSessionCookie();
    const demoOnly: [string, string][] = [
      ['POST', '/api/demo/reset'],
      ['GET', '/api/demo/status'],
      ['GET', '/api/scenarios'],
      ['POST', '/api/scenarios'],
      ['GET', '/api/sheets/samples'],
      ['POST', '/api/sheets/samples/sample-1/capture'],
    ];

    for (const [method, path] of demoOnly) {
      const unauth = await callWorker(path, { method }, 'product');
      expect(unauth.status, `signed-out ${method} ${path} should be 401 in product mode`).toBe(401);

      const res = await callWorker(path, { method, headers: { Cookie: `${SESSION_COOKIE}=${cookie}` } }, 'product');
      expect(res.status, `signed-in ${method} ${path} should be 404 in product mode`).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('not_found');
    }
  });

  it('fails closed to product mode when APP_MODE is missing or unknown', async () => {
    const missing = await callWorker('/api/health', {}, undefined);
    expect(missing.status).toBe(200);
    expect(((await missing.json()) as { mode: string }).mode).toBe('product');

    const resetRes = await callWorker('/api/demo/reset', { method: 'POST' }, 'unexpected');
    expect(resetRes.status).toBe(401);
  });

  it('demo mode serves demo endpoints and enforces M0 429 rate limits', async () => {
    const health = await callWorker('/api/health', {}, 'demo');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: 'demo', today: baseEnv.DEMO_TODAY });

    const status = await callWorker('/api/demo/status', {}, 'demo');
    expect(status.status).toBe(200);

    const ip = '198.51.100.77';
    const firstReset = await callWorker('/api/demo/reset', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': ip },
    }, 'demo');
    expect(firstReset.status).toBe(200);

    const secondReset = await callWorker('/api/demo/reset', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': ip },
    }, 'demo');
    expect(secondReset.status).toBe(429);
    expect(Number(secondReset.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await secondReset.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.message).toContain('The demo was just reset.');

    // Scenarios per-IP limit (5/day -> 6th returns 429)
    const scenIp = '198.51.100.78';
    for (let i = 0; i < 5; i++) {
      const r = await callWorker('/api/scenarios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': scenIp },
        body: JSON.stringify({ prompt: 'short' }),
      }, 'demo');
      expect(r.status).toBe(400);
    }
    const sixth = await callWorker('/api/scenarios', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': scenIp },
      body: JSON.stringify({ prompt: 'short' }),
    }, 'demo');
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get('Retry-After'))).toBeGreaterThan(0);
  });
});
