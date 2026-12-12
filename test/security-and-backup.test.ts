import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { PDFDocument } from 'pdf-lib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrgBackupItem, OrgBackupResponse } from '../shared/types';
import worker from '../worker/index';
import { respond } from '../worker/lib/ai';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import { type OrgBackupPayload, restoreOrgBackup } from '../worker/lib/backup';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callProduct(
  path: string,
  opts: { method?: string; body?: unknown; cookie?: string; envOverride?: Partial<Env> } = {},
) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers();
  let payload = opts.body;
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('Origin', 'https://staging.attendclear.com');
  }
  if (payload !== undefined) {
    headers.set('Content-Type', 'application/json');
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    headers.set('Content-Type', 'application/json');
    payload = {};
  }
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product', ...opts.envOverride } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function createOrgWithData(slug: string, name: string) {
  const now = Math.floor(Date.now() / 1000);
  const org = await baseEnv.DB.prepare(
    `INSERT INTO organizations (slug, name, time_zone, fiscal_year_start_month, setup_completed_at)
     VALUES (?, ?, 'America/New_York', 7, datetime('now'))`,
  ).bind(slug, name).run();
  const orgId = Number(org.meta.last_row_id);

  const mkUser = async (email: string, role: 'owner' | 'staff', userName: string) => {
    const u = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(email, userName).run();
    const userId = Number(u.meta.last_row_id);
    await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, ?)`).bind(userId, orgId, role).run();
    const raw = randomToken();
    await baseEnv.DB.prepare(
      `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();
    return raw;
  };
  const ownerCookie = await mkUser(`owner-${slug}@example.test`, 'owner', 'Director Kim');
  const staffCookie = await mkUser(`staff-${slug}@example.test`, 'staff', 'Staff Sam');

  const prog = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name) VALUES (?, 'tutoring', 'Tutoring')`).bind(orgId).run();
  const programId = Number(prog.meta.last_row_id);
  const site = await baseEnv.DB.prepare(`INSERT INTO sites (org_id, name, short_name) VALUES (?, 'West Library', 'West')`).bind(orgId).run();
  const siteId = Number(site.meta.last_row_id);

  const fam = await baseEnv.DB.prepare(
    `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
     VALUES (?, 'Lopez', 'Rosa Lopez', 'Mom', '305-555-0155', 'rosa@lopez.test', 'es', 'staff')`,
  ).bind(orgId).run();
  const familyId = Number(fam.meta.last_row_id);

  const kid = await baseEnv.DB.prepare(
    `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, site_id, enrolled_at, status)
     VALUES (?, ?, 'Lucas', 'Lopez', 'West MS', '7th', 'Tutoring', ?, 'West Library', ?, '2026-07-01', 'active')`,
  ).bind(orgId, familyId, programId, siteId).run();
  const kidId = Number(kid.meta.last_row_id);

  const mentor = await baseEnv.DB.prepare(`INSERT INTO mentors (org_id, full_name, phone) VALUES (?, 'Alex Ray', '305-555-0166')`).bind(orgId).run();
  const mentorId = Number(mentor.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO matches (org_id, kid_id, mentor_id, started_at) VALUES (?, ?, ?, '2026-07-10')`).bind(orgId, kidId, mentorId).run();

  const s1 = await baseEnv.DB.prepare(
    `INSERT INTO sessions (org_id, program, program_id, site, site_id, held_at, start_time, facilitator_mentor_id, source, status)
     VALUES (?, 'Tutoring', ?, 'West Library', ?, '2026-08-19', '16:00', ?, 'manual', 'confirmed')`,
  ).bind(orgId, programId, siteId, mentorId).run();
  await baseEnv.DB.prepare(
    `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
     VALUES (?, ?, ?, 'Lucas Lopez', 'present', 1, 'staff', '2026-08-19T18:00:00')`,
  ).bind(orgId, s1.meta.last_row_id, kidId).run();

  const fu = await baseEnv.DB.prepare(
    `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, language, draft_text, facts_json, status, created_at)
     VALUES (?, ?, ?, '{}', 'watch', 'es', 'Hola', '[]', 'open', '2026-08-20T09:00:00')`,
  ).bind(orgId, kidId, familyId).run();
  await baseEnv.DB.prepare(
    `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_email, subject, body, provider, status, created_at)
     VALUES (?, ?, ?, 'email', 'out', 'rosa@lopez.test', 'Checking in', 'Hola Rosa', 'cloudflare_email', 'sent', '2026-08-20T09:05:00')`,
  ).bind(orgId, fu.meta.last_row_id, familyId).run();

  return { orgId, ownerCookie, staffCookie };
}

