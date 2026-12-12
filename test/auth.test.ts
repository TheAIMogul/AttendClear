import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../worker/index';
import { hashToken, SESSION_COOKIE } from '../worker/lib/auth';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

interface SentMail {
  to: unknown;
  from: unknown;
  subject: string;
  text?: string;
  html?: string;
}

function makeMockEmail() {
  const sent: SentMail[] = [];
  const binding = {
    async send(msg: SentMail) {
      sent.push(msg);
      return { messageId: `mock-${sent.length}` };
    },
  };
  return { sent, binding };
}

function extractCookie(res: Response, name = SESSION_COOKIE): string | null {
  const setCookie = res.headers.get('set-cookie') || '';
  const m = setCookie.match(new RegExp(`${name}=([^;]*)`));
  return m ? m[1] : null;
}

function extractTokenFromEmail(mail: SentMail): string {
  const m = (mail.text || '').match(/token=([A-Za-z0-9_-]+)/);
  if (!m) throw new Error(`No token found in email text: ${mail.text}`);
  return decodeURIComponent(m[1]);
}

async function callWorker(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    cookie?: string;
    ip?: string;
    mode?: 'product' | 'demo';
    emailBinding?: unknown;
    allowSelfSignup?: string | undefined;
  } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers();
  let payload = opts.body;
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('Origin', 'https://staging.attendclear.com');
  }
  if (path === '/api/auth/request-link' && payload && typeof payload === 'object' && !('turnstile_token' in payload)) {
    payload = { ...(payload as Record<string, unknown>), turnstile_token: 'test-turnstile-token' };
  }
  if (payload !== undefined) {
    headers.set('Content-Type', 'application/json');
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    headers.set('Content-Type', 'application/json');
    payload = {};
  }
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  if (opts.ip) headers.set('CF-Connecting-IP', opts.ip);
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const ctx = createExecutionContext();
  const testEnv = {
    ...baseEnv,
    APP_MODE: opts.mode ?? 'product',
    ALLOW_SELF_SIGNUP: opts.allowSelfSignup,
    TURNSTILE_SECRET: 'test-turnstile-secret',
    TURNSTILE_HOSTNAMES: 'staging.attendclear.com',
    ...(opts.emailBinding ? { EMAIL: opts.emailBinding } : {}),
  } as Env;
  const res = await worker.fetch(req, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('passwordless email auth, sessions, and staff invites', () => {
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, action: 'signin_link', hostname: 'staging.attendclear.com' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('completes org signup -> one-time verify -> sliding session -> logout, without email enumeration', async () => {
    const mail = makeMockEmail();

    // Unknown email without org_name returns generic ok and sends NO email
    const unknownRes = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: '198.51.100.101',
      emailBinding: mail.binding,
      allowSelfSignup: 'true',
      body: { email: 'nobody@example.test' },
    });
    expect(unknownRes.status).toBe(200);
    expect(await unknownRes.json()).toEqual({ ok: true, message: 'If that email has an account, we sent a sign-in link.' });
    expect(mail.sent.length).toBe(0);

    // New org signup sends one-time link and hashes token in D1
    const reqRes = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: '198.51.100.102',
      emailBinding: mail.binding,
      allowSelfSignup: 'true',
      body: { email: 'director@youthclub.test', org_name: 'Miami Youth Club', name: 'Elena Director' },
    });
    expect(reqRes.status).toBe(200);
    expect(mail.sent.length).toBe(1);
    const rawToken = extractTokenFromEmail(mail.sent[0]);

    // Verify raw token is NOT stored in D1 (only SHA-256 hash)
    const rawLookup = await baseEnv.DB.prepare(`SELECT id FROM login_tokens WHERE token_hash = ?`).bind(rawToken).first();
    expect(rawLookup).toBeNull();
    const hashLookup = await baseEnv.DB.prepare(`SELECT id FROM login_tokens WHERE token_hash = ?`).bind(await hashToken(rawToken)).first();
    expect(hashLookup).toBeTruthy();

    // Verify link sets HttpOnly, Secure, SameSite=Lax cookie and creates owner membership
    const verifyRes = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: 'true',
      body: { token: rawToken },
    });
    expect(verifyRes.status).toBe(200);
    const setCookie = verifyRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain(`${SESSION_COOKIE}=`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');

    const sessionCookie = extractCookie(verifyRes)!;
    const verified = (await verifyRes.json()) as { ok: boolean; role: string; org: { id: number; name: string }; user: { email: string } };
    expect(verified.ok).toBe(true);
    expect(verified.role).toBe('owner');
    expect(verified.org.name).toBe('Miami Youth Club');
    expect(verified.user.email).toBe('director@youthclub.test');

    // Replay of one-time token fails
    const replayRes = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: 'true',
      body: { token: rawToken },
    });
    expect(replayRes.status).toBe(400);

    // Authenticated /api/auth/me succeeds
    const meRes = await callWorker('/api/auth/me', { cookie: sessionCookie });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { authenticated: boolean; role: string; org: { name: string } };
    expect(me.authenticated).toBe(true);
    expect(me.role).toBe('owner');
    expect(me.org.name).toBe('Miami Youth Club');

    // Sliding session: backdate last_seen_at by 2 hours and confirm cookie refresh
    const oldSeen = Math.floor(Date.now() / 1000) - 7200;
    const sessHash = await hashToken(sessionCookie);
    await baseEnv.DB.prepare(`UPDATE sessions_auth SET last_seen_at = ? WHERE token_hash = ?`).bind(oldSeen, sessHash).run();
    const slidRes = await callWorker('/api/week', { cookie: sessionCookie });
    expect(slidRes.status).toBe(200);
    expect(slidRes.headers.get('set-cookie') || '').toContain(`${SESSION_COOKIE}=${sessionCookie}`);

    // Logout revokes session and clears cookie
    const outRes = await callWorker('/api/auth/logout', { method: 'POST', cookie: sessionCookie });
    expect(outRes.status).toBe(200);
    expect(outRes.headers.get('set-cookie') || '').toContain('Max-Age=0');

    // Old cookie is now rejected with 401
    const afterLogout = await callWorker('/api/week', { cookie: sessionCookie });
    expect(afterLogout.status).toBe(401);
  });

  it('rate-limits sign-in link requests per email', async () => {
    const mail = makeMockEmail();
    for (let i = 0; i < 5; i++) {
      const r = await callWorker('/api/auth/request-link', {
        method: 'POST',
        ip: `198.51.100.${120 + i}`,
        emailBinding: mail.binding,
        body: { email: 'ratelimit@example.test' },
      });
      expect(r.status).toBe(200);
    }
    const sixth = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: '198.51.100.129',
      emailBinding: mail.binding,
      body: { email: 'ratelimit@example.test' },
    });
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('supports owner staff invites, staff 403 enforcement, accept, replay rejection, and revoke', async () => {
    const mail = makeMockEmail();
    // Create org owner
    await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: '198.51.100.140',
      emailBinding: mail.binding,
      allowSelfSignup: 'true',
      body: { email: 'owner@club2.test', org_name: 'Club Two', name: 'Owner Two' },
    });
    const ownerVerify = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: 'true',
      body: { token: extractTokenFromEmail(mail.sent[0]) },
    });
    const ownerCookie = extractCookie(ownerVerify)!;

    // Owner creates invite for staff
    const invRes = await callWorker('/api/invites', {
      method: 'POST',
      cookie: ownerCookie,
      emailBinding: mail.binding,
      body: { email: 'staff@club2.test', role: 'staff' },
    });
    expect(invRes.status).toBe(201);
    const invBody = (await invRes.json()) as { id: number; email: string; role: string; token?: string };
    expect(invBody.email).toBe('staff@club2.test');
    expect(invBody.role).toBe('staff');
    expect(invBody.token).toBeUndefined(); // raw token never leaked in JSON
    expect(mail.sent.length).toBe(2);
    const inviteToken = extractTokenFromEmail(mail.sent[1]);

    // Preview invite works signed out
    const prevRes = await callWorker(`/api/invites/preview?token=${encodeURIComponent(inviteToken)}`);
    expect(prevRes.status).toBe(200);
    expect(await prevRes.json()).toEqual({
      valid: true,
      org_name: 'Club Two',
      email: 'staff@club2.test',
      role: 'staff',
    });

    // Accept invite creates staff membership and session cookie
    const accRes = await callWorker('/api/invites/accept', {
      method: 'POST',
      body: { token: inviteToken, name: 'Staff Member' },
    });
    expect(accRes.status).toBe(200);
    const staffCookie = extractCookie(accRes)!;
    expect(staffCookie).toBeTruthy();

    // Replay of accepted invite fails; preview is now invalid
    const replayAcc = await callWorker('/api/invites/accept', { method: 'POST', body: { token: inviteToken } });
    expect(replayAcc.status).toBe(400);
    const prevAfter = await callWorker(`/api/invites/preview?token=${encodeURIComponent(inviteToken)}`);
    expect(await prevAfter.json()).toEqual({ valid: false });

    // Staff cannot invite or revoke (403)
    const staffInviteAttempt = await callWorker('/api/invites', {
      method: 'POST',
      cookie: staffCookie,
      emailBinding: mail.binding,
      body: { email: 'another@club2.test', role: 'staff' },
    });
    expect(staffInviteAttempt.status).toBe(403);

    // Owner creates second invite and revokes it
    const inv2Res = await callWorker('/api/invites', {
      method: 'POST',
      cookie: ownerCookie,
      emailBinding: mail.binding,
      body: { email: 'revoked@club2.test', role: 'staff' },
    });
    expect(inv2Res.status).toBe(201);
    const inv2 = (await inv2Res.json()) as { id: number };
    const inv2Token = extractTokenFromEmail(mail.sent[2]);

    // Staff cannot revoke owner's invite (403)
    const staffRevoke = await callWorker(`/api/invites/${inv2.id}`, { method: 'DELETE', cookie: staffCookie });
    expect(staffRevoke.status).toBe(403);

    // Owner revokes invite
    const ownerRevoke = await callWorker(`/api/invites/${inv2.id}`, { method: 'DELETE', cookie: ownerCookie });
    expect(ownerRevoke.status).toBe(200);

    // Revoked invite cannot be previewed or accepted
    const revPrev = await callWorker(`/api/invites/preview?token=${encodeURIComponent(inv2Token)}`);
    expect(await revPrev.json()).toEqual({ valid: false });
    const revAcc = await callWorker('/api/invites/accept', { method: 'POST', body: { token: inv2Token } });
    expect(revAcc.status).toBe(400);
  });

  it.each([
    ['explicit false', 'false', 'false', 160, 162],
    ['unset', undefined, 'unset', 161, 163],
    ['empty string', '', 'empty', 164, 165],
  ])('enforces fail-closed ALLOW_SELF_SIGNUP gate when %s while keeping returning sign-in and owner invites working', async (_label, flagValue, suffix, blockedOctet, returnOctet) => {
    const mail = makeMockEmail();

    // 1) Public config advertises allow_self_signup: false
    const cfgRes = await callWorker('/api/config/public', { allowSelfSignup: flagValue });
    expect(cfgRes.status).toBe(200);
    const cfg = (await cfgRes.json()) as { turnstile_site_key: string | null; allow_self_signup: boolean };
    expect(cfg.allow_self_signup).toBe(false);

    // 2) POST /api/auth/request-link with org_name -> 403 self_signup_disabled, 0 tokens, 0 emails
    const blockedEmail = `blocked-${suffix}@example.test`;
    const blockedReq = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: `198.51.100.${blockedOctet}`,
      emailBinding: mail.binding,
      allowSelfSignup: flagValue,
      body: { email: blockedEmail, org_name: `Blocked Org ${suffix}`, name: 'Blocked Director' },
    });
    expect(blockedReq.status).toBe(403);
    expect(await blockedReq.json()).toEqual({
      error: {
        code: 'self_signup_disabled',
        message: 'New workspaces are currently invite only. Request early access and we will set up your organization.',
      },
    });
    expect(mail.sent.length).toBe(0);
    const blockedTokenRow = await baseEnv.DB.prepare(`SELECT id FROM login_tokens WHERE email = ?`).bind(blockedEmail).first();
    expect(blockedTokenRow).toBeNull();

    // 3) Defense-in-depth: pre-existing pending_org_name token rejected at /api/auth/verify with 403, 0 orgs created
    const staleRaw = `stale-signup-token-${suffix}-${Date.now()}`;
    const staleHash = await hashToken(staleRaw);
    const staleOrgName = `Stale Pending Org ${suffix}`;
    const staleEmail = `stale-${suffix}@example.test`;
    const nowSec = Math.floor(Date.now() / 1000);
    await baseEnv.DB.prepare(
      `INSERT INTO login_tokens (token_hash, email, pending_org_name, pending_user_name, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(staleHash, staleEmail, staleOrgName, 'Stale User', nowSec + 900, nowSec).run();

    const staleVerify = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: flagValue,
      body: { token: staleRaw },
    });
    expect(staleVerify.status).toBe(403);
    expect(((await staleVerify.json()) as { error: { code: string } }).error.code).toBe('self_signup_disabled');
    expect(await baseEnv.DB.prepare(`SELECT id FROM organizations WHERE name = ?`).bind(staleOrgName).first()).toBeNull();
    expect(await baseEnv.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(staleEmail).first()).toBeNull();

    // 4) Provisioned pilot org + owner invite acceptance works 100% with ALLOW_SELF_SIGNUP disabled
    const pilotSlug = `pilot-org-${suffix}-${Date.now()}`;
    const pilotOrgName = `Pilot Org ${suffix}`;
    const pilotOwnerEmail = `pilot-owner-${suffix}@example.test`;
    const inviteRaw = `pilot-invite-token-${suffix}-${Date.now()}`;
    const inviteHash = await hashToken(inviteRaw);
    const orgIns = await baseEnv.DB.prepare(
      `INSERT INTO organizations (slug, name, time_zone, fiscal_year_start_month) VALUES (?, ?, 'America/New_York', 7)`,
    ).bind(pilotSlug, pilotOrgName).run();
    const pilotOrgId = Number(orgIns.meta.last_row_id);
    await baseEnv.DB.prepare(
      `INSERT INTO invites (token_hash, org_id, email, role, invited_by_user_id, expires_at, created_at)
       VALUES (?, ?, ?, 'owner', NULL, ?, ?)`,
    ).bind(inviteHash, pilotOrgId, pilotOwnerEmail, nowSec + 7 * 86400, nowSec).run();

    const prevRes = await callWorker(`/api/invites/preview?token=${encodeURIComponent(inviteRaw)}`, {
      allowSelfSignup: flagValue,
    });
    expect(prevRes.status).toBe(200);
    expect(await prevRes.json()).toEqual({
      valid: true,
      org_name: pilotOrgName,
      email: pilotOwnerEmail,
      role: 'owner',
    });

    const accRes = await callWorker('/api/invites/accept', {
      method: 'POST',
      allowSelfSignup: flagValue,
      body: { token: inviteRaw, name: 'Pilot Director' },
    });
    expect(accRes.status).toBe(200);
    const pilotCookie = extractCookie(accRes)!;
    expect(pilotCookie).toBeTruthy();
    const accJson = (await accRes.json()) as { ok: boolean; role: string; org: { id: number; name: string }; user: { email: string } };
    expect(accJson).toMatchObject({
      ok: true,
      role: 'owner',
      org: { id: pilotOrgId, name: pilotOrgName },
      user: { email: pilotOwnerEmail },
    });

    // 5) Returning member sign-in (without org_name) works 100% when ALLOW_SELF_SIGNUP is disabled
    const returnReq = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: `198.51.100.${returnOctet}`,
      emailBinding: mail.binding,
      allowSelfSignup: flagValue,
      body: { email: pilotOwnerEmail },
    });
    expect(returnReq.status).toBe(200);
    expect(mail.sent.length).toBe(1);
    const returnToken = extractTokenFromEmail(mail.sent[0]);

    const returnVerify = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: flagValue,
      body: { token: returnToken },
    });
    expect(returnVerify.status).toBe(200);
    expect(extractCookie(returnVerify)).toBeTruthy();
  });

  it('allows org signup and exposes allow_self_signup: true when ALLOW_SELF_SIGNUP=true', async () => {
    const mail = makeMockEmail();

    const cfgRes = await callWorker('/api/config/public', { allowSelfSignup: 'true' });
    expect(cfgRes.status).toBe(200);
    expect(((await cfgRes.json()) as { allow_self_signup: boolean }).allow_self_signup).toBe(true);

    const reqRes = await callWorker('/api/auth/request-link', {
      method: 'POST',
      ip: '198.51.100.170',
      emailBinding: mail.binding,
      allowSelfSignup: 'true',
      body: { email: 'staging-founder@example.test', org_name: 'Staging Pilot Org', name: 'Staging Founder' },
    });
    expect(reqRes.status).toBe(200);
    expect(mail.sent.length).toBe(1);

    const verRes = await callWorker('/api/auth/verify', {
      method: 'POST',
      allowSelfSignup: 'true',
      body: { token: extractTokenFromEmail(mail.sent[0]) },
    });
    expect(verRes.status).toBe(200);
    const body = (await verRes.json()) as { ok: boolean; role: string; org: { name: string } };
    expect(body).toMatchObject({ ok: true, role: 'owner', org: { name: 'Staging Pilot Org' } });
  });

  it('keeps demo mode working without sign-in', async () => {
    const me = await callWorker('/api/auth/me', { mode: 'demo' });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { authenticated: boolean; mode: string })).toMatchObject({ authenticated: true, mode: 'demo' });

    const week = await callWorker('/api/week', { mode: 'demo' });
    expect(week.status).toBe(200);
  });
});
