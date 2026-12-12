import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../worker/lib/util';
import * as views from '../worker/lib/views';
import { SEED_STATEMENTS } from '../worker/seed/seed-sql';

const workerEnv = env as unknown as Env;

describe('quarterly report math on seeded data', () => {
  beforeAll(async () => {
    await workerEnv.DB.batch(SEED_STATEMENTS.map((s) => workerEnv.DB.prepare(s)));
  });

  it('computes accurate KPIs, excludes unclear marks from attendance rate, and deduplicates hours', async () => {
    const r = await views.report(workerEnv, 1);
    const kpi = (key: string) => r.kpis.find((k) => k.key === key);

    // Verify KPIs against direct SQL queries on seeded Q1 FY2027 data (2026-07-01..2026-09-30)
    const servedRow = await workerEnv.DB.prepare(
      `SELECT COUNT(DISTINCT a.kid_id) AS kids, COUNT(DISTINCT k.family_id) AS families
       FROM attendance a
       JOIN sessions s ON s.id = a.session_id
       JOIN kids k ON k.id = a.kid_id
       WHERE a.mark = 'present' AND s.held_at BETWEEN '2026-07-01' AND '2026-09-30'`,
    ).first<{ kids: number; families: number }>();

    const marksRow = await workerEnv.DB.prepare(
      `SELECT
         SUM(a.mark = 'present') AS p,
         SUM(a.mark = 'absent') AS ab,
         SUM(a.mark = 'unclear') AS u
       FROM attendance a
       JOIN sessions s ON s.id = a.session_id
       WHERE a.kid_id IS NOT NULL AND s.status = 'confirmed' AND s.held_at BETWEEN '2026-07-01' AND '2026-09-30'`,
    ).first<{ p: number; ab: number; u: number }>();

    const sessRow = await workerEnv.DB.prepare(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT site) AS sites
       FROM sessions WHERE status = 'confirmed' AND held_at BETWEEN '2026-07-01' AND '2026-09-30'`,
    ).first<{ n: number; sites: number }>();

    const hoursRow = await workerEnv.DB.prepare(
      `SELECT
         ROUND(SUM(CASE WHEN superseded_by IS NULL THEN hours ELSE 0 END), 1) AS total,
         SUM(CASE WHEN superseded_by IS NOT NULL THEN 1 ELSE 0 END) AS dupes
       FROM hours WHERE held_on BETWEEN '2026-07-01' AND '2026-09-30'`,
    ).first<{ total: number; dupes: number }>();

    expect(servedRow).toBeTruthy();
    expect(marksRow).toBeTruthy();
    expect(sessRow).toBeTruthy();
    expect(hoursRow).toBeTruthy();

    // Kids served & families served
    expect(Number(kpi('kids_served')?.value)).toBe(servedRow!.kids);
    expect(servedRow!.kids).toBeGreaterThan(50);
    expect(r.families_served).toBe(servedRow!.families);
    expect(kpi('kids_served')?.sub).toBe(`from ${servedRow!.families} families`);

    // Attendance rate explicitly excludes unclear marks: present / (present + absent)
    const expectedRate = Math.round((marksRow!.p / (marksRow!.p + marksRow!.ab)) * 100);
    expect(kpi('attendance')?.value).toBe(`${expectedRate}%`);
    expect(kpi('attendance')?.sub).toContain(`${marksRow!.u} unclear mark`);

    // Sessions count
    expect(Number(kpi('sessions')?.value)).toBe(sessRow!.n);
    expect(sessRow!.n).toBe(39);
    expect(kpi('sessions')?.sub).toBe(`at ${sessRow!.sites} places`);

    // Volunteer hours exclude superseded duplicate entries
    expect(Number(kpi('hours')?.value)).toBe(hoursRow!.total);
    expect(hoursRow!.dupes).toBeGreaterThan(0);
    expect(kpi('hours')?.sub).toContain(`${hoursRow!.dupes} duplicate`);

    // Breakdowns cover program, site, and all 3 pilot languages
    expect(r.by.program.map((p) => p.label).sort()).toEqual(['Counseling', 'Mentoring', 'Workshops']);
    expect(r.by.program.find((p) => p.label === 'Counseling')?.locked).toBe(true);
    expect(r.by.site.length).toBe(sessRow!.sites);
    expect(r.by.language.map((l) => l.label)).toEqual(['Spanish', 'Haitian Creole', 'English']);
    const langKidsSum = r.by.language.reduce((sum, l) => sum + l.kids, 0);
    expect(langKidsSum).toBe(servedRow!.kids);
  });
});
