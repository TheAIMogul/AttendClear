import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callProduct(path: string, init: RequestInit = {}, cookie?: string) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  let body = init.body;
  if (cookie) headers.set('Cookie', `${SESSION_COOKIE}=${cookie}`);
  if (method !== 'GET' && method !== 'HEAD') {
    if (!headers.has('Origin')) headers.set('Origin', 'https://staging.attendclear.com');
    if (method !== 'DELETE' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
      if (body === undefined) body = '{}';
    }
  }
  const req = new Request(`https://staging.attendclear.com${path}`, { ...init, method, headers, ...(body !== undefined ? { body } : {}) });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product' } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function createUserSession(email: string, orgId: number, role: 'owner' | 'staff', name: string): Promise<{ userId: number; cookie: string }> {
  const now = Math.floor(Date.now() / 1000);
  const u = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(email, name).run();
  const userId = Number(u.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, ?)`).bind(userId, orgId, role).run();
  const raw = randomToken();
  const tokenHash = await hashToken(raw);
  await baseEnv.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(tokenHash, userId, orgId, now + SESSION_TTL_SEC, now, now).run();
  return { userId, cookie: raw };
}

describe('multi-tenant isolation wall (Org A vs Org B)', () => {
  let orgA: number;
  let orgB: number;
  let cookieAOwner: string;
  let cookieBOwner: string;

  let bFamilyId: number;
  let bKidId: number;
  let bMentorId: number;
  let bSessionId: number;
  let bAttendanceId: number;
  let bFollowupId: number;
  let bInviteId: number;
  let bProgramId: number;
  let bSiteId: number;
  let bImportBatchId: number;
  let bPrintedSheetId: number;
  let bPhotoKey: string;

  beforeAll(async () => {
    const now = Math.floor(Date.now() / 1000);
    const oa = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name) VALUES ('org-a-test', 'Org Alpha Youth')`).run();
    orgA = Number(oa.meta.last_row_id);
    const ob = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name) VALUES ('org-b-test', 'Org Beta Mentoring')`).run();
    orgB = Number(ob.meta.last_row_id);

    cookieAOwner = (await createUserSession('owner-a@alpha.test', orgA, 'owner', 'Alice Alpha')).cookie;
    await createUserSession('staff-a@alpha.test', orgA, 'staff', 'Sam Alpha');
    const bOwner = await createUserSession('owner-b@beta.test', orgB, 'owner', 'Bob Beta');
    cookieBOwner = bOwner.cookie;

    // Seed complete Org B dataset with distinctive SecretB markers
    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, neighborhood, created_from)
       VALUES (?, 'SecretBHouse', 'SecretB Guardian', 'Mom', '(305) 555-9999', 'secretb@beta.test', 'en', 'SecretB Neighborhood', 'webform')`,
    ).bind(orgB).run();
    bFamilyId = Number(fam.meta.last_row_id);

    const kid = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at, status)
       VALUES (?, ?, 'SecretBKid', 'SecretBHouse', 'SecretB Middle', '7th', 'mentoring', 'SecretB Site', '2026-07-01', 'active')`,
    ).bind(orgB, bFamilyId).run();
    bKidId = Number(kid.meta.last_row_id);

    const mentor = await baseEnv.DB.prepare(
      `INSERT INTO mentors (org_id, full_name, phone, email) VALUES (?, 'SecretBMentor', '(305) 555-8888', 'mentor@beta.test')`,
    ).bind(orgB).run();
    bMentorId = Number(mentor.meta.last_row_id);

    await baseEnv.DB.prepare(
      `INSERT INTO matches (org_id, kid_id, mentor_id, started_at) VALUES (?, ?, ?, '2026-07-05')`,
    ).bind(orgB, bKidId, bMentorId).run();

    bPhotoKey = `org/${orgB}/uploads/test.jpg`;
    await baseEnv.PHOTOS.put(bPhotoKey, new TextEncoder().encode('fake-jpeg-bytes-org-b'), {
      httpMetadata: { contentType: 'image/jpeg' },
    });

    const sess = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, start_time, facilitator_mentor_id, source, photo_key, photo_url, photo_sha256, status, captured_by, captured_at)
       VALUES (?, 'mentoring', 'SecretB Site', '2026-09-16', '16:00', ?, 'photo', ?, ?, 'sha-org-b-1', 'confirmed', 'Bob Beta', '2026-09-16T17:00:00')`,
    ).bind(orgB, bMentorId, bPhotoKey, `/api/photos/${bPhotoKey}`).run();
    bSessionId = Number(sess.meta.last_row_id);

    const att = await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_probability, match_method, confirmed_at)
       VALUES (?, ?, ?, 'SecretBKid S.', 'absent', 1, 0.96, 'auto', '2026-09-16T17:00:00')`,
    ).bind(orgB, bSessionId, bKidId).run();
    bAttendanceId = Number(att.meta.last_row_id);

    await baseEnv.DB.prepare(
      `INSERT INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'kid', ?, 'SecretBKid S.', 'secretbkid s', 'sheet', 0.96, '2026-09-16T17:00:00')`,
    ).bind(orgB, bKidId).run();

    await baseEnv.DB.prepare(
      `INSERT INTO aliases (org_id, entity, entity_id, raw_text, normalized, source, probability, first_seen_at)
       VALUES (?, 'family', ?, 'SecretB Guardian', 'secretb guardian', 'form', 1, '2026-07-01T10:00:00')`,
    ).bind(orgB, bFamilyId).run();

    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key)
       VALUES (?, ?, ?, '2026-09-16', 'SecretB Site', 'mentoring', 2.0, '2026-09-16T18:00:00', 'sheet', 'b-dedupe-1')`,
    ).bind(orgB, bMentorId, bSessionId).run();

    const fu = await baseEnv.DB.prepare(
      `INSERT INTO followups (org_id, kid_id, family_id, reason_json, severity, severity_score, severity_confidence, language, draft_text, facts_json, status, first_miss_at, created_at, updated_at)
       VALUES (?, ?, ?, '{"missed":["2026-09-16"]}', 'call', 2.1, 0.9, 'en', 'SecretB draft message', '[]', 'open', '2026-09-16', '2026-09-16T18:00:00', '2026-09-16T18:00:00')`,
    ).bind(orgB, bKidId, bFamilyId).run();
    bFollowupId = Number(fu.meta.last_row_id);

    await baseEnv.DB.prepare(
      `INSERT INTO contacts (org_id, family_id, kid_id, followup_id, kind, body, happened_at)
       VALUES (?, ?, ?, ?, 'note', 'SecretB note', '2026-09-17T10:00:00')`,
    ).bind(orgB, bFamilyId, bKidId, bFollowupId).run();

    await baseEnv.DB.prepare(
      `INSERT INTO messages (org_id, followup_id, family_id, channel, direction, to_number, body, provider, status, created_at)
       VALUES (?, ?, ?, 'whatsapp', 'out', '(305) 555-9999', 'SecretB outbound message', 'whatsapp_sandbox', 'sent', '2026-09-17T11:00:00')`,
    ).bind(orgB, bFollowupId, bFamilyId).run();

    await baseEnv.DB.prepare(
      `INSERT INTO signups (org_id, source, raw_json, received_at, family_id, kid_id, status)
       VALUES (?, 'webform', '{"guardian_first":"SecretB","guardian_last":"Guardian","kid_first":"SecretBKid","kid_last":"SecretBHouse"}', '2026-07-01T09:00:00', ?, ?, 'new')`,
    ).bind(orgB, bFamilyId, bKidId).run();

    const inv = await baseEnv.DB.prepare(
      `INSERT INTO invites (token_hash, org_id, email, role, invited_by_user_id, expires_at, created_at)
       VALUES (?, ?, 'pending-b@beta.test', 'staff', ?, ?, ?)`,
    ).bind(await hashToken(randomToken()), orgB, bOwner.userId, now + 86400, now).run();
    bInviteId = Number(inv.meta.last_row_id);

    const prog = await baseEnv.DB.prepare(
      `INSERT INTO programs (org_id, slug, name) VALUES (?, 'secretb-club', 'SecretB Club')`,
    ).bind(orgB).run();
    bProgramId = Number(prog.meta.last_row_id);

    const site = await baseEnv.DB.prepare(
      `INSERT INTO sites (org_id, name, short_name) VALUES (?, 'SecretB Center', 'SecretB')`,
    ).bind(orgB).run();
    bSiteId = Number(site.meta.last_row_id);

    const batch = await baseEnv.DB.prepare(
      `INSERT INTO import_batches (org_id, created_by_user_id, filename, rows_total, undo_expires_at)
       VALUES (?, ?, 'secretb.csv', 1, ?)`,
    ).bind(orgB, bOwner.userId, now + 86400).run();
    bImportBatchId = Number(batch.meta.last_row_id);

    const ps = await baseEnv.DB.prepare(
      `INSERT INTO printed_sheets (org_id, code, program_id, program, site_id, site, held_at, roster_json, blank_rows)
       VALUES (?, 'AC-SECRTB', ?, 'SecretB Club', ?, 'SecretB Center', '2026-09-16', '[]', 4)`,
    ).bind(orgB, bProgramId, bSiteId).run();
    bPrintedSheetId = Number(ps.meta.last_row_id);
  });

  it('rejects signed-out requests with 401 across protected API routes and photos', async () => {
    const protectedRoutes: [string, string][] = [
      ['GET', '/api/week'],
      ['GET', '/api/calls'],
      ['GET', '/api/kids'],
      ['GET', `/api/kids/${bKidId}`],
      ['GET', '/api/families'],
      ['GET', '/api/mentors'],
      ['GET', '/api/signups'],
      ['POST', '/api/signups'],
      ['GET', '/api/report'],
      ['GET', '/api/report/export.pdf'],
      ['GET', '/api/live'],
      ['GET', '/api/about'],
      ['GET', '/api/org/team'],
      ['GET', '/api/org/settings'],
      ['GET', '/api/org/backups'],
      ['POST', '/api/invites'],
      ['GET', '/api/imports'],
      ['GET', '/api/sheets/printable'],
      ['GET', '/api/sessions/roster'],
      ['GET', '/api/export/tracker.csv'],
      ['GET', '/api/calendar.ics'],
      ['GET', `/api/photos/${bPhotoKey}`],
    ];

    for (const [method, path] of protectedRoutes) {
      const res = await callProduct(path, { method });
      expect(res.status, `signed-out ${method} ${path} must return 401`).toBe(401);
    }
  });

  it('returns 404 for every Org B single-resource route when called by Org A (table-driven)', async () => {
    const routes: { name: string; method: string; path: string; body?: unknown }[] = [
      { name: 'GET kid', method: 'GET', path: `/api/kids/${bKidId}` },
      { name: 'PATCH kid', method: 'PATCH', path: `/api/kids/${bKidId}`, body: { grade: '8th' } },
      { name: 'POST kid exit', method: 'POST', path: `/api/kids/${bKidId}/exit`, body: { note: 'hijack' } },
      { name: 'GET family', method: 'GET', path: `/api/families/${bFamilyId}` },
      { name: 'PATCH family', method: 'PATCH', path: `/api/families/${bFamilyId}`, body: { phone: '555-0000' } },
      { name: 'POST family consent', method: 'POST', path: `/api/families/${bFamilyId}/consent`, body: { consent: true } },
      { name: 'GET mentor', method: 'GET', path: `/api/mentors/${bMentorId}` },
      { name: 'GET followup', method: 'GET', path: `/api/followups/${bFollowupId}` },
      { name: 'PATCH followup', method: 'PATCH', path: `/api/followups/${bFollowupId}`, body: { draft_text: 'hijack' } },
      { name: 'POST followup send', method: 'POST', path: `/api/followups/${bFollowupId}/send`, body: { channel: 'whatsapp' } },
      { name: 'POST followup called', method: 'POST', path: `/api/followups/${bFollowupId}/called`, body: { note: 'hijack' } },
      { name: 'POST followup replied', method: 'POST', path: `/api/followups/${bFollowupId}/replied`, body: { body: 'hijack' } },
      { name: 'POST followup not-needed', method: 'POST', path: `/api/followups/${bFollowupId}/not-needed` },
      { name: 'POST followup regenerate', method: 'POST', path: `/api/followups/${bFollowupId}/regenerate`, body: { language: 'es' } },
      { name: 'POST sheet read', method: 'POST', path: `/api/sheets/${bSessionId}/read` },
      { name: 'POST sheet read-workflow', method: 'POST', path: `/api/sheets/${bSessionId}/read-workflow` },
      { name: 'GET sheet status', method: 'GET', path: `/api/sheets/${bSessionId}/status` },
      { name: 'POST sheet confirm', method: 'POST', path: `/api/sheets/${bSessionId}/confirm`, body: { header: { program: 'mentoring', site: 'X', held_at: '2026-09-16', facilitator_mentor_id: null }, rows: [] } },
      { name: 'GET sheet svg', method: 'GET', path: `/api/sheets/${bSessionId}/image.svg` },
      { name: 'GET other org printable sheet', method: 'GET', path: `/api/sheets/printable/${bPrintedSheetId}` },
      { name: 'POST manual session with Org B kid', method: 'POST', path: `/api/sessions/manual`, body: { program: 'General', held_at: '2026-09-16', rows: [{ kid_id: bKidId, mark: 'present' }] } },
      { name: 'PATCH attendance', method: 'PATCH', path: `/api/attendance/${bAttendanceId}`, body: { mark: 'present' } },
      { name: 'PATCH session attendance', method: 'PATCH', path: `/api/sessions/${bSessionId}/attendance`, body: { kid_id: bKidId, mark: 'present' } },
      { name: 'GET report session evidence', method: 'GET', path: `/api/report/evidence/session:${bSessionId}` },
      { name: 'GET other org R2 photo', method: 'GET', path: `/api/photos/${bPhotoKey}` },
      { name: 'GET path traversal R2 photo', method: 'GET', path: `/api/photos/org/${orgA}/../${orgB}/uploads/test.jpg` },
      { name: 'DELETE other org invite', method: 'DELETE', path: `/api/invites/${bInviteId}` },
      { name: 'PATCH other org program', method: 'PATCH', path: `/api/org/programs/${bProgramId}`, body: { name: 'Hijack' } },
      { name: 'PATCH other org site', method: 'PATCH', path: `/api/org/sites/${bSiteId}`, body: { name: 'Hijack' } },
      { name: 'POST undo other org import', method: 'POST', path: `/api/imports/${bImportBatchId}/undo` },
    ];

    for (const tc of routes) {
      const init: RequestInit = {
        method: tc.method,
        headers: {
          'Content-Type': 'application/json',
          'X-Org-Id': String(orgB),
        },
        ...(tc.body !== undefined ? { body: JSON.stringify({ ...tc.body as object, org_id: orgB }) } : {}),
      };
      const sep = tc.path.includes('?') ? '&' : '?';
      const res = await callProduct(`${tc.path}${sep}org_id=${orgB}`, init, cookieAOwner);
      expect(res.status, `${tc.name} (${tc.method} ${tc.path}) must return 404 for Org A`).toBe(404);
    }
  });

  it('returns zero Org B records on all Org A list, search, aggregate, and export routes even with spoofed org_id', async () => {
    const endpoints = [
      `/api/week?org_id=${orgB}`,
      `/api/calls?status=open&org_id=${orgB}`,
      `/api/kids?org_id=${orgB}`,
      `/api/families?org_id=${orgB}`,
      `/api/mentors?org_id=${orgB}`,
      `/api/signups?org_id=${orgB}`,
      `/api/search?q=SecretB&org_id=${orgB}`,
      `/api/live?org_id=${orgB}`,
      `/api/report?org_id=${orgB}`,
      `/api/about?org_id=${orgB}`,
      `/api/org/team?org_id=${orgB}`,
      `/api/export/tracker.csv?org_id=${orgB}`,
      `/api/export/hours.csv?org_id=${orgB}`,
      `/api/export/messages.csv?org_id=${orgB}`,
      `/api/export/audience.csv?org_id=${orgB}`,
      `/api/calendar.ics?org_id=${orgB}`,
    ];

    for (const ep of endpoints) {
      const res = await callProduct(ep, { headers: { 'X-Org-Id': String(orgB) } }, cookieAOwner);
      expect(res.status, `GET ${ep} should succeed for Org A`).toBe(200);
      const text = await res.text();
      expect(text, `GET ${ep} leaked Org B data`).not.toContain('SecretB');
      expect(text, `GET ${ep} leaked Org B org name`).not.toContain('Org Beta');
      expect(text, `GET ${ep} leaked Org B invite`).not.toContain('pending-b@beta.test');
    }
  });

  it('allows Org B to read its own resources and private photo with private no-store cache headers', async () => {
    const kidRes = await callProduct(`/api/kids/${bKidId}`, {}, cookieBOwner);
    expect(kidRes.status).toBe(200);
    expect(await kidRes.text()).toContain('SecretBKid');

    const famRes = await callProduct(`/api/families/${bFamilyId}`, {}, cookieBOwner);
    expect(famRes.status).toBe(200);

    const fuRes = await callProduct(`/api/followups/${bFollowupId}`, {}, cookieBOwner);
    expect(fuRes.status).toBe(200);

    const photoRes = await callProduct(`/api/photos/${bPhotoKey}`, {}, cookieBOwner);
    expect(photoRes.status).toBe(200);
    expect(photoRes.headers.get('Cache-Control')).toBe('private, no-store');
    expect(new TextDecoder().decode(await photoRes.arrayBuffer())).toBe('fake-jpeg-bytes-org-b');
  });
});