describe('M7 report PDF, Turnstile siteverify, OpenAI store:false, and R2 backup/restore', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates a valid downloadable PDF report for multiple periods and blocks signed-out access (401)', async () => {
    const { ownerCookie } = await createOrgWithData('pdf-org', 'Beacon Youth Center');

    // Signed out -> 401
    expect((await callProduct('/api/report/export.pdf')).status).toBe(401);

    // Quarter 1 (FY27Q1) PDF
    const res1 = await callProduct('/api/report/export.pdf?quarter=FY27Q1', { cookie: ownerCookie });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('Content-Type')).toBe('application/pdf');
    expect(res1.headers.get('Content-Disposition')).toContain('pdf-org-report-FY27Q1.pdf');
    expect(res1.headers.get('Cache-Control')).toBe('private, no-store');

    const bytes1 = new Uint8Array(await res1.arrayBuffer());
    expect(new TextDecoder().decode(bytes1.slice(0, 5))).toBe('%PDF-');
    const doc1 = await PDFDocument.load(bytes1);
    expect(doc1.getPageCount()).toBeGreaterThanOrEqual(1);

    // Custom date range PDF
    const res2 = await callProduct('/api/report/export.pdf?start=2026-08-01&end=2026-08-31', { cookie: ownerCookie });
    expect(res2.status).toBe(200);
    expect(res2.headers.get('Content-Disposition')).toContain('pdf-org-report-custom.pdf');
    const doc2 = await PDFDocument.load(new Uint8Array(await res2.arrayBuffer()));
    expect(doc2.getPageCount()).toBeGreaterThanOrEqual(1);
  });

  it('enforces fail-closed Turnstile verification on public forms when TURNSTILE_SECRET is set', async () => {
    const tsEnv: Partial<Env> = {
      TURNSTILE_SECRET: 'test-secret-key',
      TURNSTILE_SITE_KEY: '0x4AAAAAAGsXmcQ0JO_2nPpl',
      TURNSTILE_HOSTNAMES: 'staging.attendclear.com',
    };

    // Public config exposes site key (and NEVER secret) and defaults allow_self_signup fail-closed
    const cfg = await callProduct('/api/config/public', { envOverride: tsEnv });
    expect(cfg.status).toBe(200);
    expect(await cfg.json()).toEqual({ turnstile_site_key: '0x4AAAAAAGsXmcQ0JO_2nPpl', allow_self_signup: false });

    // Missing token -> 403 on early-testers & request-link
    expect((await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'Bot', email: 'bot@example.test', organization: 'Bots Inc' },
      envOverride: tsEnv,
    })).status).toBe(403);
    expect((await callProduct('/api/auth/request-link', {
      method: 'POST',
      body: { email: 'bot@example.test' },
      envOverride: tsEnv,
    })).status).toBe(403);

    // Mock Siteverify responses
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Wrong action -> 403
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, action: 'wrong_action', hostname: 'staging.attendclear.com' }), { status: 200 }));
    expect((await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'A', email: 'a@example.test', organization: 'Org', turnstile_token: 'tok-1' },
      envOverride: tsEnv,
    })).status).toBe(403);

    // Wrong hostname -> 403
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, action: 'early_access', hostname: 'evil.example.com' }), { status: 200 }));
    expect((await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'A', email: 'a@example.test', organization: 'Org', turnstile_token: 'tok-2' },
      envOverride: tsEnv,
    })).status).toBe(403);

    // Bot failure -> 403
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, 'error-codes': ['timeout-or-duplicate'] }), { status: 200 }));
    expect((await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'A', email: 'a@example.test', organization: 'Org', turnstile_token: 'tok-3' },
      envOverride: tsEnv,
    })).status).toBe(403);

    // Valid token + action + hostname -> 200
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, action: 'early_access', hostname: 'staging.attendclear.com' }), { status: 200 }));
    const okRes = await callProduct('/api/early-testers', {
      method: 'POST',
      body: { name: 'Real Person', email: 'real-ts@example.test', organization: 'Youth Org', turnstile_token: 'tok-ok' },
      envOverride: tsEnv,
    });
    expect(okRes.status).toBe(200);
  });

  it('sets store: false on OpenAI Responses API calls', async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ output_text: 'Hello family', usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 });
    });

    const text = await respond({ ...baseEnv, APP_MODE: 'product', OPENAI_API_KEY: 'test-key' } as Env, 1, 'draft', {
      instructions: 'Write a short check-in.',
      input: 'Facts',
    });
    expect(text).toBe('Hello family');
    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0].store).toBe(false);
  });

  it('backs up org data to R2 with SHA-256 checksum, enforces owner-only access, rejects tampered checksum, and restores into a fresh org', async () => {
    const { orgId, ownerCookie, staffCookie } = await createOrgWithData('backup-src', 'Backup Source Org');

    // Staff gets 403 on backup endpoints
    expect((await callProduct('/api/org/backups', { cookie: staffCookie })).status).toBe(403);
    expect((await callProduct('/api/org/backup', { method: 'POST', cookie: staffCookie })).status).toBe(403);

    // Owner triggers backup to R2
    const runRes = await callProduct('/api/org/backup', { method: 'POST', cookie: ownerCookie });
    expect(runRes.status).toBe(201);
    const created = (await runRes.json()) as OrgBackupResponse;
    expect(created.key).toMatch(new RegExp(`^backups/org/${orgId}/\\d{4}-\\d{2}-\\d{2}\\.json$`));
    expect(created.counts.kids).toBe(1);
    expect(created.counts.families).toBe(1);
    expect(created.counts.sessions).toBe(1);
    expect(created.counts.attendance).toBe(1);
    expect(created.counts.messages).toBe(1);

    // List backups returns our new R2 object
    const listRes = await callProduct('/api/org/backups', { cookie: ownerCookie });
    expect(listRes.status).toBe(200);
    const items = (await listRes.json()) as OrgBackupItem[];
    expect(items.some((b) => b.key === created.key && b.size > 100)).toBe(true);

    // Read backup directly from R2
    const obj = await baseEnv.PHOTOS.get(created.key);
    expect(obj).toBeTruthy();
    const payload = (await obj!.json()) as OrgBackupPayload;

    // Create fresh target Org C
    const targetOrg = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name) VALUES ('backup-dst', 'Restored Org')`).run();
    const targetOrgId = Number(targetOrg.meta.last_row_id);

    // Tampered checksum is rejected
    await expect(restoreOrgBackup(baseEnv, targetOrgId, { ...payload, sha256: '0'.repeat(64) })).rejects.toThrow('Backup checksum verification failed.');

    // Valid restore succeeds and matches exact row counts in target Org C
    const { restored } = await restoreOrgBackup(baseEnv, targetOrgId, payload);
    expect(restored.programs).toBe(1);
    expect(restored.sites).toBe(1);
    expect(restored.families).toBe(1);
    expect(restored.kids).toBe(1);
    expect(restored.mentors).toBe(1);
    expect(restored.matches).toBe(1);
    expect(restored.sessions).toBe(1);
    expect(restored.attendance).toBe(1);
    expect(restored.followups).toBe(1);
    expect(restored.messages).toBe(1);

    const restoredKid = await baseEnv.DB.prepare(`SELECT first_name, last_name, program FROM kids WHERE org_id=?`).bind(targetOrgId).first<{ first_name: string; last_name: string; program: string }>();
    expect(restoredKid).toEqual({ first_name: 'Lucas', last_name: 'Lopez', program: 'Tutoring' });
  });
});
