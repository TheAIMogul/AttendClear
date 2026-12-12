import { createExecutionContext, introspectWorkflowInstance, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { ManualAttendanceResponse, PrintableSheet, SheetStatusResponse, UploadResponse } from '../shared/types';
import worker from '../worker/index';
import { hashToken, randomToken, SESSION_COOKIE, SESSION_TTL_SEC } from '../worker/lib/auth';
import { encodeQrPayload, parseQrPayload } from '../worker/lib/printable';
import { matchRosterStep, type VisionStepOutput } from '../worker/lib/sheets';
import type { Env } from '../worker/lib/util';

const baseEnv = env as unknown as Env;

async function callProduct(path: string, opts: { method?: string; body?: BodyInit | object; cookie?: string; isForm?: boolean } = {}) {
  const method = (opts.method || 'GET').toUpperCase();
  const headers = new Headers();
  if (opts.cookie) headers.set('Cookie', `${SESSION_COOKIE}=${opts.cookie}`);
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('Origin', 'https://staging.attendclear.com');
  }
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (opts.isForm) {
      body = opts.body as BodyInit;
    } else {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(opts.body);
    }
  } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    headers.set('Content-Type', 'application/json');
    body = '{}';
  }
  const req = new Request(`https://staging.attendclear.com${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, { ...baseEnv, APP_MODE: 'product' } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const makeFakeJpeg = (seed: number) =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, seed, seed + 1, 0xff, 0xd9]);

async function seedOrgWithKids(slug: string, name: string) {
  const now = Math.floor(Date.now() / 1000);
  const org = await baseEnv.DB.prepare(`INSERT INTO organizations (slug, name, setup_completed_at) VALUES (?, ?, datetime('now'))`).bind(slug, name).run();
  const orgId = Number(org.meta.last_row_id);
  const user = await baseEnv.DB.prepare(`INSERT INTO users (email, name) VALUES (?, ?)`).bind(`lead-${slug}@example.test`, 'Coach Mia').run();
  const userId = Number(user.meta.last_row_id);
  await baseEnv.DB.prepare(`INSERT INTO memberships (user_id, org_id, role) VALUES (?, ?, 'owner')`).bind(userId, orgId).run();
  const raw = randomToken();
  await baseEnv.DB.prepare(
    `INSERT INTO sessions_auth (token_hash, user_id, org_id, expires_at, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(await hashToken(raw), userId, orgId, now + SESSION_TTL_SEC, now, now).run();

  const prog = await baseEnv.DB.prepare(`INSERT INTO programs (org_id, slug, name) VALUES (?, 'robotics', 'Robotics')`).bind(orgId).run();
  const programId = Number(prog.meta.last_row_id);
  const site = await baseEnv.DB.prepare(`INSERT INTO sites (org_id, name, short_name) VALUES (?, 'North Library', 'North')`).bind(orgId).run();
  const siteId = Number(site.meta.last_row_id);

  const fam = await baseEnv.DB.prepare(
    `INSERT INTO families (org_id, household_name, primary_contact_name, relationship, phone, email, language, created_from)
     VALUES (?, 'Santos', 'Ana Santos', 'Mom', '305-555-0111', 'ana@santos.test', 'es', 'staff')`,
  ).bind(orgId).run();
  const famId = Number(fam.meta.last_row_id);

  const k1 = await baseEnv.DB.prepare(
    `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, site_id, enrolled_at, status)
     VALUES (?, ?, 'Diego', 'Santos', 'North MS', '7th', 'Robotics', ?, 'North Library', ?, '2026-09-01', 'active')`,
  ).bind(orgId, famId, programId, siteId).run();
  const k2 = await baseEnv.DB.prepare(
    `INSERT INTO kids (org_id, family_id, first_name, last_name, school, grade, program, program_id, site, site_id, enrolled_at, status)
     VALUES (?, ?, 'Nadia', 'Santos', 'North MS', '6th', 'Robotics', ?, 'North Library', ?, '2026-09-01', 'active')`,
  ).bind(orgId, famId, programId, siteId).run();

  return { orgId, cookie: raw, programId, siteId, kid1Id: Number(k1.meta.last_row_id), kid2Id: Number(k2.meta.last_row_id) };
}

describe('M5 printable QR sheets, durable Workflow retries, and manual tap attendance', () => {
  it('encodes/parses QR payloads, matches QR pre-printed rows first, and ignores cross-org QR payloads', async () => {
    const orgA = await seedOrgWithKids('qr-org-a', 'Beacon Youth');
    const orgB = await seedOrgWithKids('qr-org-b', 'Other Youth');

    // Create printable sheet for Org A
    const createRes = await callProduct('/api/sheets/printable', {
      method: 'POST',
      cookie: orgA.cookie,
      body: { program_id: orgA.programId, site_id: orgA.siteId, held_at: '2026-12-10', facilitator_name: 'Coach Mia', blank_rows: 5 },
    });
    expect(createRes.status).toBe(201);
    const sheet = (await createRes.json()) as PrintableSheet;
    expect(sheet.code).toMatch(/^AC-[A-Z0-9]{6}$/);
    expect(sheet.rows.length).toBe(2);
    expect(sheet.blank_rows).toBe(5);
    const parsed = parseQrPayload(sheet.qr_payload);
    expect(parsed).toEqual({
      orgId: orgA.orgId,
      sheetId: sheet.id,
      programId: orgA.programId,
      siteId: orgA.siteId,
      heldAt: '2026-12-10',
    });
    expect(encodeQrPayload(parsed!)).toBe(sheet.qr_payload);

    // Upload a sheet photo with Org A's QR payload -> qr_matched: true
    const formA = new FormData();
    formA.append('photo', new File([makeFakeJpeg(1)], 'sheet-a.jpg', { type: 'image/jpeg' }));
    formA.append('qr_payload', sheet.qr_payload);
    const upA = await callProduct('/api/sheets/upload', { method: 'POST', cookie: orgA.cookie, body: formA, isForm: true });
    expect(upA.status).toBe(200);
    const upABody = (await upA.json()) as UploadResponse;
    expect(upABody.qr_matched).toBe(true);
    expect(upABody.printed_sheet_id).toBe(sheet.id);

    // QR-first roster matching resolves pre-printed kids at 0.99 with header confidence 1.0, and handles walk-in row via fallback
    const fakeVision: VisionStepOutput = {
      readOut: {
        header: { site: 'garbled ocr', program: 'garbled', date: 'bad', facilitator: '' },
        rows: [
          { row_index: 1, name_as_written: 'Diego Santos', mark: 'present' },
          { row_index: 2, name_as_written: 'Nadia Santos', mark: 'absent' },
          { row_index: 3, name_as_written: 'Brand New Walkin', mark: 'present' },
        ],
      },
      source: 'live',
      model: 'test-vision',
      readMs: 12,
      photo_url: upABody.photo_url,
      photo_sha256: null,
    };
    const matched = await matchRosterStep({ ...baseEnv, APP_MODE: 'product' } as Env, orgA.orgId, upABody.session_id, fakeVision);
    expect(matched.header.confidence).toBe(1);
    expect(matched.header.program).toBe('Robotics');
    expect(matched.header.site).toBe('North Library');
    expect(matched.header.held_at).toBe('2026-12-10');
    expect(matched.rows[0].best).toEqual({ kid_id: orgA.kid1Id, probability: 0.99 });
    expect(matched.rows[0].decision).toBe('auto');
    expect(matched.rows[1].best).toEqual({ kid_id: orgA.kid2Id, probability: 0.99 });
    expect(matched.rows[2].decision).toBe('new'); // walk-in row handled cleanly

    // Upload by Org B carrying Org A's QR payload -> STRICT tenant check ignores cross-org QR!
    const formB = new FormData();
    formB.append('photo', new File([makeFakeJpeg(2)], 'sheet-b.jpg', { type: 'image/jpeg' }));
    formB.append('qr_payload', sheet.qr_payload);
    const upB = await callProduct('/api/sheets/upload', { method: 'POST', cookie: orgB.cookie, body: formB, isForm: true });
    expect(upB.status).toBe(200);
    const upBBody = (await upB.json()) as UploadResponse;
    expect(upBBody.qr_matched).toBe(false);
    expect(upBBody.printed_sheet_id).toBeNull();
  });

  it('retries a forced vision-read failure in SheetReadWorkflow and completes cleanly', async () => {
    const orgA = await seedOrgWithKids('wf-org', 'Workflow Youth');
    const createSheet = await callProduct('/api/sheets/printable', {
      method: 'POST',
      cookie: orgA.cookie,
      body: { program_id: orgA.programId, site_id: orgA.siteId, held_at: '2026-12-11', facilitator_name: 'Coach Mia' },
    });
    const printed = (await createSheet.json()) as PrintableSheet;

    const form = new FormData();
    form.append('photo', new File([makeFakeJpeg(3)], 'wf-sheet.jpg', { type: 'image/jpeg' }));
    form.append('qr_payload', printed.qr_payload);
    const up = await callProduct('/api/sheets/upload', { method: 'POST', cookie: orgA.cookie, body: form, isForm: true });
    const uploaded = (await up.json()) as UploadResponse;

    const wfId = `wf-retry-test-${uploaded.session_id}`;
    await using instance = await introspectWorkflowInstance(baseEnv.SHEET_READ_WORKFLOW, wfId);
    const fakeVision: VisionStepOutput = {
      readOut: {
        header: { site: 'North Library', program: 'Robotics', date: '2026-12-11', facilitator: 'Coach Mia' },
        rows: [
          { row_index: 1, name_as_written: 'Diego Santos', mark: 'present' },
          { row_index: 2, name_as_written: 'Nadia Santos', mark: 'absent' },
        ],
      },
      source: 'live',
      model: 'mock-vision',
      readMs: 15,
      photo_url: uploaded.photo_url,
      photo_sha256: null,
    };

    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.disableSleeps();
      await m.mockStepError({ name: 'vision-read' }, new Error('transient vision error'), 1);
      await m.mockStepResult({ name: 'vision-read' }, fakeVision);
    });

    await baseEnv.SHEET_READ_WORKFLOW.create({
      id: wfId,
      params: { orgId: orgA.orgId, sessionId: uploaded.session_id, origin: 'https://staging.attendclear.com' },
    });

    await expect(instance.waitForStatus('complete')).resolves.not.toThrow();

    // Verify GET /api/sheets/:id/status returns complete read with qr_matched: true
    const stRes = await callProduct(`/api/sheets/${uploaded.session_id}/status`, { cookie: orgA.cookie });
    expect(stRes.status).toBe(200);
    const st = (await stRes.json()) as SheetStatusResponse;
    expect(st.status).toBe('read');
    expect(st.workflow_status).toBe('complete');
    expect(st.qr_matched).toBe(true);
    expect(st.read?.rows.length).toBe(2);
    expect(st.read?.header.confidence).toBe(1);
  });

  it('records no-photo manual tap attendance and rejects cross-org kid_id with 404', async () => {
    const orgA = await seedOrgWithKids('manual-org-a', 'Manual Youth A');
    const orgB = await seedOrgWithKids('manual-org-b', 'Manual Youth B');

    // Roster endpoint returns org A's active kids
    const rosRes = await callProduct(`/api/sessions/roster?program_id=${orgA.programId}&site_id=${orgA.siteId}`, { cookie: orgA.cookie });
    expect(rosRes.status).toBe(200);
    const roster = (await rosRes.json()) as { id: number; name: string }[];
    expect(roster.map((r) => r.id)).toEqual([orgA.kid1Id, orgA.kid2Id]);

    // Cross-org kid_id rejected with 404
    const crossRes = await callProduct('/api/sessions/manual', {
      method: 'POST',
      cookie: orgA.cookie,
      body: {
        program_id: orgA.programId,
        site_id: orgA.siteId,
        held_at: '2026-12-12',
        rows: [{ kid_id: orgB.kid1Id, mark: 'present' }],
      },
    });
    expect(crossRes.status).toBe(404);

    // Valid manual session writes confirmed attendance and triggers follow-up scoring
    const saveRes = await callProduct('/api/sessions/manual', {
      method: 'POST',
      cookie: orgA.cookie,
      body: {
        program_id: orgA.programId,
        site_id: orgA.siteId,
        held_at: '2026-12-12',
        rows: [
          { kid_id: orgA.kid1Id, mark: 'present' },
          { kid_id: orgA.kid2Id, mark: 'absent' },
        ],
      },
    });
    expect(saveRes.status).toBe(201);
    const saved = (await saveRes.json()) as ManualAttendanceResponse;
    expect(saved.present).toBe(1);
    expect(saved.absent).toBe(1);
    expect(saved.attendance_written).toBe(2);

    // Follow-up created (watch) for absent kid2
    const fu = await baseEnv.DB.prepare(`SELECT severity FROM followups WHERE org_id=? AND kid_id=? AND status='open'`)
      .bind(orgA.orgId, orgA.kid2Id).first<{ severity: string }>();
    expect(fu?.severity).toBe('watch');
  });
});
