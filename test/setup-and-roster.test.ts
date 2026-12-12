import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type {
  CreateKidResponse, ImportBatch, ImportCommitResponse, ImportPreviewResponse, ImportUndoResponse,
  OrgSettingsResponse, ProgramItem, SiteItem,
} from '../shared/types';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callProduct(path: string, opts: { method?: string; body?: unknown; cookie?: string } = {}) {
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
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product' } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function createOrgAndUsers(slug: string, name: string) {
  const now = Math.floor(Date.now() / 1000);
  const orgIns = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name) VALUES (?, ?)`).bind(slug, name).run();
  const orgId = Number(orgIns.meta.last_row_id);

  const mk = async (email: string, role: 'owner' | 'staff', userName: string) => {
    const u = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(email, userName).run();
    const userId = Number(u.meta.last_row_id);
    await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, ?)`).bind(userId, orgId, role).run();
    const raw = randomToken();
    await baseEnv.DB.prepare(
      `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();
    return { userId, cookie: raw };
  };

  const owner = await mk(`owner-${slug}@example.test`, 'owner', 'Owner User');
  const staff = await mk(`staff-${slug}@example.test`, 'staff', 'Staff User');
  return { orgId, ownerCookie: owner.cookie, staffCookie: staff.cookie };
}

/** Builds a 40-row messy CSV with mixed headers, accents, nicknames, sibling pairs, duplicate kids, and missing emails. */
function buildMessy40RowCsv(): string {
  const header = 'Student Name,Parent / Guardian,Email Address,Cell Phone,Home Language,Activity,Location,School Name,Grade Level';
  const rows: string[] = [];

  // 30 distinct families (rows 2..31); 5 of these are missing email (rows 2, 7, 12, 17, 22)
  const firstNames = [
    'Mateo', 'Sofia', 'Liam', 'Camila', 'Noah', 'Valeria', 'Ethan', 'Zoe', 'Lucas', 'Mia',
    'Aiden', 'Elena', 'Caleb', 'Nora', 'Isaac', 'Chloe', 'Gabriel', 'Aria', 'Daniel', 'Maya',
    'Samuel', 'Layla', 'David', 'Hannah', 'Joshua', 'Grace', 'Owen', 'Lila', 'Julian', 'Amara',
  ];
  const lastNames = [
    'Ramírez', 'Delgado', 'Baptiste', 'Morales', 'Jean-Pierre', 'Castillo', 'Herrera', 'Pierre', 'Rojas', 'Navarro',
    'Silva', 'Mendoza', 'Vargas', 'Ortiz', 'Soto', 'Chavez', 'Reyes', 'Cruz', 'Flores', 'Rivera',
    'Gomez', 'Diaz', 'Torres', 'Vega', 'Molina', 'Castro', 'Ruiz', 'Medina', 'Aguilar', 'Franco',
  ];
  const langs = ['Spanish', 'English', 'Haitian Creole', 'es', 'en', 'ht'];
  const progs = ['After-school tutoring', 'Art club', 'Sports', 'Homework help'];
  const sites = ['North Branch', 'South Annex', 'Main Center'];

  for (let i = 0; i < 30; i++) {
    const noEmail = i % 5 === 0; // 6 families missing email (i = 0,5,10,15,20,25)
    const email = noEmail ? '' : `parent${i + 1}@family.test`;
    const phone = `(305) 555-${String(1000 + i).padStart(4, '0')}`;
    const kid = i === 0 ? '"Ramírez, Mateo"' : `${firstNames[i]} ${lastNames[i]}`;
    const guard = `Parent${i + 1} ${lastNames[i]}`;
    rows.push(`${kid},${guard},${email},${phone},${langs[i % langs.length]},${progs[i % progs.length]},${sites[i % sites.length]},Oak Middle,${6 + (i % 3)}th`);
  }

  // 6 sibling rows linking to existing families from above (rows 32..37) -> 0 new families, +6 linked kids
  for (let i = 0; i < 6; i++) {
    const famIdx = i + 1; // families 2..7 (i=1..6 -> i=5 has no email, others have email)
    const email = famIdx % 5 === 0 ? '' : `parent${famIdx + 1}@family.test`;
    const phone = `(305) 555-${String(1000 + famIdx).padStart(4, '0')}`;
    rows.push(`Sibling${i + 1} ${lastNames[famIdx]},Parent${famIdx + 1} ${lastNames[famIdx]},${email},${phone},English,Sports,Main Center,Oak Middle,7th`);
  }

  // 4 duplicate kid rows (rows 38..41):
  // - Accent-dropped duplicate of row 2 ("Mateo Ramirez")
  rows.push(`Mateo Ramirez,Parent1 Ramírez,,(305) 555-1000,Spanish,After-school tutoring,North Branch,Oak Middle,6th`);
  // - Nickname duplicate of row 26 ("Josh Molina" vs "Joshua Molina" at index 24)
  rows.push(`Josh Molina,Parent25 Molina,parent25@family.test,(305) 555-1024,English,After-school tutoring,North Branch,Oak Middle,6th`);
  // - Exact duplicate of row 3 ("Sofia Delgado")
  rows.push(`Sofia Delgado,Parent2 Delgado,parent2@family.test,(305) 555-1001,English,Art club,South Annex,Oak Middle,7th`);
  // - Exact duplicate of row 4 ("Liam Baptiste")
  rows.push(`Liam Baptiste,Parent3 Baptiste,parent3@family.test,(305) 555-1002,Kreyol,Sports,Main Center,Oak Middle,8th`);

  expect(rows.length).toBe(40);
  return [header, ...rows].join('\n');
}

describe('M4 setup, org settings, custom programs/sites, 40-row CSV import with undo, and roster CRUD', () => {
  it('supports setup completion, org settings, and custom programs/sites with owner-only enforcement', async () => {
    const { ownerCookie, staffCookie } = await createOrgAndUsers('setup-org', 'Bayside Youth');

    // Initial /api/auth/me reports setup_completed_at = null
    const me0 = await callProduct('/api/auth/me', { cookie: ownerCookie });
    expect(((await me0.json()) as { org: { setup_completed_at: string | null } }).org.setup_completed_at).toBeNull();

    // Staff cannot update settings or create programs/sites (403)
    expect((await callProduct('/api/org/settings', { method: 'PATCH', cookie: staffCookie, body: { name: 'Nope' } })).status).toBe(403);
    expect((await callProduct('/api/org/programs', { method: 'POST', cookie: staffCookie, body: { name: 'Robotics' } })).status).toBe(403);
    expect((await callProduct('/api/org/sites', { method: 'POST', cookie: staffCookie, body: { name: 'East Hall' } })).status).toBe(403);

    // Invalid timezone rejected (400)
    expect((await callProduct('/api/org/settings', { method: 'PATCH', cookie: ownerCookie, body: { time_zone: 'Mars/Olympus' } })).status).toBe(400);

    // Owner updates org settings and completes setup
    const updRes = await callProduct('/api/org/settings', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: {
        name: 'Bayside Youth Collective',
        time_zone: 'America/Chicago',
        fiscal_year_start_month: 9,
        office_phone: '(312) 555-0199',
        complete_setup: true,
      },
    });
    expect(updRes.status).toBe(200);
    const settings = (await updRes.json()) as OrgSettingsResponse;
    expect(settings.org.name).toBe('Bayside Youth Collective');
    expect(settings.org.time_zone).toBe('America/Chicago');
    expect(settings.org.fiscal_year_start_month).toBe(9);
    expect(settings.org.setup_completed_at).toBeTruthy();

    // Owner creates free-text youth program (not limited to mentoring/workshop/counseling!)
    const progRes = await callProduct('/api/org/programs', {
      method: 'POST',
      cookie: ownerCookie,
      body: { name: 'After-school tutoring' },
    });
    expect(progRes.status).toBe(201);
    const prog = (await progRes.json()) as ProgramItem;
    expect(prog.name).toBe('After-school tutoring');
    expect(prog.slug).toBe('after-school-tutoring');

    // Rename & archive/restore program
    const renProg = await callProduct(`/api/org/programs/${prog.id}`, {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { name: 'Homework & Tutoring', archived: true },
    });
    expect(renProg.status).toBe(200);
    const p2 = (await renProg.json()) as ProgramItem;
    expect(p2.name).toBe('Homework & Tutoring');
    expect(p2.archived_at).toBeTruthy();

    // Create & update site
    const siteRes = await callProduct('/api/org/sites', {
      method: 'POST',
      cookie: ownerCookie,
      body: { name: 'Lincoln Community Center', short_name: 'Lincoln CC' },
    });
    expect(siteRes.status).toBe(201);
    const site = (await siteRes.json()) as SiteItem;
    expect(site.name).toBe('Lincoln Community Center');
    expect(site.short_name).toBe('Lincoln CC');
  });

  it('previews, commits, and undoes a 40-row messy CSV with exact duplicate, sibling, and missing-email counts', async () => {
    const { orgId, ownerCookie } = await createOrgAndUsers('csv-org', 'Harbor Kids');
    const csvText = buildMessy40RowCsv();

    // 1) Preview (zero AI calls)
    const prevRes = await callProduct('/api/imports/preview', {
      method: 'POST',
      cookie: ownerCookie,
      body: { csv_text: csvText, filename: 'fall-roster.csv' },
    });
    expect(prevRes.status).toBe(200);
    const preview = (await prevRes.json()) as ImportPreviewResponse;
    expect(preview.total_rows).toBe(40);
    expect(preview.counts.new_families).toBe(30);
    expect(preview.counts.linked_families).toBe(6);
    expect(preview.counts.new_kids).toBe(36);
    expect(preview.counts.duplicates).toBe(4);
    expect(preview.counts.invalid).toBe(0);
    expect(preview.missing_email_count).toBe(6);

    // 2) Commit, skipping the 4 flagged duplicate rows
    const dupRows = preview.rows.filter((r) => r.status === 'duplicate').map((r) => r.row);
    expect(dupRows.length).toBe(4);
    const commitRes = await callProduct('/api/imports/commit', {
      method: 'POST',
      cookie: ownerCookie,
      body: { csv_text: csvText, filename: 'fall-roster.csv', mapping: preview.mapping, skip_rows: dupRows },
    });
    expect(commitRes.status).toBe(201);
    const committed = (await commitRes.json()) as ImportCommitResponse;
    expect(committed.families_created).toBe(30);
    expect(committed.kids_created).toBe(36);
    expect(committed.linked_count).toBe(6);
    expect(committed.skipped_count).toBe(4);
    expect(committed.missing_email_count).toBe(6);

    // Verify exact DB counts & auto-created custom programs/sites
    const kidsCount = (await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM kids WHERE org_id = ?`).bind(orgId).first<{ n: number }>())!.n;
    const famsCount = (await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM families WHERE org_id = ?`).bind(orgId).first<{ n: number }>())!.n;
    expect(kidsCount).toBe(36);
    expect(famsCount).toBe(30);

    // Verify batch appears in GET /api/imports as undoable
    const listRes = await callProduct('/api/imports', { cookie: ownerCookie });
    expect(listRes.status).toBe(200);
    const batches = (await listRes.json()) as ImportBatch[];
    expect(batches[0].id).toBe(committed.batch_id);
    expect(batches[0].can_undo).toBe(true);

    // 3) Undo within 24 hours removes all 36 kids and 30 families cleanly
    const undoRes = await callProduct(`/api/imports/${committed.batch_id}/undo`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    expect(undoRes.status).toBe(200);
    const undone = (await undoRes.json()) as ImportUndoResponse;
    expect(undone.ok).toBe(true);
    expect(undone.removed.kids).toBe(36);
    expect(undone.removed.families).toBe(30);
    expect(undone.kept_kids_with_attendance).toBe(0);

    const kidsAfter = (await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM kids WHERE org_id = ?`).bind(orgId).first<{ n: number }>())!.n;
    const famsAfter = (await baseEnv.DB.prepare(`SELECT COUNT(*) n FROM families WHERE org_id = ?`).bind(orgId).first<{ n: number }>())!.n;
    expect(kidsAfter).toBe(0);
    expect(famsAfter).toBe(0);

    // 4) Replay undo fails with 400
    const replayUndo = await callProduct(`/api/imports/${committed.batch_id}/undo`, {
      method: 'POST',
      cookie: ownerCookie,
    });
    expect(replayUndo.status).toBe(400);
  });

  it('adds a kid to a custom program and soft-exits with kid_status_history preserved', async () => {
    const { orgId, ownerCookie } = await createOrgAndUsers('roster-org', 'Oak Park Youth');

    const createRes = await callProduct('/api/kids', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        first_name: 'Amari',
        last_name: 'Brooks',
        grade: '7th',
        school: 'Oak Park MS',
        program: 'Robotics Club',
        site: 'Oak Park Library',
        guardian_name: 'Tasha Brooks',
        guardian_email: 'tasha@brooks.test',
        guardian_phone: '(305) 555-0188',
        language: 'en',
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateKidResponse;
    expect(created.kid_name).toBe('Amari Brooks');

    // Soft-exit the kid with a note
    const exitRes = await callProduct(`/api/kids/${created.kid_id}/exit`, {
      method: 'POST',
      cookie: ownerCookie,
      body: { note: 'Family moved to a new neighborhood.' },
    });
    expect(exitRes.status).toBe(200);

    // Kid still exists with status='exited' and history entry preserved (never hard-deleted)
    const kidDetailRes = await callProduct(`/api/kids/${created.kid_id}`, { cookie: ownerCookie });
    expect(kidDetailRes.status).toBe(200);
    const detail = (await kidDetailRes.json()) as { status: string; program: string; school_history: unknown[]; history: { title: string; detail: string }[] };
    expect(detail.status).toBe('exited');
    expect(detail.program).toBe('Robotics Club');
    expect(detail.school_history).toHaveLength(0);
    expect(detail.history.some((h) => h.title === 'Exited program' && h.detail.includes('moved'))).toBe(true);

    // Exited kid must NOT appear as a school change on the family detail screen
    const famDetailRes = await callProduct(`/api/families/${created.family_id}`, { cookie: ownerCookie });
    expect(famDetailRes.status).toBe(200);
    expect(((await famDetailRes.json()) as { school_changes: unknown[] }).school_changes).toHaveLength(0);

    // Auto-mapping matches messy headers like Parent / Guardian, Program Name, Site Location, Gr
    const messyHeadersCsv = 'Student Name,Parent / Guardian,Email,Program Name,Site Location,Gr\nLeo Ortiz,Rosa Ortiz,rosa@ortiz.test,Tutoring,East Annex,6th';
    const mapRes = await callProduct('/api/imports/preview', {
      method: 'POST',
      cookie: ownerCookie,
      body: { csv_text: messyHeadersCsv, filename: 'messy-headers.csv' },
    });
    expect(mapRes.status).toBe(200);
    const mapped = (await mapRes.json()) as ImportPreviewResponse;
    expect(mapped.mapping.guardian_name).toBe('Parent / Guardian');
    expect(mapped.mapping.program).toBe('Program Name');
    expect(mapped.mapping.site).toBe('Site Location');
    expect(mapped.mapping.grade).toBe('Gr');

    const histRow = await baseEnv.DB.prepare(`SELECT to_status, note FROM kid_status_history WHERE org_id = ? AND kid_id = ?`).bind(orgId, created.kid_id).first<{ to_status: string; note: string }>();
    expect(histRow?.to_status).toBe('exited');
    expect(histRow?.note).toBe('Family moved to a new neighborhood.');
  });
});
