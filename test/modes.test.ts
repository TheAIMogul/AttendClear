import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../worker/index';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callWorker(path: string, init: RequestInit = {}, mode: string | undefined) {
  const req = new Request(`https://example.test${path}`, init);
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: mode } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('APP_MODE separation (product vs demo)', () => {
  it('product mode hides all demo-only routes with 404 and reports mode in /api/health', async () => {
    const health = await callWorker('/api/health', {}, 'product');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, mode: 'product', today: baseEnv.DEMO_TODAY });

    const demoOnly: [string, string][] = [
      ['POST', '/api/demo/reset'],
      ['GET', '/api/demo/status'],
      ['GET', '/api/scenarios'],
      ['POST', '/api/scenarios'],
      ['GET', '/api/sheets/samples'],
      ['POST', '/api/sheets/samples/sample-1/capture'],
    ];

    for (const [method, path] of demoOnly) {
      const res = await callWorker(path, { method }, 'product');
      expect(res.status, `${method} ${path} should be 404 in product mode`).toBe(404);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('not_found');
    }
  });

  it('fails closed to product mode when APP_MODE is missing or unknown', async () => {
    const missing = await callWorker('/api/health', {}, undefined);
    expect(missing.status).toBe(200);
    expect(((await missing.json()) as { mode: string }).mode).toBe('product');

    const resetRes = await callWorker('/api/demo/reset', { method: 'POST' }, 'unexpected');
    expect(resetRes.status).toBe(404);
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
