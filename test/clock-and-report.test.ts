import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import { availableQuarters, quarterBounds } from '../worker/lib/periods';
import { todayISO, type Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function makeOrgSession(opts: {
  slug: string;
  name: string;
  timeZone?: string;
  fyStartMonth?: number;
  email: string;
  userName?: string;
}): Promise<{ orgId: number; cookie: string }> {
  const now = Math.floor(Date.now() / 1000);
  const org = await baseEnv.DB.prepare(
    `INSERT INTO organizations (slug, name, time_zone, fiscal_year_start_month) VALUES (?, ?, ?, ?)`,
  ).bind(opts.slug, opts.name, opts.timeZone ?? 'America/New_York', opts.fyStartMonth ?? 7).run();
  const orgId = Number(org.meta.last_row_id);
  const user = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(opts.email, opts.userName ?? 'Jordan').run();
  const userId = Number(user.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(userId, orgId).run();
  const raw = randomToken();
  await baseEnv.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();
  return { orgId, cookie: raw };
}

async function callProduct(path: string, cookie?: string) {
  const headers = new Headers();
  if (cookie) headers.set('Cookie', `${SESSION_COOKIE}=${cookie}`);
  const req = new Request(`https://staging.attendclear.com${path}`, { headers });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product' } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('real org clock, dynamic report periods, and clean empty product orgs', () => {
  it('uses real date in org time zone for product mode and frozen DEMO_TODAY for demo mode', async () => {
    const productEnv = { ...baseEnv, APP_MODE: 'product' } as Env;
    const demoEnv = { ...baseEnv, APP_MODE: 'demo' } as Env;

    const realLa = todayISO(productEnv, 'America/Los_Angeles');
    expect(realLa).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(realLa).not.toBe('2026-09-23');
    expect(todayISO(demoEnv, 'America/Los_Angeles')).toBe('2026-09-23');

    const { cookie } = await makeOrgSession({
      slug: 'pacific-youth',
      name: 'Pacific Youth Network',
      timeZone: 'America/Los_Angeles',
      email: 'director@pacific.test',
      userName: 'Maya',
    });

    const health = await callProduct('/api/health');
    expect(health.status).toBe(200);
    const h = (await health.json()) as { today: string; mode: string };
    expect(h.mode).toBe('product');
    expect(h.today).not.toBe('2026-09-23');

    const about = await callProduct('/api/about', cookie);
    expect(about.status).toBe(200);
    const a = (await about.json()) as { today: string };
    expect(a.today).toBe(realLa);

    // Fiscal quarter math checks
    expect(quarterBounds(2027, 1, 7)).toEqual({ key: 'FY27Q1', label: 'Q1 FY2027', start: '2026-07-01', end: '2026-09-30' });
    expect(quarterBounds(2027, 2, 7)).toEqual({ key: 'FY27Q2', label: 'Q2 FY2027', start: '2026-10-01', end: '2026-12-31' });
    expect(quarterBounds(2026, 4, 1)).toEqual({ key: 'FY26Q4', label: 'Q4 FY2026', start: '2026-10-01', end: '2026-12-31' });
    const qs = availableQuarters('2026-12-12', 7, 4);
    expect(qs.map((q) => q.key)).toEqual(['FY27Q2', 'FY27Q1', 'FY26Q4', 'FY26Q3']);
  });

  it('serves clean empty product org across all endpoints with zero Tidepath/Marisol strings and zero NaN', async () => {
    const { cookie } = await makeOrgSession({
      slug: 'fresh-nonprofit',
      name: 'Sunrise Youth Center',
      timeZone: 'America/Chicago',
      fiscal_year_start_month: 7,
      email: 'staff@sunrise.test',
      userName: 'Devon',
    } as Parameters<typeof makeOrgSession>[0]);

    const endpoints = [
      '/api/week',
      '/api/calls',
      '/api/kids',
      '/api/families',
      '/api/mentors',
      '/api/report',
      '/api/live',
      '/api/about',
      '/api/calendar.ics',
    ];

    for (const ep of endpoints) {
      const res = await callProduct(ep, cookie);
      expect(res.status, `GET ${ep} on empty org should return 200`).toBe(200);
      const body = await res.text();
      expect(body, `${ep} must not mention Tidepath`).not.toMatch(/tidepath/i);
      expect(body, `${ep} must not mention Marisol`).not.toMatch(/marisol/i);
      expect(body, `${ep} must not contain NaN`).not.toContain('NaN');
    }

    const weekRes = await callProduct('/api/week', cookie);
    const week = (await weekRes.json()) as { greeting: string; sheets_in: number; sheets_expected: number };
    expect(week.greeting).toContain('Devon');
    expect(week.sheets_in).toBe(0);
    expect(week.sheets_expected).toBe(0);

    const repRes = await callProduct('/api/report', cookie);
    const rep = (await repRes.json()) as { org: string; kpis: { key: string; value: string }[]; available_quarters: { key: string }[] };
    expect(rep.org).toBe('Sunrise Youth Center');
    expect(rep.available_quarters.length).toBe(4);
    expect(rep.kpis.find((k) => k.key === 'kids_served')?.value).toBe('0');
    expect(rep.kpis.find((k) => k.key === 'sessions')?.value).toBe('0');
    expect(rep.kpis.find((k) => k.key === 'hours')?.value).toBe('0');
  });

  it('computes accurate reports across two different fiscal quarters and a custom date range', async () => {
    const { orgId, cookie } = await makeOrgSession({
      slug: 'multi-quarter-org',
      name: 'Harbor Youth Alliance',
      timeZone: 'America/New_York',
      fyStartMonth: 7,
      email: 'lead@harbor.test',
      userName: 'Priya',
    });

    const fam = await baseEnv.DB.prepare(
      `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, language, created_from)
       VALUES (?, 'Rivera', 'Elena Rivera', 'Mom', '305-555-0101', 'es', 'webform')`,
    ).bind(orgId).run();
    const famId = Number(fam.meta.last_row_id);

    const kid1 = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at)
       VALUES (?, ?, 'Mateo', 'Rivera', 'Harbor MS', '6th', 'mentoring', 'Harbor Center', '2026-07-01')`,
    ).bind(orgId, famId).run();
    const kid1Id = Number(kid1.meta.last_row_id);

    const kid2 = await baseEnv.DB.prepare(
      `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, site, enrolled_at)
       VALUES (?, ?, 'Sofia', 'Rivera', 'Harbor MS', '8th', 'workshop', 'Harbor Center', '2026-07-01')`,
    ).bind(orgId, famId).run();
    const kid2Id = Number(kid2.meta.last_row_id);

    const mentor = await baseEnv.DB.prepare(
      `INSERT INTO mentors (org_id, full_name, phone) VALUES (?, 'Carlos Mendez', '305-555-0202')`,
    ).bind(orgId).run();
    const mentorId = Number(mentor.meta.last_row_id);

    // Quarter 1 (FY27Q1: 2026-07-01..2026-09-30): 1 session on 2026-08-12 with 1 kid present, 2.0 hours
    const s1 = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, start_time, facilitator_mentor_id, source, status)
       VALUES (?, 'mentoring', 'Harbor Center', '2026-08-12', '16:00', ?, 'manual', 'confirmed')`,
    ).bind(orgId, mentorId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Mateo Rivera', 'present', 1, 'staff', '2026-08-12T18:00:00')`,
    ).bind(orgId, s1.meta.last_row_id, kid1Id).run();
    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key)
       VALUES (?, ?, ?, '2026-08-12', 'Harbor Center', 'mentoring', 2.0, '2026-08-12T18:00:00', 'sheet', 'h-q1-1')`,
    ).bind(orgId, mentorId, s1.meta.last_row_id).run();

    // Quarter 2 (FY27Q2: 2026-10-01..2026-12-31): 2 sessions (Oct 14 + Nov 18) with both kids, 4.5 hours
    const s2 = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, start_time, facilitator_mentor_id, source, status)
       VALUES (?, 'mentoring', 'Harbor Center', '2026-10-14', '16:00', ?, 'manual', 'confirmed')`,
    ).bind(orgId, mentorId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Mateo Rivera', 'present', 1, 'staff', '2026-10-14T18:00:00'),
              (?, ?, ?, 'Sofia Rivera', 'absent', 2, 'staff', '2026-10-14T18:00:00')`,
    ).bind(orgId, s2.meta.last_row_id, kid1Id, orgId, s2.meta.last_row_id, kid2Id).run();
    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key)
       VALUES (?, ?, ?, '2026-10-14', 'Harbor Center', 'mentoring', 2.0, '2026-10-14T18:00:00', 'sheet', 'h-q2-1')`,
    ).bind(orgId, mentorId, s2.meta.last_row_id).run();

    const s3 = await baseEnv.DB.prepare(
      `INSERT INTO sessions (org_id, program, site, held_at, start_time, facilitator_mentor_id, source, status)
       VALUES (?, 'workshop', 'Harbor Center', '2026-11-18', '18:00', ?, 'manual', 'confirmed')`,
    ).bind(orgId, mentorId).run();
    await baseEnv.DB.prepare(
      `INSERT INTO attendance (org_id, session_id, kid_id, raw_text, mark, row_index, match_method, confirmed_at)
       VALUES (?, ?, ?, 'Sofia Rivera', 'present', 1, 'staff', '2026-11-18T20:00:00')`,
    ).bind(orgId, s3.meta.last_row_id, kid2Id).run();
    await baseEnv.DB.prepare(
      `INSERT INTO hours (org_id, mentor_id, session_id, held_on, site, program, hours, reported_at, source, dedupe_key)
       VALUES (?, ?, ?, '2026-11-18', 'Harbor Center', 'workshop', 2.5, '2026-11-18T20:00:00', 'sheet', 'h-q2-2')`,
    ).bind(orgId, mentorId, s3.meta.last_row_id).run();

    // Verify FY27Q1
    const q1Res = await callProduct('/api/report?quarter=FY27Q1', cookie);
    expect(q1Res.status).toBe(200);
    const q1 = (await q1Res.json()) as { quarter: string; kpis: { key: string; value: string }[] };
    expect(q1.quarter).toBe('FY27Q1');
    expect(q1.kpis.find((k) => k.key === 'kids_served')?.value).toBe('1');
    expect(q1.kpis.find((k) => k.key === 'sessions')?.value).toBe('1');
    expect(q1.kpis.find((k) => k.key === 'hours')?.value).toBe('2');

    // Verify FY27Q2
    const q2Res = await callProduct('/api/report?quarter=FY27Q2', cookie);
    expect(q2Res.status).toBe(200);
    const q2 = (await q2Res.json()) as { quarter: string; kpis: { key: string; value: string }[] };
    expect(q2.quarter).toBe('FY27Q2');
    expect(q2.kpis.find((k) => k.key === 'kids_served')?.value).toBe('2');
    expect(q2.kpis.find((k) => k.key === 'sessions')?.value).toBe('2');
    expect(q2.kpis.find((k) => k.key === 'hours')?.value).toBe('4.5');

    // Verify custom date range spanning Aug 1 to Oct 31 (includes s1 + s2, excludes s3)
    const customRes = await callProduct('/api/report?start=2026-08-01&end=2026-10-31', cookie);
    expect(customRes.status).toBe(200);
    const custom = (await customRes.json()) as { quarter: string; period: { start: string; end: string }; kpis: { key: string; value: string }[] };
    expect(custom.quarter).toBe('custom');
    expect(custom.period).toEqual({ start: '2026-08-01', end: '2026-10-31' });
    expect(custom.kpis.find((k) => k.key === 'kids_served')?.value).toBe('1');
    expect(custom.kpis.find((k) => k.key === 'sessions')?.value).toBe('2');
    expect(custom.kpis.find((k) => k.key === 'hours')?.value).toBe('4');

    // Verify invalid custom range returns 400
    const badRange = await callProduct('/api/report?start=2026-12-01&end=2026-10-01', cookie);
    expect(badRange.status).toBe(400);
  });
});
