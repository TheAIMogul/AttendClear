import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../worker/index';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callWorker(
  path: string,
  opts: { mode?: 'product' | 'demo'; method?: string; body?: unknown; envOverride?: Partial<Env> } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers();
  let payload = opts.body;
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('Origin', 'https://staging.attendclear.com');
  }
  if (path === '/api/early-testers' && payload && typeof payload === 'object' && !('turnstile_token' in payload)) {
    payload = { ...(payload as Record<string, unknown>), turnstile_token: 'test-turnstile-token' };
  }
  if (payload !== undefined) headers.set('Content-Type', 'application/json');
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    req,
    {
      ...baseEnv,
      APP_MODE: opts.mode || 'product',
      TURNSTILE_SECRET: 'test-turnstile-secret',
      TURNSTILE_HOSTNAMES: 'staging.attendclear.com',
      ...opts.envOverride,
    } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe('M8 launch readiness: early-access owner alert email, honeypot, resilience, and mode health', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, action: 'early_access', hostname: 'staging.attendclear.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('saves real early-access sign-ups to D1 and sends owner alert email to micahberkley@gmail.com', async () => {
    const sent: any[] = [];
    const mockEmail = {
      send: vi.fn(async (payload: any) => {
        sent.push(payload);
        return { messageId: '<ea-alert-1@attendclear.com>' };
      }),
    } as unknown as SendEmail;

    const res = await callWorker('/api/early-testers', {
      method: 'POST',
      body: {
        name: 'Jordan Perez',
        email: 'jordan@harboryouth.org',
        organization: 'Harbor Youth Center',
        role: 'Program Director',
        org_type: 'After-school',
        people_served: '120',
        phone: '305-555-0144',
        notes: 'Looking to start this spring.',
      },
      envOverride: {
        EMAIL: mockEmail,
        EARLY_ACCESS_ALERT_EMAIL: 'micahberkley@gmail.com',
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: true; position: number; returning: boolean };
    expect(body.ok).toBe(true);
    expect(body.position).toBeGreaterThanOrEqual(1);
    expect(body.returning).toBe(false);

    // Saved to D1
    const dbRow = await baseEnv.DB.prepare(`SELECT name, organization FROM early_testers WHERE email = ?`)
      .bind('jordan@harboryouth.org').first<{ name: string; organization: string }>();
    expect(dbRow).toEqual({ name: 'Jordan Perez', organization: 'Harbor Youth Center' });

    // Owner alert sent ONLY to micahberkley@gmail.com with both text and html
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toEqual({ email: 'hello@attendclear.com', name: 'AttendClear' });
    expect(sent[0].to).toBe('micahberkley@gmail.com');
    expect(sent[0].subject).toContain('Harbor Youth Center');
    expect(sent[0].subject).toContain(`#${body.position}`);
    expect(sent[0].text).toContain('Jordan Perez');
    expect(sent[0].text).toContain('jordan@harboryouth.org');
    expect(sent[0].html).toContain('Harbor Youth Center');
  });

  it('ignores honeypot bot submissions without inserting into D1 or sending email', async () => {
    const sendSpy = vi.fn();
    const res = await callWorker('/api/early-testers', {
      method: 'POST',
      body: {
        name: 'Spam Bot',
        email: 'spambot@evil.test',
        organization: 'Spam LLC',
        website: 'http://spam.test',
      },
      envOverride: {
        EMAIL: { send: sendSpy } as unknown as SendEmail,
        EARLY_ACCESS_ALERT_EMAIL: 'micahberkley@gmail.com',
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, position: 0, returning: false });
    expect(sendSpy).not.toHaveBeenCalled();

    const dbRow = await baseEnv.DB.prepare(`SELECT id FROM early_testers WHERE email = ?`).bind('spambot@evil.test').first();
    expect(dbRow).toBeNull();
  });

  it('returns 200 even if owner alert email delivery fails', async () => {
    const failingEmail = {
      send: vi.fn(async () => { throw new Error('temporary email outage'); }),
    } as unknown as SendEmail;

    const res = await callWorker('/api/early-testers', {
      method: 'POST',
      body: {
        name: 'Taylor Grant',
        email: 'taylor@oakridge.org',
        organization: 'Oak Ridge Youth',
      },
      envOverride: {
        EMAIL: failingEmail,
        EARLY_ACCESS_ALERT_EMAIL: 'micahberkley@gmail.com',
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: true; position: number };
    expect(body.ok).toBe(true);
    expect(body.position).toBeGreaterThanOrEqual(1);
    expect(failingEmail.send).toHaveBeenCalledTimes(1);
  });

  it('reports product and demo health accurately with demo mode untouched', async () => {
    const prod = await callWorker('/api/health', { mode: 'product' });
    expect(prod.status).toBe(200);
    const prodBody = (await prod.json()) as { ok: boolean; mode: string };
    expect(prodBody.ok).toBe(true);
    expect(prodBody.mode).toBe('product');

    const demo = await callWorker('/api/health', { mode: 'demo' });
    expect(demo.status).toBe(200);
    const demoBody = (await demo.json()) as { ok: boolean; mode: string; today: string };
    expect(demoBody.ok).toBe(true);
    expect(demoBody.mode).toBe('demo');
    expect(demoBody.today).toBe('2026-09-23');
  });
});
